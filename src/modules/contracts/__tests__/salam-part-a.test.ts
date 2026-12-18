import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { seedDefaultProductMappings } from "@/modules/accounting/product-gl.service";
import type { DepositAccountDoc } from "@/modules/deposits/types";
import {
  approveCommand,
  dispatchCommand,
} from "@/modules/governance/command-pipeline";
import { seedMakerCheckerConfigs } from "@/modules/governance/maker-checker-config";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import type { GlBalanceDoc, JournalEntryDoc } from "@/modules/ledger/types";
import { seedDefaultOffices } from "@/modules/parties/office-service";
import type { PartyDoc } from "@/modules/parties/types";
import type { InventoryLotDoc } from "@/modules/procurement/types";
import {
  computeSalamDeliveryCostMinor,
  getSalamControlBalances,
  listSalamContracts,
  listSalamDeliveries,
} from "../salam-core";
import type { SalamContractDoc } from "../salam-types";

const TENANT_ID = "bank-syariah";
const EPOCH_ID = "ep_001";
const OFFICE_ID = "HO-001";
const BIZ_DATE = "2026-01-10";

type DocData = Record<string, unknown>;

function clone<T>(v: T): T {
  return structuredClone(v);
}

class FakeDocRef {
  constructor(
    public readonly db: FakeFirestore,
    public readonly path: string
  ) {}
  get id(): string {
    return this.path.split("/").pop() ?? "";
  }
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }
  async get() {
    const data = this.db.store.get(this.path);
    return {
      exists: data !== undefined,
      id: this.id,
      ref: this,
      data: () => (data !== undefined ? clone(data) : undefined),
    };
  }
  async set(data: DocData, opts?: { merge?: boolean }) {
    if (opts?.merge) {
      const prev = this.db.store.get(this.path) ?? {};
      this.db.store.set(this.path, { ...clone(prev), ...clone(data) });
    } else {
      this.db.store.set(this.path, clone(data));
    }
  }
  async create(data: DocData) {
    if (this.db.store.has(this.path)) {
      throw new Error(`ALREADY_EXISTS: ${this.path}`);
    }
    this.db.store.set(this.path, clone(data));
  }
  async update(data: DocData) {
    const prev = this.db.store.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.db.store.set(this.path, { ...clone(prev), ...clone(data) });
  }
  async delete() {
    this.db.store.delete(this.path);
  }
}

