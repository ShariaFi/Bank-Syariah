import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext, TenantActiveMetaDoc } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { seedDefaultProductMappings } from "@/modules/accounting/product-gl.service";
import { advanceBusinessDay } from "@/modules/governance/business-date-service";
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
import {
  classifyParBucket,
  computeParProvisionDelta,
  diffCalendarDaysIso,
  runMurabahaCobHook,
} from "../murabaha-lifecycle-ops";
import type {
  MurabahaContractDoc,
  MurabahaInstallmentDoc,
  MurabahaOverdueEventDoc,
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

  doc(id: string): FakeDocRef {
    return new FakeDocRef(
      (this as unknown as { db: FakeFirestore }).db,
      `${this.path}/${id}`,
      id
    );
  }
}

class FakeTransaction {
  private readonly pendingWrites: Array<{
    path: string;
    data: Record<string, unknown>;
    merge?: boolean;
  }> = [];

  constructor(private readonly db: FakeFirestore) {}

  async get(target: FakeDocRef | FakeQuery): Promise<unknown> {
    if (this.pendingWrites.length > 0) {
      throw new Error(
        "FIRESTORE_TX_ORDER_VIOLATION: Attempted read after write inside transaction."
      );
    }
    if (target instanceof FakeDocRef) {
      return this.db.getDoc(target.path);
    }
    return target.get();
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    if (this.pendingWrites.length > 0) {
      throw new Error(
        "FIRESTORE_TX_ORDER_VIOLATION: Attempted getAll after write inside transaction."
      );
    }
    return refs.map((r) => this.db.getDoc(r.path));
  }

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.pendingWrites.push({
      path: ref.path,
      data: structuredClone(data),
      merge: opts?.merge,
    });
    return this;
  }

  update(ref: FakeDocRef, data: Record<string, unknown>): this {
    return this.set(ref, data, { merge: true });
  }

  flush(): void {
    for (const w of this.pendingWrites) {
      this.db.setDoc(w.path, w.data, w.merge);
    }
  }
}

class FakeFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }

  doc(path: string): FakeDocRef {
    const id = path.split("/").pop() ?? "";
    return new FakeDocRef(this, path, id);
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    return refs.map((r) => this.getDoc(r.path));
  }

  getDoc(path: string): FakeDocSnap {
    const id = path.split("/").pop() ?? "";
    return new FakeDocSnap(new FakeDocRef(this, path, id), id, this.store.get(path));
  }

  setDoc(path: string, data: Record<string, unknown>, merge?: boolean): void {
    if (merge && this.store.has(path)) {
      this.store.set(path, {
        ...this.store.get(path)!,
        ...structuredClone(data),
      });
    } else {
      this.store.set(path, structuredClone(data));
    }
  }

  batch(): {
    set: (ref: FakeDocRef, data: Record<string, unknown>) => void;
    commit: () => Promise<void>;
  } {
    const ops: Array<{ ref: FakeDocRef; data: Record<string, unknown> }> = [];
    return {
      set: (ref, data) => ops.push({ ref, data }),
      commit: async () => {
        for (const o of ops) this.setDoc(o.ref.path, o.data);
      },
    };
  }

  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    const tx = new FakeTransaction(this);
    const result = await fn(tx);
    tx.flush();
    return result;
  }
}

function makeCtx(overrides?: Partial<ExecutionContext>): ExecutionContext {
  return {
    tenantId: "bank-syariah",
    epochId: "ep_001",
    epochSeq: 1,
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-16",
    cobDate: "2026-01-15",
    dateEpoch: 1,
    dayStatus: "OPEN",
    allowNeutralComparisonMode: false,
    nowIso: "2026-01-16T10:00:00.000Z",
    ...overrides,
  };
}

function readGlBalance(
  db: FakeFirestore,
  ctx: ExecutionContext,
  glCode: string,
  asset = "USD"
): bigint {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${ctx.officeId}__${glCode}__${asset}`;
  const doc = db.store.get(path) as GlBalanceDoc | undefined;
  return doc ? BigInt(doc.netBalanceMinor) : 0n;
}

function listAllJournals(
  db: FakeFirestore,
  ctx: ExecutionContext
): JournalEntryDoc[] {
  const prefix = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/journal_entries/`;
  const out: JournalEntryDoc[] = [];
  for (const [k, v] of db.store.entries()) {
    if (k.startsWith(prefix)) out.push(v as unknown as JournalEntryDoc);
  }
  return out;
}

