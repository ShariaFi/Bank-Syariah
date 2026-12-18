import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { seedDefaultProductMappings } from "@/modules/accounting/product-gl.service";
import type { DepositAccountDoc, TellerSessionDoc } from "@/modules/deposits/types";
import {
  approveCommand,
  dispatchCommand,
} from "@/modules/governance/command-pipeline";
import { seedMakerCheckerConfigs } from "@/modules/governance/maker-checker-config";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import type { GlBalanceDoc, JournalEntryDoc } from "@/modules/ledger/types";
import { seedDefaultOffices } from "@/modules/parties/office-service";
import { createPartyTx } from "@/modules/parties/party-service";
import { buildInventoryLotId } from "@/modules/procurement/inventory-service";
import type { InventoryLotDoc } from "@/modules/procurement/types";
import { allocateMurabahaRepaymentWaterfall } from "../murabaha-repayment";
import {
  DEFAULT_ALLOCATION_WATERFALL,
  type MurabahaContractDoc,
  type MurabahaInstallmentDoc,
  type MurabahaTransactionDoc,
} from "../murabaha-types";

interface WhereClause {
  field: string;
  op: "==" | ">=" | "<=";
  value: unknown;
}

class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string,
    public readonly id: string
  ) {}

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<FakeDocSnap> {
    return this.db.getDoc(this.path);
  }

  async set(
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): Promise<void> {
    this.db.setDoc(this.path, data, opts?.merge);
  }
}

class FakeDocSnap {
  constructor(
    public readonly ref: FakeDocRef,
    public readonly id: string,
    private readonly value: Record<string, unknown> | undefined
  ) {}

  get exists(): boolean {
    return this.value !== undefined;
  }

  data(): Record<string, unknown> | undefined {
    return this.value ? structuredClone(this.value) : undefined;
  }
}

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string,
    private readonly clauses: WhereClause[] = [],
    private readonly limitCount?: number
  ) {}

  where(field: string, op: "==" | ">=" | "<=", value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.path,
      [...this.clauses, { field, op, value }],
      this.limitCount
    );
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.db, this.path, this.clauses, n);
  }

  async get(): Promise<{ docs: FakeDocSnap[]; empty: boolean }> {
    const prefix = `${this.path}/`;
    const docs: FakeDocSnap[] = [];
    for (const [k, v] of this.db.store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const remainder = k.slice(prefix.length);
      if (remainder.includes("/")) continue;
      const matches = this.clauses.every((c) => {
        const fv = v[c.field];
        if (c.op === "==") return fv === c.value;
        if (c.op === ">=") return String(fv) >= String(c.value);
        if (c.op === "<=") return String(fv) <= String(c.value);
        return false;
      });
      if (matches) {
        docs.push(
          new FakeDocSnap(new FakeDocRef(this.db, k, remainder), remainder, v)
        );
      }
    }
    const sliced = this.limitCount ? docs.slice(0, this.limitCount) : docs;
    return { docs: sliced, empty: sliced.length === 0 };
  }
}

class FakeCollectionRef extends FakeQuery {
  constructor(db: FakeFirestore, path: string) {
    super(db, path);
  }

  doc(id?: string): FakeDocRef {
    const docId = id ?? `auto_${Math.random().toString(36).slice(2, 10)}`;
    return new FakeDocRef(
      (this as unknown as { db: FakeFirestore }).db,
      `${this.path}/${docId}`,
      docId
    );
  }
}

class FakeTransaction {
  private writeStarted = false;
  private ops: Array<() => void> = [];

  constructor(private readonly db: FakeFirestore) {}

  private assertReadPhase() {
    if (this.writeStarted) {
      throw new Error(
        "Firestore transactions require all reads to be executed before all writes."
      );
    }
  }

  async get(target: FakeDocRef | FakeQuery): Promise<unknown> {
    this.assertReadPhase();
    if (target instanceof FakeDocRef) {
      return this.db.getDoc(target.path);
    }
    return target.get();
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    this.assertReadPhase();
    return refs.map((r) => this.db.getDoc(r.path));
  }

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.writeStarted = true;
    this.ops.push(() => this.db.setDoc(ref.path, data, opts?.merge));
    return this;
  }

  update(ref: FakeDocRef, patch: Record<string, unknown>): this {
    this.writeStarted = true;
    this.ops.push(() => {
      const existing = this.db.store.get(ref.path);
      if (!existing) {
        throw new Error(`Document not found for update: ${ref.path}`);
      }
      this.db.store.set(ref.path, { ...existing, ...structuredClone(patch) });
    });
    return this;
  }

  delete(ref: FakeDocRef): this {
    this.writeStarted = true;
    this.ops.push(() => this.db.store.delete(ref.path));
    return this;
  }

  commitOps(): void {
    for (const op of this.ops) op();
  }
}