class FakeQuery {
  constructor(
    public readonly db: FakeFirestore,
    public readonly colPath: string,
    private readonly filters: Array<{ field: string; op: string; value: unknown }> = [],
    private readonly orderBySpec?: { field: string; dir: "asc" | "desc" },
    private readonly limitN?: number
  ) {}
  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.colPath,
      [...this.filters, { field, op, value }],
      this.orderBySpec,
      this.limitN
    );
  }
  orderBy(field: string, dir: "asc" | "desc" = "asc"): FakeQuery {
    return new FakeQuery(
      this.db,
      this.colPath,
      this.filters,
      { field, dir },
      this.limitN
    );
  }
  limit(n: number): FakeQuery {
    return new FakeQuery(
      this.db,
      this.colPath,
      this.filters,
      this.orderBySpec,
      n
    );
  }
  async get() {
    const prefix = `${this.colPath}/`;
    let entries: Array<{ id: string; ref: FakeDocRef; data: DocData }> = [];
    for (const [k, v] of this.db.store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes("/")) continue;
      let match = true;
      for (const f of this.filters) {
        const val = v[f.field];
        if (f.op === "==" && val !== f.value) match = false;
        if (f.op === "!=" && val === f.value) match = false;
        if (
          f.op === "in" &&
          Array.isArray(f.value) &&
          !f.value.includes(val)
        ) {
          match = false;
        }
      }
      if (match) {
        entries.push({ id: rest, ref: new FakeDocRef(this.db, k), data: v });
      }
    }
    if (this.orderBySpec) {
      const { field, dir } = this.orderBySpec;
      entries.sort((a, b) => {
        const av = String(a.data[field] ?? "");
        const bv = String(b.data[field] ?? "");
        return dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    if (this.limitN !== undefined) {
      entries = entries.slice(0, this.limitN);
    }
    return {
      empty: entries.length === 0,
      size: entries.length,
      docs: entries.map((e) => ({
        id: e.id,
        ref: e.ref,
        exists: true,
        data: () => clone(e.data),
      })),
    };
  }
}

class FakeCollectionRef extends FakeQuery {
  constructor(db: FakeFirestore, colPath: string) {
    super(db, colPath);
  }
  doc(id?: string): FakeDocRef {
    const docId = id ?? `auto_${++this.db.seq}`;
    return new FakeDocRef(this.db, `${this.colPath}/${docId}`);
  }
}

class FakeBatch {
  private readonly ops: Array<() => void> = [];
  constructor(private readonly db: FakeFirestore) {}
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }) {
    this.ops.push(() => {
      if (opts?.merge) {
        const prev = this.db.store.get(ref.path) ?? {};
        this.db.store.set(ref.path, { ...clone(prev), ...clone(data) });
      } else {
        this.db.store.set(ref.path, clone(data));
      }
    });
    return this;
  }
  create(ref: FakeDocRef, data: DocData) {
    this.ops.push(() => {
      if (this.db.store.has(ref.path)) {
        throw new Error(`ALREADY_EXISTS: ${ref.path}`);
      }
      this.db.store.set(ref.path, clone(data));
    });
    return this;
  }
  update(ref: FakeDocRef, data: DocData) {
    this.ops.push(() => {
      const prev = this.db.store.get(ref.path);
      if (!prev) throw new Error(`NOT_FOUND: ${ref.path}`);
      this.db.store.set(ref.path, { ...clone(prev), ...clone(data) });
    });
    return this;
  }
  delete(ref: FakeDocRef) {
    this.ops.push(() => {
      this.db.store.delete(ref.path);
    });
    return this;
  }
  async commit() {
    for (const op of this.ops) op();
  }
}

class FakeTransaction {
  private readonly staged: Array<() => void> = [];
  private hasWritten = false;
  constructor(private readonly db: FakeFirestore) {}
  private assertReadBeforeWrite() {
    if (this.hasWritten) {
      throw new Error(
        "Firestore transactions require all reads to be executed before all writes."
      );
    }
  }
  async get(refOrQuery: FakeDocRef | FakeQuery) {
    this.assertReadBeforeWrite();
    return refOrQuery.get();
  }
  async getAll(...refs: FakeDocRef[]) {
    this.assertReadBeforeWrite();
    return Promise.all(refs.map((r) => r.get()));
  }
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }) {
    this.hasWritten = true;
    this.staged.push(() => {
      if (opts?.merge) {
        const prev = this.db.store.get(ref.path) ?? {};
        this.db.store.set(ref.path, { ...clone(prev), ...clone(data) });
      } else {
        this.db.store.set(ref.path, clone(data));
      }
    });
    return this;
  }
  create(ref: FakeDocRef, data: DocData) {
    this.hasWritten = true;
    this.staged.push(() => {
      if (this.db.store.has(ref.path)) {
        throw new Error(`ALREADY_EXISTS: ${ref.path}`);
      }
      this.db.store.set(ref.path, clone(data));
    });
    return this;
  }
  update(ref: FakeDocRef, data: DocData) {
    this.hasWritten = true;
    this.staged.push(() => {
      const prev = this.db.store.get(ref.path);
      if (!prev) throw new Error(`NOT_FOUND: ${ref.path}`);
      this.db.store.set(ref.path, { ...clone(prev), ...clone(data) });
    });
    return this;
  }
  delete(ref: FakeDocRef) {
    this.hasWritten = true;
    this.staged.push(() => {
      this.db.store.delete(ref.path);
    });
    return this;
  }
  commitStaged() {
    for (const fn of this.staged) fn();
  }
}

