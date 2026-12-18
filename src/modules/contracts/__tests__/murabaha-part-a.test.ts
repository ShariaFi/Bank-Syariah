import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { seedDefaultProductMappings } from "@/modules/accounting/product-gl.service";
import {
  approveCommand,
  dispatchCommand,
} from "@/modules/governance/command-pipeline";
import { seedMakerCheckerConfigs } from "@/modules/governance/maker-checker-config";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import type { GlBalanceDoc, JournalEntryDoc } from "@/modules/ledger/types";
import { seedDefaultOffices } from "@/modules/parties/office-service";
import { createPartyTx } from "@/modules/parties/party-service";
import {
  buildInventoryLotId,
  prepareReceiveSalamInventoryTx,
} from "@/modules/procurement/inventory-service";
import type { InventoryLotDoc } from "@/modules/procurement/types";
import {
  addMonthsClamped,
  generateMurabahaSchedule,
} from "../murabaha-schedule";
import type {
  MurabahaContractDoc,
  MurabahaInstallmentDoc,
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
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this["db"], `${this.path}/${id}`, id);
  }
}

class FakeBatch {
  private readonly ops: Array<() => void> = [];

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.ops.push(() => ref["db"].setDoc(ref.path, data, opts?.merge));
    return this;
  }

  update(ref: FakeDocRef, data: Record<string, unknown>): this {
    this.ops.push(() => ref["db"].updateDoc(ref.path, data));
    return this;
  }

  async commit(): Promise<void> {
    for (const op of this.ops) op();
  }
}

class FakeTransaction {
  private wrote = false;
  private readonly pendingOps: Array<() => void> = [];

  constructor(private readonly db: FakeFirestore) {}

  async get(target: FakeDocRef | FakeQuery): Promise<unknown> {
    if (this.wrote) {
      throw new Error(
        "FIRESTORE_TX_VIOLATION: Transaction read attempted after write!"
      );
    }
    if (target instanceof FakeDocRef) {
      return this.db.getDoc(target.path);
    }
    return target.get();
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    if (this.wrote) {
      throw new Error(
        "FIRESTORE_TX_VIOLATION: Transaction getAll attempted after write!"
      );
    }
    return refs.map((r) => this.db.getDoc(r.path));
  }

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.wrote = true;
    this.pendingOps.push(() => this.db.setDoc(ref.path, data, opts?.merge));
    return this;
  }

  update(ref: FakeDocRef, data: Record<string, unknown>): this {
    this.wrote = true;
    this.pendingOps.push(() => this.db.updateDoc(ref.path, data));
    return this;
  }

  delete(ref: FakeDocRef): this {
    this.wrote = true;
    this.pendingOps.push(() => this.db.store.delete(ref.path));
    return this;
  }

  flush(): void {
    for (const op of this.pendingOps) op();
  }
}

class FakeFirestore {
  public store = new Map<string, Record<string, unknown>>();

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }

  doc(path: string): FakeDocRef {
    const parts = path.split("/");
    return new FakeDocRef(this, path, parts[parts.length - 1]);
  }

  batch(): FakeBatch {
    return new FakeBatch();
  }

  getDoc(path: string): FakeDocSnap {
    const parts = path.split("/");
    const id = parts[parts.length - 1];
    return new FakeDocSnap(
      new FakeDocRef(this, path, id),
      id,
      this.store.get(path)
    );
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

  updateDoc(path: string, data: Record<string, unknown>): void {
    const existing = this.store.get(path);
    if (!existing) {
      throw new Error(`Document not found for update: ${path}`);
    }
    this.store.set(path, { ...existing, ...structuredClone(data) });
  }

  async runTransaction<T>(
    fn: (tx: FakeTransaction) => Promise<T>
  ): Promise<T> {
    const tx = new FakeTransaction(this);
    const result = await fn(tx);
    tx.flush();
    return result;
  }
}

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: "bank-test",
    epochId: "ep_mrb_a",
    epochSeq: 1,
    businessDate: "2026-01-31",
    cobDate: "2026-01-30",
    dateEpoch: 1,
    dayStatus: "OPEN",
    actorId: "maker_omar",
    role: "MAKER",
    officeId: "HO-001",
    allowNeutralComparisonMode: false,
    requestId: "req-step08a-test",
    nowIso: "2026-01-31T10:00:00.000Z",
    ...overrides,
  };
}