function readContract(
  db: FakeFirestore,
  ctx: ExecutionContext,
  contractId: string
): MurabahaContractDoc {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/murabaha_contracts/${contractId}`;
  return db.store.get(path) as unknown as MurabahaContractDoc;
}

function listContractInstallments(
  db: FakeFirestore,
  ctx: ExecutionContext,
  contractId: string
): MurabahaInstallmentDoc[] {
  const prefix = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/murabaha_installments/`;
  const out: MurabahaInstallmentDoc[] = [];
  for (const [k, v] of db.store.entries()) {
    if (!k.startsWith(prefix)) continue;
    const doc = v as unknown as MurabahaInstallmentDoc;
    if (doc.contractId === contractId) out.push(doc);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

async function setupHarness(): Promise<{
  db: FakeFirestore;
  ctx: ExecutionContext;
  checkerCtx: ExecutionContext;
  lotId: string;
}> {
  const db = new FakeFirestore();
  const fs = db as unknown as Firestore;
  const ctx = makeCtx();
  const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

  // Tenant active meta doc (required for advanceBusinessDay COB tests)
  const meta: TenantActiveMetaDoc = {
    tenantId: ctx.tenantId,
    activeEpochId: ctx.epochId,
    activeEpochSeq: 1,
    businessDate: ctx.businessDate,
    cobDate: ctx.cobDate,
    dateEpoch: ctx.dateEpoch,
    status: "OPEN",
    allowNeutralComparisonMode: false,
    version: 1,
    updatedAtIso: ctx.nowIso,
  };
  db.setDoc(`tenants/${ctx.tenantId}/meta/active`, meta as unknown as Record<string, unknown>);

  // Seed 70-account COA
  for (const acc of COA_SEED) {
    db.setDoc(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_accounts/${acc.glCode}`,
      {
        ...acc,
        disabled: false,
        version: 1,
        createdAtIso: ctx.nowIso,
        updatedAtIso: ctx.nowIso,
      }
    );
  }

  await seedDefaultOffices(ctx, fs);
  await seedDefaultProductMappings(ctx, fs);
  await seedMakerCheckerConfigs(ctx, fs);

  // Seed solvent ACTIVE customer CUST-001 and insolvent ACTIVE customer CUST-INSOLV
  await db.runTransaction(async (tx) => {
    const p1 = await createPartyTx(
      tx as never,
      ctx,
      {
        partyId: "CUST-001",
        officeId: "HO-001",
        partyType: "CUSTOMER",
        legalName: "Amina Al-Mansoor",
        taxOrIdRef: "ID-001",
        solvencyStatus: "SOLVENT",
      },
      fs
    );
    const p2 = await createPartyTx(
      tx as never,
      ctx,
      {
        partyId: "CUST-INSOLV",
        officeId: "HO-001",
        partyType: "CUSTOMER",
        legalName: "Distressed Debtor LLC",
        taxOrIdRef: "ID-999",
        solvencyStatus: "INSOLVENT_DISTRESSED",
      },
      fs
    );
    p1.commit(tx as never);
    p2.commit(tx as never);
  });

  for (const pid of ["CUST-001", "CUST-INSOLV"]) {
    db.setDoc(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/parties/${pid}`,
      { kycStatus: "ACTIVE" },
      true
    );
  }

  // Seed owned bank inventory lot (10.000 units @ $500.00 = $5,000.00) + GL 1410 balance
  const lotId = buildInventoryLotId(
    "HO-001",
    "WH-HO-001",
    "LAPTOP-PRO-16",
    "BATCH-01"
  );
  const lotDoc: InventoryLotDoc = {
    lotId,
    officeId: "HO-001",
    warehouseId: "WH-HO-001",
    sku: "LAPTOP-PRO-16",
    batchId: "BATCH-01",
    itemName: "Pro 16 Laptop",
    sourceType: "PROCUREMENT",
    sourceGlRole: "INVENTORY_ASSET",
    ownedQtyMinor: "10000",
    reservedQtyMinor: "0",
    totalCostMinor: "500000",
    weightedAvgUnitCostMinor: "50000",
    status: "AVAILABLE",
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/inventory_lots/${lotId}`,
    lotDoc as unknown as Record<string, unknown>
  );
  db.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/HO-001__1410__USD`,
    {
      balanceKey: "HO-001__1410__USD",
      officeId: "HO-001",
      glCode: "1410",
      assetCode: "USD",
      debitTotalMinor: "500000",
      creditTotalMinor: "0",
      netBalanceMinor: "500000",
      lastEntryId: "JE-SEED",
      lastEffectiveDate: ctx.businessDate,
      version: 1,
      updatedAtIso: ctx.nowIso,
    }
  );

  return { db, ctx, checkerCtx, lotId };
}

async function originateTestContract(
  db: FakeFirestore,
  ctx: ExecutionContext,
  lotId: string,
  opts?: { partyId?: string; firstDueDate?: string; idemSuffix?: string }
): Promise<string> {
  const fs = db as unknown as Firestore;
  const suffix = opts?.idemSuffix ?? "1";
  const res = await dispatchCommand(
    ctx,
    "MURABAHA_CONTRACT:EXECUTE",
    {
      officeId: "HO-001",
      partyId: opts?.partyId ?? "CUST-001",
      lotId,
      qtyMinor: "2000", // 2.000 units -> $1,000.00 cost
      marginMinor: "15000", // $150.00 margin ($50.00 x 3 installments)
      installmentCount: 3,
      firstDueDate: opts?.firstDueDate ?? "2026-02-16",
      idempotencyKey: `orig-${suffix}`,
    },
    {
      idempotencyKey: `orig-${suffix}`,
      amountMinor: 115000n,
      assetCode: "USD",
    },
    { db: fs }
  );
  assert.equal(res.status, "PROCESSED");
  return (res.result as { contractId: string }).contractId;
}

describe("Murabaha Part C — Pure PAR & Date Math", () => {
  it("computes exact calendar day diffs, PAR buckets, and incremental allowance deltas", () => {
    assert.equal(diffCalendarDaysIso("2026-02-16", "2026-02-16"), 0);
    assert.equal(diffCalendarDaysIso("2026-02-16", "2026-02-15"), 0);
    assert.equal(diffCalendarDaysIso("2026-02-16", "2026-03-03"), 15);
    assert.equal(diffCalendarDaysIso("2026-02-16", "2026-04-02"), 45);

    assert.equal(classifyParBucket(0), "CURRENT");
    assert.equal(classifyParBucket(1), "PAR_1_30");
    assert.equal(classifyParBucket(30), "PAR_1_30");
    assert.equal(classifyParBucket(31), "PAR_31_60");
    assert.equal(classifyParBucket(60), "PAR_31_60");
    assert.equal(classifyParBucket(61), "PAR_61_90");
    assert.equal(classifyParBucket(90), "PAR_61_90");
    assert.equal(classifyParBucket(91), "PAR_90_PLUS");

    // 15 DPD on $1,000.00 -> 5% = $50.00
    const p15 = computeParProvisionDelta({
      outstandingPrincipalMinor: 100000n,
      daysPastDue: 15,
      currentAllowanceMinor: 0n,
    });
    assert.equal(p15.parBucket, "PAR_1_30");
    assert.equal(p15.targetAllowanceMinor, 5000n);
    assert.equal(p15.deltaMinor, 5000n);

    // 45 DPD on $1,000.00 -> 25% = $250.00, incremental delta = +$200.00
    const p45 = computeParProvisionDelta({
      outstandingPrincipalMinor: 100000n,
      daysPastDue: 45,
      currentAllowanceMinor: 5000n,
    });
    assert.equal(p45.parBucket, "PAR_31_60");
    assert.equal(p45.targetAllowanceMinor, 25000n);
    assert.equal(p45.deltaMinor, 20000n);

    // Cured to 0 DPD -> release -$250.00
    const cured = computeParProvisionDelta({
      outstandingPrincipalMinor: 100000n,
      daysPastDue: 0,
      currentAllowanceMinor: 25000n,
    });
    assert.equal(cured.parBucket, "CURRENT");
    assert.equal(cured.targetAllowanceMinor, 0n);
    assert.equal(cured.deltaMinor, -25000n);
  });

  it("registers all 6 Part C command handlers in COMMAND_HANDLERS", () => {
    for (const key of [
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      "MURABAHA_CONTRACT:APPLY_OVERDUE",
      "MURABAHA_CONTRACT:PROVISION_PAR",
      "MURABAHA_CONTRACT:RESCHEDULE",
      "MURABAHA_CONTRACT:WRITE_OFF",
      "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
    ]) {
      assert.ok(COMMAND_HANDLERS[key], `Missing handler ${key}`);
      assert.equal(COMMAND_HANDLERS[key].kind, "TWO_PHASE");
    }
  });
});

describe("GV-08-06 — Periodic Margin Accrual & Idempotency", () => {
  it("accrues strictly on dueDate <= businessDate or explicit accrueNextUnaccrued without double-accruing", async () => {
    const { db, ctx, lotId } = await setupHarness();
    const fs = db as unknown as Firestore;
    const contractId = await originateTestContract(db, ctx, lotId);

    // Before first due date with accrueNextUnaccrued: false -> no-op
    const noop1 = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      { contractId, accrueNextUnaccrued: false },
      { idempotencyKey: "acc-noop-1" },
      { db: fs }
    );
    assert.equal(noop1.status, "PROCESSED");
    assert.equal((noop1.result as { accruedDeltaMinor: string }).accruedDeltaMinor, "0");
    assert.equal(readGlBalance(db, ctx, "2310"), 15000n);
    assert.equal(readGlBalance(db, ctx, "4110"), 0n);

    // Demo trigger accrueNextUnaccrued: true -> accrues Installment #1 ($50.00)
    const demo1 = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      { contractId, accrueNextUnaccrued: true },
      { idempotencyKey: "acc-demo-1" },
      { db: fs }
    );
    assert.equal(demo1.status, "PROCESSED");
    assert.equal((demo1.result as { accruedDeltaMinor: string }).accruedDeltaMinor, "5000");
    assert.equal(readGlBalance(db, ctx, "2310"), 10000n);
    assert.equal(readGlBalance(db, ctx, "4110"), 5000n);

    // On due date 2026-02-16, Inst #1 already accrued -> idempotent no-op!
    const ctxFeb16 = makeCtx({ businessDate: "2026-02-16" });
    const noopFeb16 = await dispatchCommand(
      ctxFeb16,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      { contractId, accrueNextUnaccrued: false },
      { idempotencyKey: "acc-feb16-noop" },
      { db: fs }
    );
    assert.equal(
      (noopFeb16.result as { accruedDeltaMinor: string }).accruedDeltaMinor,
      "0"
    );

    // On 2026-03-16, Inst #2 ($50.00) becomes due -> accrues $50.00
    const ctxMar16 = makeCtx({ businessDate: "2026-03-16" });
    const mar16 = await dispatchCommand(
      ctxMar16,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      { contractId, accrueNextUnaccrued: false },
      { idempotencyKey: "acc-mar16" },
      { db: fs }
    );
    assert.equal((mar16.result as { accruedDeltaMinor: string }).accruedDeltaMinor, "5000");
    assert.equal(readGlBalance(db, ctx, "2310"), 5000n);
    assert.equal(readGlBalance(db, ctx, "4110"), 10000n);
  });
});