class FakeWriteBatch {
  private ops: Array<() => void> = [];
  constructor(private readonly db: FakeFirestore) {}
  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.ops.push(() => this.db.setDoc(ref.path, data, opts?.merge));
    return this;
  }
  async commit(): Promise<void> {
    for (const op of this.ops) op();
  }
}

class FakeFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }

  doc(path: string): FakeDocRef {
    const parts = path.split("/");
    return new FakeDocRef(this, path, parts[parts.length - 1]);
  }

  batch(): FakeWriteBatch {
    return new FakeWriteBatch(this);
  }

  getDoc(path: string): FakeDocSnap {
    const val = this.store.get(path);
    const parts = path.split("/");
    return new FakeDocSnap(
      new FakeDocRef(this, path, parts[parts.length - 1]),
      parts[parts.length - 1],
      val
    );
  }

  setDoc(
    path: string,
    data: Record<string, unknown>,
    merge?: boolean
  ): void {
    if (merge && this.store.has(path)) {
      this.store.set(path, {
        ...this.store.get(path)!,
        ...structuredClone(data),
      });
    } else {
      this.store.set(path, structuredClone(data));
    }
  }

  async runTransaction<T>(
    fn: (tx: FakeTransaction) => Promise<T>
  ): Promise<T> {
    const tx = new FakeTransaction(this);
    const result = await fn(tx);
    tx.commitOps();
    return result;
  }
}

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: "bank-syariah",
    epochId: "ep_test_08b",
    epochSeq: 1,
    businessDate: "2026-01-16",
    cobDate: "2026-01-15",
    dateEpoch: 1,
    dayStatus: "OPEN",
    actorId: "maker_omar",
    role: "MAKER",
    officeId: "HO-001",
    allowNeutralComparisonMode: false,
    nowIso: "2026-01-16T10:00:00.000Z",
    requestId: "req-test-08b",
    ...overrides,
  };
}

function getGlBalance(
  db: FakeFirestore,
  ctx: ExecutionContext,
  glCode: string,
  officeId = ctx.officeId,
  assetCode = "USD"
): bigint {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${officeId}__${glCode}__${assetCode}`;
  const doc = db.store.get(path) as GlBalanceDoc | undefined;
  return doc ? BigInt(doc.netBalanceMinor) : 0n;
}

async function seedTestLedger(db: FakeFirestore, ctx: ExecutionContext) {
  const nowIso = ctx.nowIso;
  for (const row of COA_SEED) {
    db.setDoc(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_accounts/${row.glCode}`,
      {
        ...row,
        version: 1,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      }
    );
  }
  await seedDefaultProductMappings(ctx, db as unknown as Firestore);
  await seedMakerCheckerConfigs(ctx, db as unknown as Firestore);
  await seedDefaultOffices(ctx, db as unknown as Firestore);

  // Active customer CUST-001
  await db.runTransaction(async (tx) => {
    const p = await createPartyTx(
      tx as unknown as never,
      ctx,
      {
        partyId: "CUST-001",
        officeId: "HO-001",
        partyType: "CUSTOMER",
        legalName: "Ahmad Al-Mansur",
        taxOrIdRef: "NID-001",
        activateImmediately: true,
        singleObligorOverrideLimitMinor: "50000000",
      },
      db as unknown as Firestore
    );
    p.commit(tx as unknown as never);
  });

  // Seed owned inventory lot (20 units @ $1,000.00 = $20,000.00 totalCost)
  const lotId = buildInventoryLotId("HO-001", "WH-MAIN", "EQUIP-CNC", "BATCH-01");
  const lotDoc: InventoryLotDoc = {
    lotId,
    officeId: "HO-001",
    warehouseId: "WH-MAIN",
    sku: "EQUIP-CNC",
    batchId: "BATCH-01",
    itemName: "Industrial CNC Milling Unit",
    sourceType: "PROCUREMENT",
    sourceGlRole: "INVENTORY_ASSET",
    ownedQtyMinor: "20000",
    reservedQtyMinor: "0",
    totalCostMinor: "2000000",
    weightedAvgUnitCostMinor: "100000",
    status: "AVAILABLE",
    sourceContractId: null,
    createdAtUtc: nowIso,
    updatedAtUtc: nowIso,
    version: 1,
  };
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/inventory_lots/${lotId}`,
    lotDoc as unknown as Record<string, unknown>
  );

  // Seed GL 1410 inventory balance + GL 1110 vault balance + GL 3110 equity
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/HO-001__1410__USD`,
    {
      balanceId: "HO-001__1410__USD",
      officeId: "HO-001",
      glCode: "1410",
      assetCode: "USD",
      debitTotalMinor: "2000000",
      creditTotalMinor: "0",
      netBalanceMinor: "2000000",
      version: 1,
      updatedAtIso: nowIso,
    }
  );
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/HO-001__1110__USD`,
    {
      balanceId: "HO-001__1110__USD",
      officeId: "HO-001",
      glCode: "1110",
      assetCode: "USD",
      debitTotalMinor: "5000000",
      creditTotalMinor: "0",
      netBalanceMinor: "5000000",
      version: 1,
      updatedAtIso: nowIso,
    }
  );
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/HO-001__3110__USD`,
    {
      balanceId: "HO-001__3110__USD",
      officeId: "HO-001",
      glCode: "3110",
      assetCode: "USD",
      debitTotalMinor: "0",
      creditTotalMinor: "7000000",
      netBalanceMinor: "7000000",
      version: 1,
      updatedAtIso: nowIso,
    }
  );

  return { lotId };
}