class FakeFirestore {
  public readonly store = new Map<string, DocData>();
  public seq = 0;
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }
  doc(path: string): FakeDocRef {
    return new FakeDocRef(this, path);
  }
  batch(): FakeBatch {
    return new FakeBatch(this);
  }
  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    const tx = new FakeTransaction(this);
    const res = await fn(tx);
    tx.commitStaged();
    return res;
  }
}

function makeCtx(
  actorId: "maker_omar" | "checker_sarah" | "admin_root",
  role: "MAKER" | "CHECKER" | "ADMIN"
): ExecutionContext {
  return {
    tenantId: TENANT_ID,
    epochId: EPOCH_ID,
    epochSeq: 1,
    businessDate: BIZ_DATE,
    cobDate: "2026-01-09",
    dateEpoch: 1,
    dayStatus: "OPEN",
    officeId: OFFICE_ID,
    actorId,
    role,
    requestId: `req-${actorId}-${Date.now()}`,
    nowIso: "2026-01-10T10:00:00.000Z",
  };
}

function readGlBalance(
  db: FakeFirestore,
  glCode: string,
  assetCode: "USD" | "SPEC_UNIT"
): bigint {
  const doc = db.store.get(
    `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/gl_balances/${OFFICE_ID}__${glCode}__${assetCode}`
  ) as unknown as GlBalanceDoc | undefined;
  return doc ? BigInt(doc.netBalanceMinor) : 0n;
}

async function setupSeededEnv() {
  const db = new FakeFirestore();
  const fs = db as unknown as Firestore;
  const adminCtx = makeCtx("admin_root", "ADMIN");
  const makerCtx = makeCtx("maker_omar", "MAKER");
  const checkerCtx = makeCtx("checker_sarah", "CHECKER");

  // Seed system metadata & governance defaults
  db.store.set(`tenants/${TENANT_ID}/system/business_date`, {
    tenantId: TENANT_ID,
    epochId: EPOCH_ID,
    businessDate: BIZ_DATE,
    cobDate: "2026-01-09",
    dateEpoch: 1,
    dayStatus: "OPEN",
    updatedAtIso: adminCtx.nowIso,
  });

  for (const row of COA_SEED) {
    db.store.set(
      `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/gl_accounts/${row.glCode}`,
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
        createdAtIso: adminCtx.nowIso,
        updatedAtIso: adminCtx.nowIso,
      }
    );
  }
  await seedMakerCheckerConfigs(adminCtx, fs);
  await seedDefaultProductMappings(adminCtx, fs);
  await seedDefaultOffices(adminCtx, fs);

  // Seed active customer CUST-001 (used in smoke test & GV tests)
  const custParty: PartyDoc = {
    partyId: "CUST-001",
    partyType: "CUSTOMER",
    legalName: "Al-Falah Trading LLC",
    taxId: "TIN-001",
    officeId: OFFICE_ID,
    officeHierarchy: ".1.",
    kycStatus: "ACTIVE",
    kycTier: "TIER_2",
    solvencyStatus: "SOLVENT",
    singleObligorOverrideLimitMinor: null,
    supplierProfile: null,
    createdByUserId: "admin_root",
    createdAtUtc: adminCtx.nowIso,
    updatedAtUtc: adminCtx.nowIso,
    version: 1,
  };
  db.store.set(
    `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/parties/CUST-001`,
    custParty as unknown as DocData
  );

  // Seed active USD Wadiah deposit account for CUST-001 (for DEPOSIT_AUTO test)
  const sellerDeposit: DepositAccountDoc = {
    accountId: "ACC-SALAM-SELLER",
    accountNumber: "WAD-HO001-0001",
    partyId: "CUST-001",
    officeId: OFFICE_ID,
    productCode: "WAD-USD-01",
    assetCode: "USD",
    status: "ACTIVE",
    ledgerBalanceMinor: "0",
    activeHoldsMinor: "0",
    availableBalanceMinor: "0",
    openedBusinessDate: BIZ_DATE,
    lastActivityBusinessDate: BIZ_DATE,
    closedBusinessDate: null,
    createdByUserId: "admin_root",
    createdAtUtc: adminCtx.nowIso,
    updatedAtUtc: adminCtx.nowIso,
    version: 1,
  };
  db.store.set(
    `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/deposit_accounts/ACC-SALAM-SELLER`,
    sellerDeposit as unknown as DocData
  );

  return { db, fs, adminCtx, makerCtx, checkerCtx };
}