async function bootstrapTestEnv(ctx: ExecutionContext): Promise<FakeFirestore> {
  const fakeDb = new FakeFirestore();
  const db = fakeDb as unknown as Firestore;

  const nowIso = ctx.nowIso;
  for (const row of COA_SEED) {
    fakeDb.setDoc(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_accounts/${row.glCode}`,
      {
        glCode: row.glCode,
        name: row.name,
        parentId: row.parentId,
        classification: row.classification,
        usage: row.usage,
        normalSide: row.normalSide,
        manualEntriesAllowed: row.manualEntriesAllowed,
        disabled: false,
        allowedAssets: [...row.allowedAssets],
        tagCode: null,
        description: null,
        version: 1,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      }
    );
  }

  await seedMakerCheckerConfigs(ctx, db);
  await seedDefaultProductMappings(ctx, db);
  await seedDefaultOffices(ctx, db);

  // Create ACTIVE customer CUST-001 ($20,000 override limit)
  await db.runTransaction(async (tx) => {
    const p1 = await createPartyTx(
      tx,
      ctx,
      {
        partyId: "CUST-001",
        partyType: "CUSTOMER",
        legalName: "Amina Al-Farsi",
        officeId: ctx.officeId,
        taxOrIdRef: "ID-2026-001",
        singleObligorOverrideLimitMinor: "2000000",
        activateImmediately: true,
      },
      db
    );
    p1.commit(tx);
  });

  // Create PENDING customer CUST-PEND
  await db.runTransaction(async (tx) => {
    const p2 = await createPartyTx(
      tx,
      ctx,
      {
        partyId: "CUST-PEND",
        partyType: "CUSTOMER",
        legalName: "Pending Applicant",
        officeId: ctx.officeId,
        taxOrIdRef: "ID-2026-002",
        activateImmediately: false,
      },
      db
    );
    p2.commit(tx);
  });

  return fakeDb;
}

function seedOwnedLot(
  fakeDb: FakeFirestore,
  ctx: ExecutionContext,
  params: {
    sku: string;
    batchId: string;
    warehouseId?: string;
    itemName: string;
    ownedQtyMinor: bigint;
    totalCostMinor: bigint;
  }
): string {
  const warehouseId = params.warehouseId ?? "WH-MAIN";
  const lotId = buildInventoryLotId(
    ctx.officeId,
    warehouseId,
    params.sku,
    params.batchId
  );
  const weightedAvg =
    params.ownedQtyMinor > 0n
      ? (params.totalCostMinor * 1000n) / params.ownedQtyMinor
      : 0n;
  const lot: InventoryLotDoc = {
    lotId,
    officeId: ctx.officeId,
    warehouseId,
    sku: params.sku.toUpperCase(),
    batchId: params.batchId.toUpperCase(),
    itemName: params.itemName,
    sourceType: "PROCUREMENT",
    sourceGlRole: "INVENTORY_ASSET",
    ownedQtyMinor: params.ownedQtyMinor.toString(10),
    reservedQtyMinor: "0",
    totalCostMinor: params.totalCostMinor.toString(10),
    weightedAvgUnitCostMinor: weightedAvg.toString(10),
    status: "AVAILABLE",
    sourceContractId: "PO-TEST-001",
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };
  fakeDb.setDoc(
    `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/inventory_lots/${lotId}`,
    lot as unknown as Record<string, unknown>
  );

  // Seed matching GL 1410 inventory balance for clean balance-sheet assertions
  const balPath = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${ctx.officeId}__1410__USD`;
  const existing = fakeDb.store.get(balPath) as GlBalanceDoc | undefined;
  const prevDebit = existing ? BigInt(existing.debitTotalMinor) : 0n;
  const prevCredit = existing ? BigInt(existing.creditTotalMinor) : 0n;
  const nextDebit = prevDebit + params.totalCostMinor;
  fakeDb.setDoc(balPath, {
    balanceKey: `${ctx.officeId}__1410__USD`,
    officeId: ctx.officeId,
    glCode: "1410",
    assetCode: "USD",
    debitTotalMinor: nextDebit.toString(10),
    creditTotalMinor: prevCredit.toString(10),
    netBalanceMinor: (nextDebit - prevCredit).toString(10),
    updatedAtIso: ctx.nowIso,
    version: (existing?.version ?? 0) + 1,
  });

  return lotId;
}

function getGlBal(
  fakeDb: FakeFirestore,
  ctx: ExecutionContext,
  glCode: string
): bigint {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${ctx.officeId}__${glCode}__USD`;
  const doc = fakeDb.store.get(path) as GlBalanceDoc | undefined;
  return doc ? BigInt(doc.netBalanceMinor) : 0n;
}

function getJournal(
  fakeDb: FakeFirestore,
  ctx: ExecutionContext,
  entryId: string
): JournalEntryDoc {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/journal_entries/${entryId}`;
  const doc = fakeDb.store.get(path) as JournalEntryDoc | undefined;
  assert.ok(doc, `Expected journal_entries/${entryId} to exist`);
  return doc;
}

describe("Step 08A — Murabaha Origination, Bank-Owned Inventory Guard & BigInt Schedule Engine", () => {
  it("registers MURABAHA_CONTRACT:EXECUTE as a TWO_PHASE handler", () => {
    const handler = COMMAND_HANDLERS["MURABAHA_CONTRACT:EXECUTE"];
    assert.ok(handler, "Expected MURABAHA_CONTRACT:EXECUTE to be registered");
    assert.equal(handler.kind, "TWO_PHASE");
  });

  it("Pure BigInt Schedule Engine: exact remainder absorption & UTC month-end clamping", () => {
    // Non-divisible $1,000.00 / 3 = 33333n, 33333n, 33334n; $150.00 / 3 = 5000n each
    const s1 = generateMurabahaSchedule({
      contractId: "MRB-TEST-1",
      officeId: "HO-001",
      costPriceMinor: 100000n,
      marginMinor: 15000n,
      installmentCount: 3,
      firstDueDate: "2026-01-31",
      startSeq: 1,
      scheduleVersion: 1,
    });
    assert.equal(s1.length, 3);
    assert.equal(s1[0].principalDueMinor, "33333");
    assert.equal(s1[1].principalDueMinor, "33333");
    assert.equal(s1[2].principalDueMinor, "33334");
    assert.equal(s1[0].dueDate, "2026-01-31");
    assert.equal(s1[1].dueDate, "2026-02-28"); // Clamped Feb non-leap
    assert.equal(s1[2].dueDate, "2026-03-31"); // Restored to 31st

    // Leap year month-end clamping
    assert.equal(addMonthsClamped("2024-01-31", 1), "2024-02-29");
    assert.equal(addMonthsClamped("2026-01-31", 3), "2026-04-30");

    // Stress-test prime denominators for exact zero-drift conservation
    for (const n of [3, 7, 11, 13, 29, 360]) {
      const cost = 987654321n;
      const margin = 123456789n;
      const rows = generateMurabahaSchedule({
        contractId: `MRB-P-${n}`,
        officeId: "HO-001",
        costPriceMinor: cost,
        marginMinor: margin,
        installmentCount: n,
        firstDueDate: "2026-02-15",
        startSeq: 1,
        scheduleVersion: 1,
      });
      const sumP = rows.reduce((acc, r) => acc + BigInt(r.principalDueMinor), 0n);
      const sumM = rows.reduce((acc, r) => acc + BigInt(r.marginDueMinor), 0n);
      assert.equal(sumP, cost, `Principal sum mismatch for N=${n}`);
      assert.equal(sumM, margin, `Margin sum mismatch for N=${n}`);
    }
  });

  it("GV-08-01: Origination, Inventory Lock, 4-Leg Deferred Margin JE, Zero Day-0 Income & Exact Schedule", async () => {
    const ctx = makeCtx({ businessDate: "2026-01-31" });
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    const lotId = seedOwnedLot(fakeDb, ctx, {
      sku: "SKU-LAPTOP-01",
      batchId: "BATCH-01",
      itemName: "Enterprise Laptop Bundle",
      ownedQtyMinor: 1000n, // 1.000 unit
      totalCostMinor: 1000000n, // $10,000.00
    });

    const execRes = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        officeId: ctx.officeId,
        partyId: "CUST-001",
        lotId,
        skuId: "SKU-LAPTOP-01",
        qtyMinor: "1000",
        marginMinor: "100000", // $1,000.00
        installmentCount: 3,
        firstDueDate: "2026-02-28",
      },
      {
        idempotencyKey: "gv-08-01-exec",
        amountMinor: 1100000n,
        assetCode: "USD",
      },
      { db }
    );

    assert.equal(execRes.status, "PROCESSED");
    const result = execRes.result as {
      contract: MurabahaContractDoc;
      installments: MurabahaInstallmentDoc[];
      journalEntryId: string;
    };

    // 1. Verify exact 4-leg JE: DR 1210 1000000 + DR 1215 100000 / CR 1410 1000000 + CR 2310 100000
    const je = getJournal(fakeDb, ctx, result.journalEntryId);
    assert.equal(je.legs.length, 4);
    assert.ok(je.legs.some((l) => l.glCode === "1210" && l.side === "DEBIT" && l.amountMinor === "1000000"));
    assert.ok(je.legs.some((l) => l.glCode === "1215" && l.side === "DEBIT" && l.amountMinor === "100000"));
    assert.ok(je.legs.some((l) => l.glCode === "1410" && l.side === "CREDIT" && l.amountMinor === "1000000"));
    assert.ok(je.legs.some((l) => l.glCode === "2310" && l.side === "CREDIT" && l.amountMinor === "100000"));

    // 2. Verify live GL balances & ZERO Day-0 recognized income (4110 === 0n)
    assert.equal(getGlBal(fakeDb, ctx, "1410"), 0n);
    assert.equal(getGlBal(fakeDb, ctx, "1210"), 1000000n);
    assert.equal(getGlBal(fakeDb, ctx, "1215"), 100000n);
    assert.equal(getGlBal(fakeDb, ctx, "2310"), 100000n);
    assert.equal(getGlBal(fakeDb, ctx, "4110"), 0n);

    // 3. Verify exact installment schedule remainders
    assert.equal(result.installments.length, 3);
    assert.equal(result.installments[0].dueDate, "2026-02-28");
    assert.equal(result.installments[0].principalDueMinor, "333333");
    assert.equal(result.installments[0].marginDueMinor, "33333");
    assert.equal(result.installments[0].totalDueMinor, "366666");

    assert.equal(result.installments[1].dueDate, "2026-03-28");
    assert.equal(result.installments[1].principalDueMinor, "333333");
    assert.equal(result.installments[1].marginDueMinor, "33333");

    assert.equal(result.installments[2].dueDate, "2026-04-28");
    assert.equal(result.installments[2].principalDueMinor, "333334");
    assert.equal(result.installments[2].marginDueMinor, "33334");
    assert.equal(result.installments[2].totalDueMinor, "366668");

    // 4. Negative test: second origination on depleted lot MUST reject with 422 INSUFFICIENT_OWNED_INVENTORY
    const jeCountBefore = Array.from(fakeDb.store.keys()).filter((k) =>
      k.includes("/journal_entries/")
    ).length;

    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EXECUTE",
          {
            officeId: ctx.officeId,
            partyId: "CUST-001",
            lotId,
            qtyMinor: "1000",
            marginMinor: "10000",
            installmentCount: 3,
            firstDueDate: "2026-02-28",
          },
          { idempotencyKey: "gv-08-01-second-fail", amountMinor: 10000n },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "INSUFFICIENT_OWNED_INVENTORY" &&
        err.httpStatus === 422
    );

    const jeCountAfter = Array.from(fakeDb.store.keys()).filter((k) =>
      k.includes("/journal_entries/")
    ).length;
    assert.equal(
      jeCountAfter,
      jeCountBefore,
      "Failed inventory guard must emit ZERO ledger writes"
    );
  });

  it("Enforces Hard Guards: 999.000 qty rejection, ACCRUAL_UPFRONT block, Exposure Limit & Inactive Party", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    const lotId = seedOwnedLot(fakeDb, ctx, {
      sku: "SOLAR-PNL-400W",
      batchId: "B01",
      itemName: "400W Solar Panel",
      ownedQtyMinor: 10000n, // 10.000 units
      totalCostMinor: 500000n, // $5,000.00 ($500/unit)
    });

    // 1. 999.000 units exceeds 10.000 owned -> INSUFFICIENT_OWNED_INVENTORY before any ledger write
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EXECUTE",
          {
            partyId: "CUST-001",
            lotId,
            qtyMinor: "999000",
            marginMinor: "15000",
            installmentCount: 3,
            firstDueDate: "2026-02-28",
          },
          { idempotencyKey: "guard-999-units", amountMinor: 15000n },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "INSUFFICIENT_OWNED_INVENTORY" &&
        err.httpStatus === 422
    );

    // 2. Inactive (PENDING) customer -> PARTY_NOT_ACTIVE
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EXECUTE",
          {
            partyId: "CUST-PEND",
            lotId,
            qtyMinor: "2000",
            marginMinor: "15000",
            installmentCount: 3,
            firstDueDate: "2026-02-28",
          },
          { idempotencyKey: "guard-inactive-party", amountMinor: 115000n },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARTY_NOT_ACTIVE" &&
        err.httpStatus === 422
    );

    // 3. Exposure limit check: CUST-001 limit is $20,000.00 (2000000n); try $20,500.00 sale price
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EXECUTE",
          {
            partyId: "CUST-001",
            lotId,
            qtyMinor: "2000", // $1,000.00 cost
            marginMinor: "1950000", // $19,500.00 margin -> $20,500.00 total > $20,000 limit
            installmentCount: 3,
            firstDueDate: "2026-02-28",
          },
          { idempotencyKey: "guard-exposure", amountMinor: 2050000n },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "EXPOSURE_LIMIT_EXCEEDED" &&
        err.httpStatus === 422
    );

    // 4. Shariah ACCRUAL_UPFRONT hard rejection
    const mrbPath = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/product_gl_mappings/MRB-RETAIL-01`;
    fakeDb.updateDoc(mrbPath, { accountingRegime: "ACCRUAL_UPFRONT" });

    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "MURABAHA_CONTRACT:EXECUTE",
          {
            partyId: "CUST-001",
            lotId,
            qtyMinor: "2000",
            marginMinor: "15000",
            installmentCount: 3,
            firstDueDate: "2026-02-28",
          },
          { idempotencyKey: "guard-upfront", amountMinor: 115000n },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SHARIAH_ACCRUAL_UPFRONT_FORBIDDEN" &&
        err.httpStatus === 422
    );
  });

  it("Supports SALAM_INVENTORY (1420) lot consumption, zero-margin Tawliyah & $25k Maker-Checker staging", async () => {
    const ctx = makeCtx();
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    // Capitalize Salam Inventory lot (sourceGlRole = SALAM_INVENTORY -> 1420)
    let salamLotId = "";
    await db.runTransaction(async (tx) => {
      const op = await prepareReceiveSalamInventoryTx(
        tx,
        ctx,
        {
          warehouseId: "WH-AGRI",
          sku: "WHEAT-G1",
          batchId: "HARVEST-26",
          itemName: "Grade 1 Wheat",
          qtyMinor: 4000n, // 4.000 MT
          costMinor: 200000n, // $2,000.00
          sourceContractId: "SLM-001",
        },
        db
      );
      salamLotId = op.lotId;
      op.commit(tx);
    });

    // Zero-margin Murabaha (Tawliyah) consuming 2.000 MT ($1,000.00) of Salam Inventory
    const salamSale = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        partyId: "CUST-001",
        lotId: salamLotId,
        qtyMinor: "2000",
        marginMinor: "0",
        installmentCount: 2,
        firstDueDate: "2026-02-28",
      },
      { idempotencyKey: "salam-lot-tawliyah", amountMinor: 100000n },
      { db }
    );
    assert.equal(salamSale.status, "PROCESSED");
    const jeSalam = getJournal(
      fakeDb,
      ctx,
      (salamSale.result as { journalEntryId: string }).journalEntryId
    );
    assert.equal(jeSalam.legs.length, 2, "Zero-margin Murabaha emits strictly 2 legs");
    assert.ok(jeSalam.legs.some((l) => l.glCode === "1210" && l.side === "DEBIT" && l.amountMinor === "100000"));
    assert.ok(jeSalam.legs.some((l) => l.glCode === "1420" && l.side === "CREDIT" && l.amountMinor === "100000"));

    // High-value Murabaha >= $25,000.00 stages AWAITING_APPROVAL and executes on Checker approval
    fakeDb.updateDoc(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/parties/CUST-001`,
      { singleObligorOverrideLimitMinor: "10000000" }
    );
    const bigLotId = seedOwnedLot(fakeDb, ctx, {
      sku: "CNC-MILL-01",
      batchId: "B99",
      itemName: "Industrial CNC Machine",
      ownedQtyMinor: 1000n,
      totalCostMinor: 2500000n, // $25,000.00
    });

    const staged = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        partyId: "CUST-001",
        lotId: bigLotId,
        qtyMinor: "1000",
        marginMinor: "300000", // $3,000.00 -> total $28,000.00 >= $25,000 threshold
        installmentCount: 12,
        firstDueDate: "2026-02-28",
      },
      { idempotencyKey: "big-mrb-28k", amountMinor: 2800000n },
      { db }
    );
    assert.equal(staged.status, "AWAITING_APPROVAL");

    const approved = await approveCommand(checkerCtx, staged.commandId, { db });
    assert.equal(approved.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "1210"), 2600000n); // $1k + $25k
    assert.equal(getGlBal(fakeDb, ctx, "2310"), 300000n);
    assert.equal(getGlBal(fakeDb, ctx, "4110"), 0n);
  });
});