describe("Step 08B — Pure Murabaha Repayment Waterfall", () => {
  it("enforces TAWIDH_RECOVERY -> OVERDUE_PRINCIPAL -> OVERDUE_MARGIN -> CURRENT_PRINCIPAL -> CURRENT_MARGIN -> OVERPAYMENT_SUSPENSE", () => {
    const insts: MurabahaInstallmentDoc[] = [
      {
        installmentId: "C1__001",
        contractId: "C1",
        officeId: "HO-001",
        seq: 1,
        scheduleVersion: 1,
        dueDate: "2026-01-01", // OVERDUE relative to 2026-01-16
        principalDueMinor: "10000",
        marginDueMinor: "2000",
        totalDueMinor: "12000",
        paidPrincipalMinor: "0",
        paidMarginMinor: "0",
        waivedIbraMarginMinor: "0",
        writtenOffPrincipalMinor: "0",
        writtenOffMarginMinor: "0",
        accruedMarginMinor: "2000",
        accrualJournalEntryId: "JE-1",
        status: "OVERDUE",
        paidBusinessDate: null,
        version: 1,
      },
      {
        installmentId: "C1__002",
        contractId: "C1",
        officeId: "HO-001",
        seq: 2,
        scheduleVersion: 1,
        dueDate: "2026-02-01", // CURRENT relative to 2026-01-16
        principalDueMinor: "10000",
        marginDueMinor: "2000",
        totalDueMinor: "12000",
        paidPrincipalMinor: "0",
        paidMarginMinor: "0",
        waivedIbraMarginMinor: "0",
        writtenOffPrincipalMinor: "0",
        writtenOffMarginMinor: "0",
        accruedMarginMinor: "0",
        accrualJournalEntryId: null,
        status: "SCHEDULED",
        paidBusinessDate: null,
        version: 1,
      },
    ];

    // Pay $300.00 (30000n) against $10.00 (1000n) Ta'widh + $120.00 overdue + $120.00 current = $250.00 total -> $50.00 (5000n) suspense
    const wf = allocateMurabahaRepaymentWaterfall({
      amountMinor: 30000n,
      businessDate: "2026-01-16",
      outstandingTawidhMinor: 1000n,
      allocationWaterfall: DEFAULT_ALLOCATION_WATERFALL,
      installments: insts,
    });

    assert.equal(wf.allocatedTawidhMinor, 1000n);
    assert.equal(wf.allocatedPrincipalMinor, 20000n);
    assert.equal(wf.allocatedMarginMinor, 4000n);
    assert.equal(wf.overpaymentSuspenseDeltaMinor, 5000n);
    assert.equal(wf.remainingTawidhMinor, 0n);
    assert.equal(wf.updatedInstallments.length, 2);
    assert.equal(wf.updatedInstallments[0].newStatus, "PAID");
    assert.equal(wf.updatedInstallments[1].newStatus, "PAID");

    // Partial payment $115.00 (11500n): $10.00 Ta'widh + $100.00 Overdue Principal + $5.00 Overdue Margin (leaves $15.00 overdue margin unpaid)
    const partial = allocateMurabahaRepaymentWaterfall({
      amountMinor: 11500n,
      businessDate: "2026-01-16",
      outstandingTawidhMinor: 1000n,
      allocationWaterfall: DEFAULT_ALLOCATION_WATERFALL,
      installments: insts,
    });
    assert.equal(partial.allocatedTawidhMinor, 1000n);
    assert.equal(partial.allocatedPrincipalMinor, 10000n);
    assert.equal(partial.allocatedMarginMinor, 500n);
    assert.equal(partial.overpaymentSuspenseDeltaMinor, 0n);
    assert.equal(partial.updatedInstallments.length, 1);
    assert.equal(partial.updatedInstallments[0].newStatus, "PARTIALLY_PAID");
  });

  it("rejects forbidden or unknown waterfall slots (never auto-allocates Ta'zir charity into Bank Income)", () => {
    assert.throws(
      () =>
        allocateMurabahaRepaymentWaterfall({
          amountMinor: 1000n,
          businessDate: "2026-01-16",
          outstandingTawidhMinor: 0n,
          allocationWaterfall: ["TAZIR_CHARITY" as never],
          installments: [],
        }),
      (err: unknown) =>
        err instanceof BankingError && err.code === "INVALID_WATERFALL_SLOT"
    );
  });
});