describe("GV-08-07 — PAR Aging, Incremental Provisioning & Release", () => {
  it("posts incremental PAR_1_30 (+$50), PAR_31_60 (+$200), and full release (-$250) on cure", async () => {
    const { db, ctx, lotId } = await setupHarness();
    const fs = db as unknown as Firestore;
    const contractId = await originateTestContract(db, ctx, lotId);

    // 15 DPD (2026-03-03 vs firstDueDate 2026-02-16) -> PAR_1_30 (5% of $1,000 = $50.00)
    const ctx15 = makeCtx({ businessDate: "2026-03-03" });
    const par15 = await dispatchCommand(
      ctx15,
      "MURABAHA_CONTRACT:PROVISION_PAR",
      { contractId },
      { idempotencyKey: "par-15" },
      { db: fs }
    );
    assert.equal(par15.status, "PROCESSED");
    const r15 = par15.result as {
      daysPastDue: number;
      parBucket: string;
      deltaMinor: string;
    };
    assert.equal(r15.daysPastDue, 15);
    assert.equal(r15.parBucket, "PAR_1_30");
    assert.equal(r15.deltaMinor, "5000");
    assert.equal(readGlBalance(db, ctx, "5110"), 5000n);
    assert.equal(readGlBalance(db, ctx, "1310"), 5000n);
    assert.equal(listContractInstallments(db, ctx, contractId)[0].status, "OVERDUE");

    // 45 DPD (2026-04-02) -> PAR_31_60 (25% of $1,000 = $250.00), delta = +$200.00 ONLY
    const ctx45 = makeCtx({ businessDate: "2026-04-02" });
    const par45 = await dispatchCommand(
      ctx45,
      "MURABAHA_CONTRACT:PROVISION_PAR",
      { contractId },
      { idempotencyKey: "par-45" },
      { db: fs }
    );
    const r45 = par45.result as {
      daysPastDue: number;
      parBucket: string;
      deltaMinor: string;
      targetAllowanceMinor: string;
    };
    assert.equal(r45.daysPastDue, 45);
    assert.equal(r45.parBucket, "PAR_31_60");
    assert.equal(r45.deltaMinor, "20000");
    assert.equal(r45.targetAllowanceMinor, "25000");
    assert.equal(readGlBalance(db, ctx, "5110"), 25000n);
    assert.equal(readGlBalance(db, ctx, "1310"), 25000n);

    // Customer pays both overdue installments (#1 2026-02-16 + #2 2026-03-16 = $766.66) -> returns to CURRENT (0 DPD)
    const repayRes = await dispatchCommand(
      ctx45,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId,
        amountMinor: "76666",
        paymentType: "VAULT",
        idempotencyKey: "cure-repay",
      },
      { idempotencyKey: "cure-repay", amountMinor: 76666n, assetCode: "USD" },
      { db: fs }
    );
    assert.equal(repayRes.status, "PROCESSED");

    const parCure = await dispatchCommand(
      ctx45,
      "MURABAHA_CONTRACT:PROVISION_PAR",
      { contractId },
      { idempotencyKey: "par-cure" },
      { db: fs }
    );
    const rCure = parCure.result as {
      daysPastDue: number;
      parBucket: string;
      deltaMinor: string;
    };
    assert.equal(rCure.daysPastDue, 0);
    assert.equal(rCure.parBucket, "CURRENT");
    assert.equal(rCure.deltaMinor, "-25000");
    assert.equal(readGlBalance(db, ctx, "5110"), 0n);
    assert.equal(readGlBalance(db, ctx, "1310"), 0n);
  });
});