describe("Salam Part A — Upfront Advance, SPEC_UNIT Obligation & Physical Delivery into 1420", () => {
  it("Pure BigInt pro-rata + final residual formula guarantees zero rounding leak", () => {
    // $1,000.00 / 3.000 units -> 1.000 ($333.33) + 2.000 ($666.67)
    const step1 = computeSalamDeliveryCostMinor(100000n, 3000n, 1000n);
    assert.equal(step1.costTransferMinor, 33333n);
    assert.equal(step1.deliveryMode, "PARTIAL");
    assert.equal(step1.remainingQtyAfterMinor, 2000n);
    assert.equal(step1.remainingAdvanceAfterMinor, 66667n);

    const step2 = computeSalamDeliveryCostMinor(
      step1.remainingAdvanceAfterMinor,
      step1.remainingQtyAfterMinor,
      2000n
    );
    assert.equal(step2.costTransferMinor, 66667n);
    assert.equal(step2.deliveryMode, "FINAL");
    assert.equal(step2.remainingQtyAfterMinor, 0n);
    assert.equal(step2.remainingAdvanceAfterMinor, 0n);
    assert.equal(step1.costTransferMinor + step2.costTransferMinor, 100000n);

    // $10,000.00 / 3.000 units across 3 equal tranches -> 333333n + 333333n + 333334n = 1000000n
    const t1 = computeSalamDeliveryCostMinor(1000000n, 3000n, 1000n);
    const t2 = computeSalamDeliveryCostMinor(
      t1.remainingAdvanceAfterMinor,
      t1.remainingQtyAfterMinor,
      1000n
    );
    const t3 = computeSalamDeliveryCostMinor(
      t2.remainingAdvanceAfterMinor,
      t2.remainingQtyAfterMinor,
      1000n
    );
    assert.equal(t1.costTransferMinor, 333333n);
    assert.equal(t2.costTransferMinor, 333333n);
    assert.equal(t3.costTransferMinor, 333334n);
    assert.equal(
      t1.costTransferMinor + t2.costTransferMinor + t3.costTransferMinor,
      1000000n
    );
  });

  it("GV-09-01: Upfront Salam Advance (CASH -> 1110) with 4-Eyes Approval & Exact Mirror Reversal", async () => {
    const { db, fs, makerCtx, checkerCtx } = await setupSeededEnv();

    const staged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-GV0901",
        sellerPartyId: "CUST-001",
        sku: "SKU-WHEAT-A",
        itemName: "Organic Red Wheat (kg)",
        commodityGradeSpec: "AAOIFI Grade A, Protein >= 12%",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "1000000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-04-10",
        paymentType: "CASH",
        idempotencyKey: "gv-09-01-adv",
      },
      { idempotencyKey: "gv-09-01-adv", amountMinor: 1000000n },
      { db: fs }
    );
    assert.equal(staged.status, "AWAITING_APPROVAL");

    const approved = await approveCommand(checkerCtx, staged.commandId, {
      db: fs,
    });
    assert.equal(approved.status, "PROCESSED");

    assert.equal(readGlBalance(db, "1220", "USD"), 1000000n);
    assert.equal(readGlBalance(db, "1110", "USD"), -1000000n);
    assert.equal(readGlBalance(db, "1225", "SPEC_UNIT"), 3000n);
    assert.equal(readGlBalance(db, "9210", "SPEC_UNIT"), 3000n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);
    assert.equal(readGlBalance(db, "1910", "SPEC_UNIT"), 0n);

    // Mirror reversal via JOURNAL:REVERSE zeroes all 4 legs cleanly
    const res = approved.result as { journalEntryId: string };
    const rev = await dispatchCommand(
      makerCtx,
      "JOURNAL:REVERSE",
      {
        originalEntryId: res.journalEntryId,
        reason: "GV-09-01 mirror reversal test",
        idempotencyKey: "gv-09-01-rev",
      },
      { idempotencyKey: "gv-09-01-rev" },
      { db: fs }
    );
    if (rev.status === "AWAITING_APPROVAL") {
      await approveCommand(checkerCtx, rev.commandId, { db: fs });
    }
    assert.equal(readGlBalance(db, "1220", "USD"), 0n);
    assert.equal(readGlBalance(db, "1110", "USD"), 0n);
    assert.equal(readGlBalance(db, "1225", "SPEC_UNIT"), 0n);
    assert.equal(readGlBalance(db, "9210", "SPEC_UNIT"), 0n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);
  });

  it("GV-09-02: Non-Divisible 3-Tranche Partial & Final Physical Delivery into 1420 (Zero Rounding Leak)", async () => {
    const { db, fs, makerCtx, checkerCtx } = await setupSeededEnv();

    const staged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-GV0902",
        sellerPartyId: "CUST-001",
        sku: "SKU-RICE-PREM",
        itemName: "Premium White Rice",
        commodityGradeSpec: "Grade A Long Grain",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "1000000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-04-10",
        paymentType: "WIRE",
        idempotencyKey: "gv-09-02-adv",
      },
      { idempotencyKey: "gv-09-02-adv", amountMinor: 1000000n },
      { db: fs }
    );
    await approveCommand(checkerCtx, staged.commandId, { db: fs });

    // Tranche 1: 1.000 unit -> $3,333.33
    const d1 = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: "SLM-GV0902",
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-01",
        idempotencyKey: "gv-09-02-d1",
      },
      { idempotencyKey: "gv-09-02-d1" },
      { db: fs }
    );
    assert.equal(d1.status, "PROCESSED");
    assert.equal(readGlBalance(db, "1420", "USD"), 333333n);
    assert.equal(readGlBalance(db, "1220", "USD"), 666667n);
    assert.equal(readGlBalance(db, "1225", "SPEC_UNIT"), 2000n);
    assert.equal(readGlBalance(db, "9210", "SPEC_UNIT"), 2000n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);

    // Tranche 2: 1.000 unit -> $3,333.33
    const d2 = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: "SLM-GV0902",
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-02",
        idempotencyKey: "gv-09-02-d2",
      },
      { idempotencyKey: "gv-09-02-d2" },
      { db: fs }
    );
    assert.equal(d2.status, "PROCESSED");
    assert.equal(readGlBalance(db, "1420", "USD"), 666666n);
    assert.equal(readGlBalance(db, "1220", "USD"), 333334n);

    // Tranche 3 (Final): 1.000 unit -> $3,333.34 (absorbs +1 cent remainder)
    const d3 = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: "SLM-GV0902",
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-03",
        idempotencyKey: "gv-09-02-d3",
      },
      { idempotencyKey: "gv-09-02-d3" },
      { db: fs }
    );
    assert.equal(d3.status, "PROCESSED");
    assert.equal(readGlBalance(db, "1420", "USD"), 1000000n);
    assert.equal(readGlBalance(db, "1220", "USD"), 0n);
    assert.equal(readGlBalance(db, "1225", "SPEC_UNIT"), 0n);
    assert.equal(readGlBalance(db, "9210", "SPEC_UNIT"), 0n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);
    assert.equal(readGlBalance(db, "1910", "SPEC_UNIT"), 0n);

    // Sum of SALAM_DELIVERY inventory lots === GL(1420)
    const lotPrefix = `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/inventory_lots/`;
    let salamLotCostSum = 0n;
    let salamLotQtySum = 0n;
    for (const [k, v] of db.store.entries()) {
      if (!k.startsWith(lotPrefix)) continue;
      const lot = v as unknown as InventoryLotDoc;
      if (lot.sourceType === "SALAM_DELIVERY") {
        salamLotCostSum += BigInt(lot.totalCostMinor);
        salamLotQtySum += BigInt(lot.ownedQtyMinor);
      }
    }
    assert.equal(salamLotCostSum, 1000000n);
    assert.equal(salamLotQtySum, 3000n);

    // Further delivery on FULFILLED contract is blocked (409 SALAM_CONTRACT_TERMINAL)
    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "SALAM_CONTRACT:FULFILL_DELIVERY",
          {
            contractId: "SLM-GV0902",
            deliveredQtyMinor: "1",
            qualityInspectionRef: "QC-04",
            idempotencyKey: "gv-09-02-d4",
          },
          { idempotencyKey: "gv-09-02-d4" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.httpStatus === 409 &&
        err.code === "SALAM_CONTRACT_TERMINAL"
    );
  });

  it("Smoke Test Vector: $1,000.00 via WIRE (1140) for 3.000 units -> Partial 1.000 ($333.33) + Final 2.000 ($666.67)", async () => {
    const { db, fs, makerCtx, checkerCtx } = await setupSeededEnv();

    const staged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-SMOKE-01",
        sellerPartyId: "CUST-001",
        sku: "SKU-RICE-PREM",
        itemName: "Premium White Rice",
        commodityGradeSpec: "AAOIFI Grade A",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-04-10",
        paymentType: "WIRE",
        idempotencyKey: "smoke-adv-1",
      },
      { idempotencyKey: "smoke-adv-1", amountMinor: 100000n },
      { db: fs }
    );
    assert.equal(staged.status, "AWAITING_APPROVAL");
    await approveCommand(checkerCtx, staged.commandId, { db: fs });

    assert.equal(readGlBalance(db, "1220", "USD"), 100000n);
    assert.equal(readGlBalance(db, "1140", "USD"), -100000n);
    assert.equal(readGlBalance(db, "1225", "SPEC_UNIT"), 3000n);
    assert.equal(readGlBalance(db, "9210", "SPEC_UNIT"), 3000n);

    // Partial delivery: 1.000 unit -> $333.33
    await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: "SLM-SMOKE-01",
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-SMK-1",
        idempotencyKey: "smoke-del-1",
      },
      { idempotencyKey: "smoke-del-1" },
      { db: fs }
    );

    const midContract = db.store.get(
      `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/salam_contracts/SLM-SMOKE-01`
    ) as unknown as SalamContractDoc;
    assert.equal(midContract.status, "PARTIALLY_DELIVERED");
    assert.equal(readGlBalance(db, "1420", "USD"), 33333n);
    assert.equal(readGlBalance(db, "1220", "USD"), 66667n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);

    // Final delivery: 2.000 units -> $666.67
    await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: "SLM-SMOKE-01",
        deliveredQtyMinor: "2000",
        qualityInspectionRef: "QC-SMK-2",
        idempotencyKey: "smoke-del-2",
      },
      { idempotencyKey: "smoke-del-2" },
      { db: fs }
    );

    const finalContract = db.store.get(
      `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/salam_contracts/SLM-SMOKE-01`
    ) as unknown as SalamContractDoc;
    assert.equal(finalContract.status, "FULFILLED");
    assert.equal(finalContract.outstandingAdvanceMinor, "0");

    const balSnap = await getSalamControlBalances(makerCtx, OFFICE_ID, fs);
    assert.equal(balSnap.salamInventoryMinor, "100000");
    assert.equal(balSnap.salamAdvanceMinor, "0");
    assert.equal(balSnap.specControlMinor, "0");
    assert.equal(balSnap.specMemoMinor, "0");
    assert.equal(balSnap.multiAssetBridgeUsdMinor, "0");

    const deliveries = await listSalamDeliveries(makerCtx, OFFICE_ID, fs);
    assert.equal(deliveries.length, 2);
  });

  it("DEPOSIT_AUTO credits seller USD Wadiah account (2110) atomically on Salam advance", async () => {
    const { db, fs, makerCtx, checkerCtx } = await setupSeededEnv();

    const staged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-DEP-01",
        sellerPartyId: "CUST-001",
        sku: "SKU-DATES-MED",
        itemName: "Medjool Dates",
        commodityGradeSpec: "Grade A Export",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "500000",
        contractedQtyMinor: "2000",
        maturityDate: "2026-04-10",
        paymentType: "DEPOSIT_AUTO",
        sellerDepositAccountId: "ACC-SALAM-SELLER",
        idempotencyKey: "dep-auto-01",
      },
      { idempotencyKey: "dep-auto-01", amountMinor: 500000n },
      { db: fs }
    );
    const approved = await approveCommand(checkerCtx, staged.commandId, {
      db: fs,
    });
    assert.equal(approved.status, "PROCESSED");

    const accDoc = db.store.get(
      `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/deposit_accounts/ACC-SALAM-SELLER`
    ) as unknown as DepositAccountDoc;
    assert.equal(accDoc.ledgerBalanceMinor, "500000");
    assert.equal(accDoc.availableBalanceMinor, "500000");
    assert.equal(readGlBalance(db, "1220", "USD"), 500000n);
    assert.equal(readGlBalance(db, "2110", "USD"), 500000n);
    assert.equal(readGlBalance(db, "1910", "USD"), 0n);
  });

  it("Enforces validation guards and AAOIFI FAS 7 Parallel Salam distinct-counterparty lock", async () => {
    const { db, fs, makerCtx, checkerCtx } = await setupSeededEnv();

    // Missing commodity grade spec -> 422 SALAM_MISSING_SPEC
    const badSpecStage = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        sellerPartyId: "CUST-001",
        sku: "SKU-RICE",
        itemName: "Rice",
        commodityGradeSpec: "   ",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "1000",
        maturityDate: "2026-04-10",
        paymentType: "CASH",
        idempotencyKey: "bad-spec",
      },
      { idempotencyKey: "bad-spec" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(checkerCtx, badSpecStage.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError && err.code === "SALAM_MISSING_SPEC"
    );

    // Maturity date <= businessDate -> 422 SALAM_INVALID_MATURITY_DATE
    const badDateStage = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        sellerPartyId: "CUST-001",
        sku: "SKU-RICE",
        itemName: "Rice",
        commodityGradeSpec: "Grade A",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "1000",
        maturityDate: "2026-01-10",
        paymentType: "CASH",
        idempotencyKey: "bad-date",
      },
      { idempotencyKey: "bad-date" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(checkerCtx, badDateStage.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SALAM_INVALID_MATURITY_DATE"
    );

    // Originate valid Original Salam with CUST-001
    const origStage = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-ORIG-01",
        sellerPartyId: "CUST-001",
        sku: "SKU-RICE",
        itemName: "Rice",
        commodityGradeSpec: "Grade A",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "1000",
        maturityDate: "2026-04-10",
        paymentType: "CASH",
        idempotencyKey: "orig-01",
      },
      { idempotencyKey: "orig-01" },
      { db: fs }
    );
    await approveCommand(checkerCtx, origStage.commandId, { db: fs });

    // Parallel Salam targeting SAME counterparty (CUST-001) -> 422 PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN
    const parStage = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        contractId: "SLM-PAR-BAD",
        salamRole: "BANK_AS_SELLER_PARALLEL",
        sellerPartyId: "CUST-001",
        buyerPartyId: "CUST-001",
        parallelSourceContractId: "SLM-ORIG-01",
        sku: "SKU-RICE",
        itemName: "Rice",
        commodityGradeSpec: "Grade A",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "1000",
        maturityDate: "2026-04-10",
        paymentType: "CASH",
        idempotencyKey: "par-bad",
      },
      { idempotencyKey: "par-bad" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(checkerCtx, parStage.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN"
    );

    // Check that ZERO Salam journal entry ever touched GL 1910
    const jePrefix = `tenants/${TENANT_ID}/epochs/${EPOCH_ID}/journal_entries/`;
    const entries = await listSalamContracts(makerCtx, OFFICE_ID, fs);
    assert.equal(entries.length, 1);
    const advJe = db.store.get(
      `${jePrefix}${entries[0].advanceJournalId}`
    ) as unknown as JournalEntryDoc | undefined;
    assert.ok(advJe);
    assert.equal(
      advJe.legs.some((l) => l.glCode === "1910"),
      false
    );
  });
});