describe("Step 08B — Golden Vectors GV-08-02, GV-08-03, GV-08-04, GV-08-05", () => {
  it("GV-08-02 + GV-08-03 + GV-08-05: Partial Teller repayment, Lump-Sum Overpayment Suspense (2140), & Strict LIFO Reversal with Maker-Checker", async () => {
    const db = new FakeFirestore();
    const makerCtx = makeCtx({ role: "MAKER", actorId: "maker_omar" });
    const checkerCtx = makeCtx({ role: "CHECKER", actorId: "checker_sarah" });
    const { lotId } = await seedTestLedger(db, makerCtx);

    // Verify all Part B handlers are registered in COMMAND_HANDLERS
    assert.ok(COMMAND_HANDLERS["MURABAHA_CONTRACT:REPAY"]);
    assert.ok(COMMAND_HANDLERS["MURABAHA_CONTRACT:EARLY_SETTLE"]);
    assert.ok(COMMAND_HANDLERS["MURABAHA_CONTRACT:REVERSE_TX"]);

    const fsDb = db as unknown as Firestore;

    // Open Teller shift & allocate $1,000.00
    const openShift = await dispatchCommand(
      makerCtx,
      "TELLER_SHIFT:OPEN",
      {
        tellerUserId: "teller_ali",
        officeId: "HO-001",
        isFullDay: true,
        idempotencyKey: "shift-1",
      },
      { idempotencyKey: "shift-1" },
      { db: fsDb }
    );
    const sessionId = (openShift.result as { sessionId: string }).sessionId;

    await dispatchCommand(
      makerCtx,
      "TELLER_VAULT:ALLOCATE",
      {
        sessionId,
        amountMinor: "100000",
        idempotencyKey: "alloc-1",
      },
      {
        idempotencyKey: "alloc-1",
        amountMinor: 100000n,
      },
      { db: fsDb }
    );

    // Originate Murabaha contract: 10 units ($10,000.00 cost) + $1,000.00 margin = $11,000.00 over 4 installments
    const execRes = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        officeId: "HO-001",
        partyId: "CUST-001",
        lotId,
        qtyMinor: "10000",
        marginMinor: "100000",
        installmentCount: 4,
        firstDueDate: "2026-02-16",
        idempotencyKey: "orig-1",
      },
      {
        idempotencyKey: "orig-1",
        amountMinor: 1100000n,
      },
      { db: fsDb }
    );
    assert.equal(execRes.status, "PROCESSED");
    const contractId = (execRes.result as { contractId: string }).contractId;
    const origTxId = (execRes.result as { originationTx: MurabahaTransactionDoc })
      .originationTx.txId;
    const origMaturity = (execRes.result as { contract: MurabahaContractDoc })
      .contract.maturityDate;

    // === GV-08-02: Partial Repayment ($2,000.00) via TELLER ===
    const repay1 = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId,
        amountMinor: "200000",
        paymentType: "TELLER",
        tellerSessionId: sessionId,
        idempotencyKey: "repay-gv02",
      },
      {
        idempotencyKey: "repay-gv02",
        amountMinor: 200000n,
      },
      { db: fsDb }
    );
    assert.equal(repay1.status, "PROCESSED");
    const r1 = repay1.result as {
      txId: string;
      allocatedPrincipalMinor: string;
      allocatedMarginMinor: string;
      overpaymentSuspenseMinor: string;
      contractStatus: string;
      contract: MurabahaContractDoc;
    };
    assert.equal(r1.allocatedPrincipalMinor, "200000");
    assert.equal(r1.allocatedMarginMinor, "0");
    assert.equal(r1.overpaymentSuspenseMinor, "0");
    assert.equal(r1.contractStatus, "ACTIVE");
    assert.equal(r1.contract.maturityDate, origMaturity);

    // Verify GL 1120 (+200000) and GL 1210 (1000000 - 200000 = 800000)
    assert.equal(getGlBalance(db, makerCtx, "1120"), 300000n); // 100000 alloc + 200000 repayment
    assert.equal(getGlBalance(db, makerCtx, "1210"), 800000n);

    // Verify Teller drawer expectedCashMinor updated atomically
    const sessionSnap1 = db.getDoc(
      `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/teller_sessions/${sessionId}`
    );
    assert.equal(
      (sessionSnap1.data() as unknown as TellerSessionDoc).expectedCashMinor,
      "300000"
    );

    // Verify Inst #1 is PARTIALLY_PAID with 200000n paid principal
    const inst1After1 = db
      .getDoc(
        `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/murabaha_installments/${contractId}__0001`
      )
      .data() as unknown as MurabahaInstallmentDoc;
    assert.equal(inst1After1.status, "PARTIALLY_PAID");
    assert.equal(inst1After1.paidPrincipalMinor, "200000");
    assert.equal(inst1After1.paidMarginMinor, "0");

    // === GV-08-03: Multi-Installment Lump Sum + Overpayment Suspense ($9,500.00 via WIRE) ===
    // Remaining balance is $8,000 principal + $1,000 margin = $9,000 -> $500.00 (50000n) overpayment suspense
    const repay2 = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId,
        amountMinor: "950000",
        paymentType: "WIRE",
        idempotencyKey: "repay-gv03",
      },
      {
        idempotencyKey: "repay-gv03",
        amountMinor: 950000n,
      },
      { db: fsDb }
    );
    assert.equal(repay2.status, "PROCESSED");
    const r2 = repay2.result as {
      txId: string;
      journalEntryId: string;
      allocatedPrincipalMinor: string;
      allocatedMarginMinor: string;
      overpaymentSuspenseMinor: string;
      contractStatus: string;
    };
    assert.equal(r2.allocatedPrincipalMinor, "800000");
    assert.equal(r2.allocatedMarginMinor, "100000");
    assert.equal(r2.overpaymentSuspenseMinor, "50000");
    assert.equal(r2.contractStatus, "CLOSED_PAID");

    assert.equal(getGlBalance(db, makerCtx, "1140"), 950000n);
    assert.equal(getGlBalance(db, makerCtx, "1210"), 0n);
    assert.equal(getGlBalance(db, makerCtx, "1215"), 0n);
    assert.equal(getGlBalance(db, makerCtx, "2140"), 50000n);

    // === GV-08-05 NEGATIVE 1: Reversing ORIGINATION -> 422 CANNOT_REVERSE_ORIGINATION ===
    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "MURABAHA_CONTRACT:REVERSE_TX",
          {
            contractId,
            targetTxId: origTxId,
            reason: "Attempt reverse origination",
            idempotencyKey: "rev-orig-fail",
          },
          {
            idempotencyKey: "rev-orig-fail",
            amountMinor: 1000n,
          },
          { db: fsDb }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.httpStatus === 422 &&
        err.code === "CANNOT_REVERSE_ORIGINATION"
    );

    // === GV-08-05 NEGATIVE 2: Non-LIFO reversal of seqNo 2 ($2,000) -> 409 REVERSAL_LIFO_VIOLATION ===
    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "MURABAHA_CONTRACT:REVERSE_TX",
          {
            contractId,
            targetTxId: r1.txId,
            reason: "Out of order reversal",
            idempotencyKey: "rev-non-lifo",
          },
          {
            idempotencyKey: "rev-non-lifo",
            amountMinor: 200000n,
          },
          { db: fsDb }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.httpStatus === 409 &&
        err.code === "REVERSAL_LIFO_VIOLATION"
    );

    // === GV-08-05 POSITIVE: LIFO Reversal of seqNo 3 ($9,500 >= $5,000 threshold -> Maker-Checker!) ===
    const revStage = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:REVERSE_TX",
      {
        contractId,
        targetTxId: r2.txId,
        reason: "Duplicate wire cleared twice",
        idempotencyKey: "rev-gv05-seq3",
      },
      {
        idempotencyKey: "rev-gv05-seq3",
        amountMinor: 950000n,
      },
      { db: fsDb }
    );
    assert.equal(revStage.status, "AWAITING_APPROVAL");

    const revApproved = await approveCommand(checkerCtx, revStage.commandId, {
      db: fsDb,
    });
    assert.equal(revApproved.status, "PROCESSED");

    // Verify GL 2140 returned to 0n, 1140 to 0n, 1210 restored to 800000n, 1215 restored to 100000n
    assert.equal(getGlBalance(db, makerCtx, "2140"), 0n);
    assert.equal(getGlBalance(db, makerCtx, "1140"), 0n);
    assert.equal(getGlBalance(db, makerCtx, "1210"), 800000n);
    assert.equal(getGlBalance(db, makerCtx, "1215"), 100000n);

    // Verify original JE marked REVERSED
    const origJeAfter = db
      .getDoc(
        `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/journal_entries/${r2.journalEntryId}`
      )
      .data() as unknown as JournalEntryDoc;
    assert.equal(origJeAfter.status, "REVERSED");

    // Verify contract reopened ACTIVE & Inst #1 restored to PARTIALLY_PAID, Inst #2 to SCHEDULED
    const contractAfterRev = db
      .getDoc(
        `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/murabaha_contracts/${contractId}`
      )
      .data() as unknown as MurabahaContractDoc;
    assert.equal(contractAfterRev.status, "ACTIVE");
    assert.equal(contractAfterRev.overpaymentSuspenseMinor, "0");
    assert.equal(contractAfterRev.closedBusinessDate, null);

    const inst1Restored = db
      .getDoc(
        `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/murabaha_installments/${contractId}__0001`
      )
      .data() as unknown as MurabahaInstallmentDoc;
    assert.equal(inst1Restored.status, "PARTIALLY_PAID");
    assert.equal(inst1Restored.paidPrincipalMinor, "200000");

    const inst2Restored = db
      .getDoc(
        `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/murabaha_installments/${contractId}__0002`
      )
      .data() as unknown as MurabahaInstallmentDoc;
    assert.equal(inst2Restored.status, "SCHEDULED");
    assert.equal(inst2Restored.paidPrincipalMinor, "0");

    // === Double Reversal on seqNo 3 -> 409 ALREADY_REVERSED ===
    await assert.rejects(
      () =>
        dispatchCommand(
          checkerCtx,
          "MURABAHA_CONTRACT:REVERSE_TX",
          {
            contractId,
            targetTxId: r2.txId,
            reason: "Second reverse attempt",
            idempotencyKey: "rev-double-fail",
          },
          {
            idempotencyKey: "rev-double-fail",
            amountMinor: 1000n,
          },
          { db: fsDb }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.httpStatus === 409 &&
        err.code === "ALREADY_REVERSED"
    );

    // === Now reverse seqNo 2 ($2,000 < $5,000 via TELLER) — verifies inverse Teller drawer sync ===
    const revSeq2 = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:REVERSE_TX",
      {
        contractId,
        targetTxId: r1.txId,
        reason: "Reverse teller partial repayment",
        idempotencyKey: "rev-seq2-teller",
      },
      {
        idempotencyKey: "rev-seq2-teller",
        amountMinor: 200000n,
      },
      { db: fsDb }
    );
    assert.equal(revSeq2.status, "PROCESSED");
    assert.equal(getGlBalance(db, makerCtx, "1120"), 100000n); // Back to opening vault allocation
    assert.equal(getGlBalance(db, makerCtx, "1210"), 1000000n); // Full $10,000 receivable restored
    const sessionSnapAfterRev = db.getDoc(
      `tenants/${makerCtx.tenantId}/epochs/${makerCtx.epochId}/teller_sessions/${sessionId}`
    );
    assert.equal(
      (sessionSnapAfterRev.data() as unknown as TellerSessionDoc)
        .expectedCashMinor,
      "100000"
    );
  });

  it("GV-08-04 + DEPOSIT_AUTO: Early Settlement Ibra bounds guard, atomic Wadiah debit, DR 2310 / CR 1215 + CR 4110, & DEPOSIT_AUTO LIFO credit restoration", async () => {
    const db = new FakeFirestore();
    const ctx = makeCtx();
    const { lotId } = await seedTestLedger(db, ctx);
    const fsDb = db as unknown as Firestore;

    // Open USD Wadiah deposit account for CUST-001 and deposit $5,000.00 (500000n)
    const openDep = await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      {
        officeId: "HO-001",
        partyId: "CUST-001",
        productCode: "WAD-USD-01",
        assetCode: "USD",
        idempotencyKey: "dep-open-1",
      },
      { idempotencyKey: "dep-open-1" },
      { db: fsDb }
    );
    const depAccountId = (openDep.result as { accountId: string }).accountId;

    // Open full-day Teller shift so CASH_DEPOSIT credits CUST-001's Wadiah account with $5,000.00
    const openShift2 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      {
        tellerUserId: "teller_zayd",
        officeId: "HO-001",
        isFullDay: true,
        idempotencyKey: "shift-dep-2",
      },
      { idempotencyKey: "shift-dep-2" },
      { db: fsDb }
    );
    const tellerSession2 = (openShift2.result as { sessionId: string }).sessionId;

    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: depAccountId,
        txType: "CASH_DEPOSIT",
        amountMinor: "500000",
        tellerSessionId: tellerSession2,
        idempotencyKey: "dep-fund-1",
      },
      {
        idempotencyKey: "dep-fund-1",
        amountMinor: 500000n,
      },
      { db: fsDb }
    );

    // Originate Contract #1: 4 units ($4,000.00 cost) + $400.00 margin = $4,400.00 over 4 installments
    const execRes = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        officeId: "HO-001",
        partyId: "CUST-001",
        lotId,
        qtyMinor: "4000",
        marginMinor: "40000",
        installmentCount: 4,
        firstDueDate: "2026-02-16",
        idempotencyKey: "orig-ibra-1",
      },
      {
        idempotencyKey: "orig-ibra-1",
        amountMinor: 440000n,
      },
      { db: fsDb }
    );
    const contractId = (execRes.result as { contractId: string }).contractId;

    // Test DEPOSIT_AUTO repayment + LIFO credit restoration first ($500.00)
    const depRepay = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId,
        amountMinor: "50000",
        paymentType: "DEPOSIT_AUTO",
        sourceAccountId: depAccountId,
        idempotencyKey: "repay-dep-1",
      },
      {
        idempotencyKey: "repay-dep-1",
        amountMinor: 50000n,
      },
      { db: fsDb }
    );
    const depRepayTxId = (depRepay.result as { txId: string }).txId;
    const depAfterDebit = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/${depAccountId}`
      )
      .data() as unknown as DepositAccountDoc;
    assert.equal(depAfterDebit.availableBalanceMinor, "450000");

    // Reverse DEPOSIT_AUTO repayment -> must atomically credit Wadiah back to $5,000.00
    await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REVERSE_TX",
      {
        contractId,
        targetTxId: depRepayTxId,
        reason: "Auto-debit reversed cleanly",
        idempotencyKey: "rev-dep-1",
      },
      {
        idempotencyKey: "rev-dep-1",
        amountMinor: 50000n,
      },
      { db: fsDb }
    );
    const depAfterCredit = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/${depAccountId}`
      )
      .data() as unknown as DepositAccountDoc;
    assert.equal(depAfterCredit.availableBalanceMinor, "500000");

    // Negative test: DEPOSIT_AUTO exceeding available balance ($6,000 > $5,000) -> 422 DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:REPAY",
          {
            contractId,
            amountMinor: "600000",
            paymentType: "DEPOSIT_AUTO",
            sourceAccountId: depAccountId,
            idempotencyKey: "repay-dep-nsf",
          },
          {
            idempotencyKey: "repay-dep-nsf",
            amountMinor: 600000n,
          },
          { db: fsDb }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE"
    );

    // Negative test GV-08-04: Ibra rebate > unaccrued margin ($450 > $400) -> 422 IBRA_EXCEEDS_UNACCRUED_MARGIN
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EARLY_SETTLE",
          {
            contractId,
            ibraRebateMinor: "45000",
            paymentType: "DEPOSIT_AUTO",
            sourceAccountId: depAccountId,
            idempotencyKey: "ibra-over-cap",
          },
          {
            idempotencyKey: "ibra-over-cap",
            amountMinor: 45000n,
          },
          { db: fsDb }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.httpStatus === 422 &&
        err.code === "IBRA_EXCEEDS_UNACCRUED_MARGIN"
    );

    // Positive test GV-08-04: Early settlement with $300.00 (30000n) voluntary Ibra rebate via DEPOSIT_AUTO
    const ibraRes = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EARLY_SETTLE",
      {
        contractId,
        ibraRebateMinor: "30000",
        paymentType: "DEPOSIT_AUTO",
        sourceAccountId: depAccountId,
        idempotencyKey: "ibra-gv04-ok",
      },
      {
        idempotencyKey: "ibra-gv04-ok",
        amountMinor: 30000n,
      },
      { db: fsDb }
    );
    assert.equal(ibraRes.status, "PROCESSED");
    const ir = ibraRes.result as {
      netPayoffMinor: string;
      ibraRebateMinor: string;
      recognizedFinalMarginMinor: string;
      contract: MurabahaContractDoc;
    };
    assert.equal(ir.netPayoffMinor, "410000");
    assert.equal(ir.ibraRebateMinor, "30000");
    assert.equal(ir.recognizedFinalMarginMinor, "10000");
    assert.equal(ir.contract.status, "CLOSED_EARLY_IBRA");
    assert.equal(ir.contract.unaccruedMarginMinor, "0");
    assert.equal(ir.contract.accruedMarginMinor, "10000");

    // Verify GL control accounts
    assert.equal(getGlBalance(db, ctx, "1210"), 0n);
    assert.equal(getGlBalance(db, ctx, "1215"), 0n);
    assert.equal(getGlBalance(db, ctx, "2310"), 0n);
    assert.equal(getGlBalance(db, ctx, "4110"), 10000n);
    assert.equal(getGlBalance(db, ctx, "2110"), 90000n); // $5,000 - $4,100 = $900.00 remaining customer Wadiah

    // Verify Deposit account balance matches GL 2110 exactly
    const depAfterIbra = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/${depAccountId}`
      )
      .data() as unknown as DepositAccountDoc;
    assert.equal(depAfterIbra.availableBalanceMinor, "90000");

    // Verify backward Ibra installment distribution: Inst #4, #3, #2 WAIVED_IBRA ($100 each), Inst #1 PAID ($100 margin paid)
    const inst4 = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/murabaha_installments/${contractId}__0004`
      )
      .data() as unknown as MurabahaInstallmentDoc;
    const inst1 = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/murabaha_installments/${contractId}__0001`
      )
      .data() as unknown as MurabahaInstallmentDoc;
    assert.equal(inst4.status, "WAIVED_IBRA");
    assert.equal(inst4.waivedIbraMarginMinor, "10000");
    assert.equal(inst1.status, "PAID");
    assert.equal(inst1.waivedIbraMarginMinor, "0");
    assert.equal(inst1.paidMarginMinor, "10000");
  });

  it("supports CASH_BASED margin recognition on repayment and restores unaccruedMarginMinor on LIFO reversal", async () => {
    const db = new FakeFirestore();
    const ctx = makeCtx();
    const { lotId } = await seedTestLedger(db, ctx);
    const fsDb = db as unknown as Firestore;

    // Switch MRB-RETAIL-01 to CASH_BASED accounting regime
    const mrbPath = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/product_gl_mappings/MRB-RETAIL-01`;
    db.setDoc(mrbPath, { accountingRegime: "CASH_BASED" }, true);

    const execRes = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        officeId: "HO-001",
        partyId: "CUST-001",
        lotId,
        qtyMinor: "1000",
        marginMinor: "10000",
        installmentCount: 1,
        firstDueDate: "2026-02-16",
        idempotencyKey: "orig-cash-1",
      },
      {
        idempotencyKey: "orig-cash-1",
        amountMinor: 110000n,
      },
      { db: fsDb }
    );
    const contractId = (execRes.result as { contractId: string }).contractId;

    // Pay full $1,100.00 -> collects $1,000 P + $100 M and immediately recognizes $100 M (DR 2310 / CR 4110)
    const repay = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId,
        amountMinor: "110000",
        paymentType: "VAULT",
        idempotencyKey: "repay-cash-1",
      },
      {
        idempotencyKey: "repay-cash-1",
        amountMinor: 110000n,
      },
      { db: fsDb }
    );
    const txId = (repay.result as { txId: string }).txId;
    assert.equal(getGlBalance(db, ctx, "2310"), 0n);
    assert.equal(getGlBalance(db, ctx, "4110"), 10000n);

    // LIFO Reverse -> must restore 2310 back to 10000n, 4110 back to 0n, and contract.unaccruedMarginMinor to "10000"
    await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REVERSE_TX",
      {
        contractId,
        targetTxId: txId,
        reason: "Cash-basis reversal check",
        idempotencyKey: "rev-cash-1",
      },
      {
        idempotencyKey: "rev-cash-1",
        amountMinor: 110000n,
      },
      { db: fsDb }
    );
    assert.equal(getGlBalance(db, ctx, "2310"), 10000n);
    assert.equal(getGlBalance(db, ctx, "4110"), 0n);
    const contractAfter = db
      .getDoc(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/murabaha_contracts/${contractId}`
      )
      .data() as unknown as MurabahaContractDoc;
    assert.equal(contractAfter.unaccruedMarginMinor, "10000");
    assert.equal(contractAfter.accruedMarginMinor, "0");
    assert.equal(contractAfter.status, "ACTIVE");
  });
});