describe("GV-08-08 — Zero-Riba Rescheduling, Write-Off & Post-Write-Off Recovery", () => {
  it("enforces Zero-Riba reschedule cap, 4-eyes approval, exact Write-Off allowance consumption, and capped Recovery", async () => {
    const { db, ctx, checkerCtx, lotId } = await setupHarness();
    const fs = db as unknown as Firestore;
    const contractId = await originateTestContract(db, ctx, lotId);

    // 1. Attempt reschedule with extra margin -> rejected immediately (RESCHEDULE_PRICE_INCREASE_FORBIDDEN)
    // Stage as MAKER, approve as CHECKER -> rejected inside executeRescheduleMurabahaTx
    const badResched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:RESCHEDULE",
      {
        contractId,
        newInstallmentCount: 6,
        newFirstDueDate: "2026-03-16",
        reason: "Attempted interest extension",
        additionalMarginMinor: "1000",
      },
      { idempotencyKey: "resched-bad" },
      { db: fs }
    );
    assert.equal(badResched.status, "AWAITING_APPROVAL");
    await assert.rejects(
      () => approveCommand(checkerCtx, badResched.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "RESCHEDULE_PRICE_INCREASE_FORBIDDEN" &&
        err.httpStatus === 422
    );

    // 2. Valid Zero-Riba Reschedule (3 -> 6 installments): ZERO GL entry emitted!
    const journalsBefore = listAllJournals(db, ctx).length;
    const goodResched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:RESCHEDULE",
      {
        contractId,
        newInstallmentCount: 6,
        newFirstDueDate: "2026-03-16",
        reason: "Approved Shariah Zero-Riba tenor relief",
      },
      { idempotencyKey: "resched-good" },
      { db: fs }
    );
    assert.equal(goodResched.status, "AWAITING_APPROVAL");
    const approvedResched = await approveCommand(
      checkerCtx,
      goodResched.commandId,
      { db: fs }
    );
    assert.equal(approvedResched.status, "PROCESSED");
    assert.equal(
      listAllJournals(db, ctx).length,
      journalsBefore,
      "Zero-Riba rescheduling MUST NOT emit any GL journal entry"
    );

    const instsAfterResched = listContractInstallments(db, ctx, contractId);
    const superseded = instsAfterResched.filter(
      (i) => i.status === "SUPERSEDED_RESCHEDULE"
    );
    const activeNew = instsAfterResched.filter((i) => i.status === "SCHEDULED");
    assert.equal(superseded.length, 3);
    assert.equal(activeNew.length, 6);
    assert.equal(
      activeNew.reduce((s, i) => s + BigInt(i.principalDueMinor), 0n),
      100000n
    );
    assert.equal(
      activeNew.reduce((s, i) => s + BigInt(i.marginDueMinor), 0n),
      15000n
    );
    assert.equal(readContract(db, ctx, contractId).rescheduleCount, 1);

    // 3. Accrue Installment #4 ($25.00 accrued unpaid margin) & provision PAR_31_60 ($250.00) on 2026-04-30 (45 DPD from 2026-03-16)
    const ctxApr30 = makeCtx({ businessDate: "2026-04-30" });
    const checkerApr30 = makeCtx({
      actorId: "checker_sarah",
      role: "CHECKER",
      businessDate: "2026-04-30",
    });

    const accRes = await dispatchCommand(
      ctxApr30,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      { contractId, accrueNextUnaccrued: false },
      { idempotencyKey: "acc-apr30" },
      { db: fs }
    );
    // 2026-03-16 and 2026-04-16 both <= 2026-04-30 -> $25.00 + $25.00 = $50.00 accrued unpaid!
    assert.equal(
      (accRes.result as { accruedDeltaMinor: string }).accruedDeltaMinor,
      "5000"
    );
    assert.equal(readGlBalance(db, ctx, "2310"), 10000n);
    assert.equal(readGlBalance(db, ctx, "4110"), 5000n);

    const parRes = await dispatchCommand(
      ctxApr30,
      "MURABAHA_CONTRACT:PROVISION_PAR",
      { contractId },
      { idempotencyKey: "par-apr30" },
      { db: fs }
    );
    assert.equal(
      (parRes.result as { targetAllowanceMinor: string }).targetAllowanceMinor,
      "25000"
    );
    assert.equal(readGlBalance(db, ctx, "1310"), 25000n);
    assert.equal(readGlBalance(db, ctx, "5110"), 25000n);

    // 4. Write-Off (4-eyes gated): consumes 1310 ($250) first + expenses 5120 ($750), cancels unaccrued 2310 ($100) + reverses accrued unpaid 4110 ($50)
    const woStaged = await dispatchCommand(
      ctxApr30,
      "MURABAHA_CONTRACT:WRITE_OFF",
      { contractId, reason: "Uncollectible default" },
      { idempotencyKey: "wo-1" },
      { db: fs }
    );
    assert.equal(woStaged.status, "AWAITING_APPROVAL");
    const woApproved = await approveCommand(checkerApr30, woStaged.commandId, {
      db: fs,
    });
    assert.equal(woApproved.status, "PROCESSED");

    assert.equal(readContract(db, ctx, contractId).status, "WRITTEN_OFF");
    assert.equal(readGlBalance(db, ctx, "1210"), 0n);
    assert.equal(readGlBalance(db, ctx, "1215"), 0n);
    assert.equal(readGlBalance(db, ctx, "2310"), 0n);
    assert.equal(readGlBalance(db, ctx, "4110"), 0n);
    assert.equal(readGlBalance(db, ctx, "1310"), 0n);
    assert.equal(readGlBalance(db, ctx, "5120"), 75000n);

    // 5. Post-Write-Off Recovery: cap guard, partial recovery ($300), and full recovery ($700 -> WRITTEN_OFF_RECOVERED)
    await assert.rejects(
      () =>
        dispatchCommand(
          ctxApr30,
          "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
          {
            contractId,
            recoveryAmountMinor: "100001",
            paymentType: "VAULT",
          },
          { idempotencyKey: "rec-over" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "RECOVERY_EXCEEDS_WRITTEN_OFF_PRINCIPAL" &&
        err.httpStatus === 422
    );

    const rec1 = await dispatchCommand(
      ctxApr30,
      "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
      {
        contractId,
        recoveryAmountMinor: "30000",
        paymentType: "VAULT",
      },
      { idempotencyKey: "rec-1" },
      { db: fs }
    );
    assert.equal(rec1.status, "PROCESSED");
    assert.equal(readGlBalance(db, ctx, "4240"), 30000n);
    assert.equal(readContract(db, ctx, contractId).status, "WRITTEN_OFF");

    const rec2 = await dispatchCommand(
      ctxApr30,
      "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
      {
        contractId,
        recoveryAmountMinor: "70000",
        paymentType: "VAULT",
      },
      { idempotencyKey: "rec-2" },
      { db: fs }
    );
    assert.equal(rec2.status, "PROCESSED");
    assert.equal(readGlBalance(db, ctx, "4240"), 100000n);
    assert.equal(readContract(db, ctx, contractId).status, "WRITTEN_OFF_RECOVERED");
  });
});

describe("GV-08-09 — Solvency-Gated Ta'zir, Evidence-Capped Ta'widh & Neutral Comparison", () => {
  it("enforces SOLVENCY_VERIFICATION_REQUIRED on Ta'zir, strict 2410 charity segregation, and Ta'widh evidence cap", async () => {
    const { db, ctx, lotId } = await setupHarness();
    const fs = db as unknown as Firestore;
    const solventCid = await originateTestContract(db, ctx, lotId, {
      partyId: "CUST-001",
      idemSuffix: "solv",
    });
    const insolventCid = await originateTestContract(db, ctx, lotId, {
      partyId: "CUST-INSOLV",
      idemSuffix: "insolv",
    });

    // 1. Ta'zir with solvencyVerified: false -> MUST REJECT with SOLVENCY_VERIFICATION_REQUIRED
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:APPLY_OVERDUE",
          {
            contractId: solventCid,
            policyMode: "TAZIR_CHARITY",
            amountMinor: "2500",
            paymentType: "VAULT",
            solvencyVerified: false,
          },
          { idempotencyKey: "tazir-unverified" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SOLVENCY_VERIFICATION_REQUIRED" &&
        err.httpStatus === 422
    );

    // 2. Ta'zir on INSOLVENT_DISTRESSED party even with solvencyVerified: true -> MUST REJECT
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:APPLY_OVERDUE",
          {
            contractId: insolventCid,
            policyMode: "TAZIR_CHARITY",
            amountMinor: "2500",
            paymentType: "VAULT",
            solvencyVerified: true,
          },
          { idempotencyKey: "tazir-insolvent" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SOLVENCY_VERIFICATION_REQUIRED" &&
        err.httpStatus === 422
    );

    // 3. Valid Ta'zir on SOLVENT party -> DR 1110 $25 / CR 2410 $25, ZERO 4xxx income contamination!
    const tazirOk = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:APPLY_OVERDUE",
      {
        contractId: solventCid,
        policyMode: "TAZIR_CHARITY",
        amountMinor: "2500",
        paymentType: "VAULT",
        solvencyVerified: true,
      },
      { idempotencyKey: "tazir-ok" },
      { db: fs }
    );
    assert.equal(tazirOk.status, "PROCESSED");
    assert.equal(readGlBalance(db, ctx, "2410"), 2500n);
    assert.equal(readGlBalance(db, ctx, "4110"), 0n);
    assert.equal(readGlBalance(db, ctx, "4210"), 0n);
    assert.equal(readGlBalance(db, ctx, "4230"), 0n);

    // 4. Ta'widh exceeding verifiedDirectCostMinor -> TAWIDH_EVIDENCE_OR_CAP_FAILED
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:APPLY_OVERDUE",
          {
            contractId: solventCid,
            policyMode: "TAWIDH_RECOVERY",
            amountMinor: "5000",
            paymentType: "VAULT",
            actualCostEvidenceRef: "LEGAL-INV-99",
            verifiedDirectCostMinor: "4000",
            collectImmediately: false,
          },
          { idempotencyKey: "tawidh-overcap" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "TAWIDH_EVIDENCE_OR_CAP_FAILED" &&
        err.httpStatus === 422
    );

    // 5. Valid Ta'widh accrued (collectImmediately: false) -> DR 1240 / CR 4230 & contract.outstandingTawidhMinor += 4000
    const tawidhOk = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:APPLY_OVERDUE",
      {
        contractId: solventCid,
        policyMode: "TAWIDH_RECOVERY",
        amountMinor: "4000",
        paymentType: "VAULT",
        actualCostEvidenceRef: "LEGAL-INV-99",
        verifiedDirectCostMinor: "4000",
        collectImmediately: false,
      },
      { idempotencyKey: "tawidh-ok" },
      { db: fs }
    );
    assert.equal(tawidhOk.status, "PROCESSED");
    assert.equal(readGlBalance(db, ctx, "1240"), 4000n);
    assert.equal(readGlBalance(db, ctx, "4230"), 4000n);
    assert.equal(readContract(db, ctx, solventCid).outstandingTawidhMinor, "4000");

    // 6. NEUTRAL_COMPARISON blocked unless ctx.allowNeutralComparisonMode === true
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:APPLY_OVERDUE",
          {
            contractId: solventCid,
            policyMode: "NEUTRAL_COMPARISON",
            amountMinor: "1500",
            paymentType: "VAULT",
          },
          { idempotencyKey: "neutral-disabled" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "NEUTRAL_MODE_DISABLED" &&
        err.httpStatus === 422
    );

    const neutralCtx = makeCtx({ allowNeutralComparisonMode: true });
    const neutralOk = await dispatchCommand(
      neutralCtx,
      "MURABAHA_CONTRACT:APPLY_OVERDUE",
      {
        contractId: solventCid,
        policyMode: "NEUTRAL_COMPARISON",
        amountMinor: "1500",
        paymentType: "VAULT",
      },
      { idempotencyKey: "neutral-ok" },
      { db: fs }
    );
    assert.equal(neutralOk.status, "PROCESSED");
    assert.equal(readGlBalance(db, ctx, "4210"), 1500n);
    const ev = (neutralOk.result as { event: MurabahaOverdueEventDoc }).event;
    assert.equal(ev.simulationTag, "NON_SHARIAH_COMPARISON");
  });
});

describe("EOD COB Hook Integration — advanceBusinessDay -> runMurabahaCobHook", () => {
  it("runs bounded per-contract accrual on dueDate and PAR provisioning on dueDate + 1", async () => {
    const { db, ctx, lotId } = await setupHarness();
    const fs = db as unknown as Firestore;

    // Originate contract with firstDueDate = 2026-01-17 (next day)
    const contractId = await originateTestContract(db, ctx, lotId, {
      firstDueDate: "2026-01-17",
      idemSuffix: "cob",
    });

    // Day 1 COB (closing 2026-01-16 -> opens 2026-01-17): nothing due yet
    const cob1 = await advanceBusinessDay(ctx, {
      db: fs,
      hooks: [(c) => runMurabahaCobHook(c, fs)],
    });
    assert.equal(cob1.newBusinessDate, "2026-01-17");
    assert.equal(cob1.hookResults[0].journalsPosted, 0);
    assert.equal(readGlBalance(db, ctx, "4110"), 0n);

    // Day 2 COB (closing 2026-01-17 -> opens 2026-01-18): Inst #1 dueDate=2026-01-17 accrues $50.00!
    const ctxJan17 = makeCtx({ businessDate: "2026-01-17", cobDate: "2026-01-16", dateEpoch: 2 });
    const cob2 = await advanceBusinessDay(ctxJan17, {
      db: fs,
      hooks: [(c) => runMurabahaCobHook(c, fs)],
    });
    assert.equal(cob2.newBusinessDate, "2026-01-18");
    assert.equal(cob2.hookResults[0].journalsPosted, 1);
    assert.equal(readGlBalance(db, ctx, "2310"), 10000n);
    assert.equal(readGlBalance(db, ctx, "4110"), 5000n);

    // Day 3 COB (closing 2026-01-18 -> opens 2026-01-19): Inst #1 (due 2026-01-17) is now 1 DPD -> PAR_1_30 (5% = $50.00)!
    const ctxJan18 = makeCtx({ businessDate: "2026-01-18", cobDate: "2026-01-17", dateEpoch: 3 });
    const cob3 = await advanceBusinessDay(ctxJan18, {
      db: fs,
      hooks: [(c) => runMurabahaCobHook(c, fs)],
    });
    assert.equal(cob3.newBusinessDate, "2026-01-19");
    assert.equal(cob3.hookResults[0].journalsPosted, 1);
    assert.equal(readContract(db, ctx, contractId).daysPastDue, 1);
    assert.equal(readContract(db, ctx, contractId).parBucket, "PAR_1_30");
    assert.equal(readGlBalance(db, ctx, "5110"), 5000n);
    assert.equal(readGlBalance(db, ctx, "1310"), 5000n);
  });
});
