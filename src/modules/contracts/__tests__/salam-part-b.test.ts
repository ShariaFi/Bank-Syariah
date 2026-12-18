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
import { getSalamControlBalances } from "../salam-core";
import {
  computeSalamSpotSalePnl,
  getSalamPartBGlBalances,
  listSalamSpotSales,
} from "../salam-lifecycle-ops";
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
    private readonly filters: Array<{
      field: string;
      op: string;
      value: unknown;
    }> = [],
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
    const docId = id ?? `auto_${Math.random().toString(36).slice(2, 10)}`;
    return new FakeDocRef(this.db, `${this.colPath}/${docId}`);
  }
}

class FakeTransaction {
  private readonly ops: Array<() => void> = [];
  private wrote = false;

  async get(target: FakeDocRef | FakeQuery) {
    if (this.wrote) {
      throw new Error(
        "FIRESTORE_TX_ORDER_VIOLATION: reads cannot occur after writes inside a transaction."
      );
    }
    return target.get();
  }
  async getAll(...refs: FakeDocRef[]) {
    if (this.wrote) {
      throw new Error(
        "FIRESTORE_TX_ORDER_VIOLATION: getAll cannot occur after writes inside a transaction."
      );
    }
    return Promise.all(refs.map((r) => r.get()));
  }
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }) {
    this.wrote = true;
    const snap = clone(data);
    this.ops.push(() => {
      if (opts?.merge) {
        const prev = ref.db.store.get(ref.path) ?? {};
        ref.db.store.set(ref.path, { ...clone(prev), ...snap });
      } else {
        ref.db.store.set(ref.path, snap);
      }
    });
    return this;
  }
  create(ref: FakeDocRef, data: DocData) {
    this.wrote = true;
    const snap = clone(data);
    this.ops.push(() => {
      if (ref.db.store.has(ref.path)) {
        throw new Error(`ALREADY_EXISTS: ${ref.path}`);
      }
      ref.db.store.set(ref.path, snap);
    });
    return this;
  }
  update(ref: FakeDocRef, data: DocData) {
    this.wrote = true;
    const snap = clone(data);
    this.ops.push(() => {
      const prev = ref.db.store.get(ref.path);
      if (!prev) throw new Error(`NOT_FOUND: ${ref.path}`);
      ref.db.store.set(ref.path, { ...clone(prev), ...snap });
    });
    return this;
  }
  delete(ref: FakeDocRef) {
    this.wrote = true;
    this.ops.push(() => {
      ref.db.store.delete(ref.path);
    });
    return this;
  }
  commit() {
    for (const op of this.ops) op();
  }
}

class FakeWriteBatch {
  private readonly ops: Array<() => void> = [];
  set(ref: FakeDocRef, data: DocData, opts?: { merge?: boolean }) {
    const snap = clone(data);
    this.ops.push(() => {
      if (opts?.merge) {
        const prev = ref.db.store.get(ref.path) ?? {};
        ref.db.store.set(ref.path, { ...clone(prev), ...snap });
      } else {
        ref.db.store.set(ref.path, snap);
      }
    });
    return this;
  }
  async commit() {
    for (const op of this.ops) op();
  }
}

class FakeFirestore {
  public readonly store = new Map<string, DocData>();
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }
  doc(path: string): FakeDocRef {
    return new FakeDocRef(this, path);
  }
  batch(): FakeWriteBatch {
    return new FakeWriteBatch();
  }
  async runTransaction<T>(
    fn: (tx: FakeTransaction) => Promise<T>
  ): Promise<T> {
    const tx = new FakeTransaction();
    const res = await fn(tx);
    tx.commit();
    return res;
  }
}

function makeCtx(
  role: "MAKER" | "CHECKER" | "ADMIN",
  actorId: string,
  businessDate: string = BIZ_DATE
): ExecutionContext {
  return {
    tenantId: TENANT_ID,
    epochId: EPOCH_ID,
    officeId: OFFICE_ID,
    actorId,
    role,
    businessDate,
    dayStatus: "OPEN",
    requestId: `req-${Math.random().toString(36).slice(2, 10)}`,
    nowIso: "2026-01-10T10:00:00.000Z",
  };
}

function epochPrefix(): string {
  return `tenants/${TENANT_ID}/epochs/${EPOCH_ID}`;
}

function getGlBalance(
  db: FakeFirestore,
  glCode: string,
  assetCode: string = "USD"
): bigint {
  const key = `${epochPrefix()}/gl_balances/${OFFICE_ID}__${glCode}__${assetCode}`;
  const doc = db.store.get(key) as GlBalanceDoc | undefined;
  return doc ? BigInt(doc.netBalanceMinor) : 0n;
}

function getJournalEntry(
  db: FakeFirestore,
  entryId: string
): JournalEntryDoc | undefined {
  return db.store.get(`${epochPrefix()}/journal_entries/${entryId}`) as
    | JournalEntryDoc
    | undefined;
}

function countJournalEntries(db: FakeFirestore): number {
  const prefix = `${epochPrefix()}/journal_entries/`;
  let count = 0;
  for (const k of db.store.keys()) {
    if (k.startsWith(prefix)) count += 1;
  }
  return count;
}

function getContract(
  db: FakeFirestore,
  contractId: string
): SalamContractDoc | undefined {
  return db.store.get(`${epochPrefix()}/salam_contracts/${contractId}`) as
    | SalamContractDoc
    | undefined;
}

async function seedWorld() {
  const db = new FakeFirestore();
  const fs = db as unknown as Firestore;
  const adminCtx = makeCtx("ADMIN", "admin_sys");

  for (const acc of COA_SEED) {
    db.store.set(`${epochPrefix()}/gl_accounts/${acc.glCode}`, {
      ...acc,
      createdAtIso: adminCtx.nowIso,
      updatedAtIso: adminCtx.nowIso,
    });
  }

  await seedDefaultOffices(adminCtx, fs);
  await seedMakerCheckerConfigs(adminCtx, fs);
  await seedDefaultProductMappings(adminCtx, fs);

  const nowIso = adminCtx.nowIso;
  const parties: PartyDoc[] = [
    {
      partyId: "SUPP-FARM-01",
      partyType: "SUPPLIER",
      legalName: "Al-Barakah Grain Cooperative",
      officeId: OFFICE_ID,
      officeHierarchy: ".1.",
      kycStatus: "ACTIVE",
      solvencyStatus: "SOLVENT",
      singleObligorOverrideLimitMinor: null,
      supplierProfile: {
        verificationStatus: "VERIFIED",
        verifiedByUserId: "checker_sarah",
        verifiedAtUtc: nowIso,
        settlementGlOverride: null,
        tradeLicenseNo: "TL-2026-AGRI",
      },
      createdAtUtc: nowIso,
      updatedAtUtc: nowIso,
      version: 1,
    },
    {
      partyId: "CUST-BUYER-01",
      partyType: "CUSTOMER",
      legalName: "Noor Wholesale Foods LLC",
      officeId: OFFICE_ID,
      officeHierarchy: ".1.",
      kycStatus: "ACTIVE",
      solvencyStatus: "SOLVENT",
      singleObligorOverrideLimitMinor: null,
      supplierProfile: null,
      createdAtUtc: nowIso,
      updatedAtUtc: nowIso,
      version: 1,
    },
    {
      partyId: "CUST-BUYER-02",
      partyType: "CUSTOMER",
      legalName: "Crescent Export Traders",
      officeId: OFFICE_ID,
      officeHierarchy: ".1.",
      kycStatus: "ACTIVE",
      solvencyStatus: "SOLVENT",
      singleObligorOverrideLimitMinor: null,
      supplierProfile: null,
      createdAtUtc: nowIso,
      updatedAtUtc: nowIso,
      version: 1,
    },
  ];
  for (const p of parties) {
    db.store.set(
      `${epochPrefix()}/parties/${p.partyId}`,
      p as unknown as DocData
    );
  }

  // Seed USD Deposit accounts for buyer (DEPOSIT_AUTO spot sale) and seller (DEPOSIT_AUTO refund)
  const deposits: DepositAccountDoc[] = [
    {
      accountId: "DEP-BUYER-01",
      accountNumber: "WD-000101",
      officeId: OFFICE_ID,
      officeHierarchy: ".1.",
      partyId: "CUST-BUYER-01",
      productCode: "WAD-USD-01",
      assetCode: "USD",
      status: "ACTIVE",
      ledgerBalanceMinor: "100000", // $1,000.00
      activeHoldsMinor: "0",
      availableBalanceMinor: "100000",
      openedBusinessDate: BIZ_DATE,
      lastActivityBusinessDate: BIZ_DATE,
      closedBusinessDate: null,
      version: 1,
      createdByUserId: "admin_sys",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      accountId: "DEP-FARM-01",
      accountNumber: "WD-000202",
      officeId: OFFICE_ID,
      officeHierarchy: ".1.",
      partyId: "SUPP-FARM-01",
      productCode: "WAD-USD-01",
      assetCode: "USD",
      status: "ACTIVE",
      ledgerBalanceMinor: "100000", // $1,000.00
      activeHoldsMinor: "0",
      availableBalanceMinor: "100000",
      openedBusinessDate: BIZ_DATE,
      lastActivityBusinessDate: BIZ_DATE,
      closedBusinessDate: null,
      version: 1,
      createdByUserId: "admin_sys",
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  for (const dep of deposits) {
    db.store.set(
      `${epochPrefix()}/deposit_accounts/${dep.accountId}`,
      dep as unknown as DocData
    );
  }

  // Seed a PROCUREMENT lot (1410) to prove SALAM_INVENTORY:SPOT_SALE rejects procurement stock
  const procLot: InventoryLotDoc = {
    lotId: "HO-001__WH-MAIN__SKU-SOLAR-5KW__BATCH-PROC-01",
    officeId: OFFICE_ID,
    warehouseId: "WH-MAIN",
    sku: "SKU-SOLAR-5KW",
    batchId: "BATCH-PROC-01",
    itemName: "Solar Inverter 5kW",
    sourceType: "PROCUREMENT",
    sourceGlRole: "INVENTORY_ASSET",
    ownedQtyMinor: "2000",
    reservedQtyMinor: "0",
    totalCostMinor: "200000",
    weightedAvgUnitCostMinor: "100000",
    status: "AVAILABLE",
    sourceContractId: null,
    createdAtUtc: nowIso,
    updatedAtUtc: nowIso,
    version: 1,
  };
  db.store.set(
    `${epochPrefix()}/inventory_lots/${procLot.lotId}`,
    procLot as unknown as DocData
  );

  // Seed opening GL balances: Cash Vault (1110) $50,000, Correspondent Bank (1140) $50,000
  const seedGl = (
    glCode: string,
    minor: bigint,
    normalSide: "DEBIT" | "CREDIT"
  ) => {
    db.store.set(
      `${epochPrefix()}/gl_balances/${OFFICE_ID}__${glCode}__USD`,
      {
        balanceId: `${OFFICE_ID}__${glCode}__USD`,
        officeId: OFFICE_ID,
        officeHierarchy: ".1.",
        glCode,
        assetCode: "USD",
        debitTotalMinor: normalSide === "DEBIT" ? minor.toString(10) : "0",
        creditTotalMinor: normalSide === "CREDIT" ? minor.toString(10) : "0",
        netBalanceMinor: minor.toString(10),
        updatedAtIso: nowIso,
        version: 1,
      } satisfies GlBalanceDoc
    );
  };
  seedGl("1110", 5000000n, "DEBIT");
  seedGl("1140", 5000000n, "DEBIT");
  seedGl("2110", 200000n, "CREDIT");

  return { db, fs };
}

async function originateAndApproveSalam(
  fs: Firestore,
  payload: Record<string, unknown>,
  idemKey: string,
  bizDate: string = BIZ_DATE
): Promise<{ contractId: string; journalEntryId: string }> {
  const makerCtx = makeCtx("MAKER", "maker_omar", bizDate);
  const checkerCtx = makeCtx("CHECKER", "checker_sarah", bizDate);
  const staged = await dispatchCommand(
    makerCtx,
    "SALAM_CONTRACT:EXECUTE_ADVANCE",
    { ...payload, idempotencyKey: idemKey },
    { idempotencyKey: idemKey },
    { db: fs }
  );
  assert.equal(staged.status, "AWAITING_APPROVAL");
  const approved = await approveCommand(checkerCtx, staged.commandId, {
    db: fs,
  });
  assert.equal(approved.status, "PROCESSED");
  const res = approved.result as { contractId: string; journalEntryId: string };
  return res;
}

describe("Step 09B — Salam Part B: Spot Resale, Extension, Default, Cancellation Refund & Parallel Decoupling", () => {
  it("computes exact BigInt 3-branch Spot Resale P&L (Gain, Break-Even, Loss)", () => {
    const gain = computeSalamSpotSalePnl(40000n, 33333n);
    assert.equal(gain.outcome, "GAIN");
    assert.equal(gain.realizedGainMinor, 6667n);
    assert.equal(gain.realizedLossMinor, 0n);
    assert.equal(gain.gainOrLossMinor, 6667n);

    const even = computeSalamSpotSalePnl(33333n, 33333n);
    assert.equal(even.outcome, "BREAKEVEN");
    assert.equal(even.realizedGainMinor, 0n);
    assert.equal(even.realizedLossMinor, 0n);
    assert.equal(even.gainOrLossMinor, 0n);

    const loss = computeSalamSpotSalePnl(30000n, 33334n);
    assert.equal(loss.outcome, "LOSS");
    assert.equal(loss.realizedGainMinor, 0n);
    assert.equal(loss.realizedLossMinor, 3334n);
    assert.equal(loss.gainOrLossMinor, -3334n);

    assert.throws(
      () => computeSalamSpotSalePnl(0n, 33333n),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SALAM_INVALID_SALE_PROCEEDS"
    );
  });

  it("GV-09-03 & Smoke Test #1: Spot resale 3-branch P&L (R>c, R===c with zero 0n legs, R<c) + procurement lot rejection", async () => {
    const { db, fs } = await seedWorld();
    const makerCtx = makeCtx("MAKER", "maker_omar");

    // 1. Originate $1,000.00 for 3.000 units and deliver in 2 deliveries ($333.33 + $666.67)
    const { contractId } = await originateAndApproveSalam(
      fs,
      {
        sellerPartyId: "SUPP-FARM-01",
        sku: "SKU-RICE-PREM",
        itemName: "Basmati Rice Grade A",
        commodityGradeSpec: "Grade A, 12% moisture, 50kg sacks",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-04-10",
        paymentType: "CASH",
      },
      "idem-gv0903-adv"
    );

    const del1 = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId,
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-1",
      },
      { idempotencyKey: "idem-gv0903-del1" },
      { db: fs }
    );
    assert.equal(del1.status, "PROCESSED");
    const lot1Id = (del1.result as { lotId: string }).lotId;

    const del2 = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId,
        deliveredQtyMinor: "2000",
        qualityInspectionRef: "QC-2",
      },
      { idempotencyKey: "idem-gv0903-del2" },
      { db: fs }
    );
    assert.equal(del2.status, "PROCESSED");
    const lot2Id = (del2.result as { lotId: string }).lotId;
    assert.equal(getGlBalance(db, "1420"), 100000n);

    // Guard check: rejecting spot sale of a PROCUREMENT lot (1410)
    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "SALAM_INVENTORY:SPOT_SALE",
          {
            lotId: "HO-001__WH-MAIN__SKU-SOLAR-5KW__BATCH-PROC-01",
            buyerPartyId: "CUST-BUYER-01",
            soldQtyMinor: "1000",
            saleProceedsMinor: "120000",
            paymentType: "CASH",
          },
          { idempotencyKey: "idem-reject-proc-lot" },
          { db: fs }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SALAM_LOT_SOURCE_MISMATCH" &&
        err.httpStatus === 422
    );

    // Branch 1: R > c -> Sell 1.000 unit from Lot 1 (cost $333.33) for $400.00 (CASH) => Gain $66.67 in 4120
    const sale1 = await dispatchCommand(
      makerCtx,
      "SALAM_INVENTORY:SPOT_SALE",
      {
        lotId: lot1Id,
        buyerPartyId: "CUST-BUYER-01",
        soldQtyMinor: "1000",
        saleProceedsMinor: "40000",
        paymentType: "CASH",
      },
      { idempotencyKey: "idem-spot-gain" },
      { db: fs }
    );
    assert.equal(sale1.status, "PROCESSED");
    const s1 = sale1.result as {
      outcome: string;
      carryingCostMinor: string;
      realizedGainMinor: string;
      legsCount: number;
      journalEntryId: string;
    };
    assert.equal(s1.outcome, "GAIN");
    assert.equal(s1.carryingCostMinor, "33333");
    assert.equal(s1.realizedGainMinor, "6667");
    assert.equal(s1.legsCount, 3);
    assert.equal(getGlBalance(db, "4120"), 6667n);
    assert.equal(getGlBalance(db, "5230"), 0n);
    assert.equal(getGlBalance(db, "1420"), 66667n);

    // Branch 2: R === c -> Sell 1.000 unit from Lot 2 (cost $333.33) for $333.33 (WIRE) => strictly 2 legs, ZERO 0n leg
    const sale2 = await dispatchCommand(
      makerCtx,
      "SALAM_INVENTORY:SPOT_SALE",
      {
        lotId: lot2Id,
        buyerPartyId: "CUST-BUYER-01",
        soldQtyMinor: "1000",
        saleProceedsMinor: "33333",
        paymentType: "WIRE",
      },
      { idempotencyKey: "idem-spot-even" },
      { db: fs }
    );
    assert.equal(sale2.status, "PROCESSED");
    const s2 = sale2.result as {
      outcome: string;
      carryingCostMinor: string;
      legsCount: number;
      journalEntryId: string;
    };
    assert.equal(s2.outcome, "BREAKEVEN");
    assert.equal(s2.carryingCostMinor, "33333");
    assert.equal(s2.legsCount, 2);
    const je2 = getJournalEntry(db, s2.journalEntryId);
    assert.ok(je2);
    assert.equal(je2.legs.length, 2);
    assert.ok(je2.legs.every((l) => BigInt(l.amountMinor) > 0n));
    assert.equal(getGlBalance(db, "4120"), 6667n);
    assert.equal(getGlBalance(db, "5230"), 0n);
    assert.equal(getGlBalance(db, "1420"), 33334n);

    // Branch 3: R < c -> Sell final 1.000 unit from Lot 2 (cost $333.34) for $300.00 (DEPOSIT_AUTO) => Loss $33.34 in 5230 & 1420 = $0.00
    const sale3 = await dispatchCommand(
      makerCtx,
      "SALAM_INVENTORY:SPOT_SALE",
      {
        lotId: lot2Id,
        buyerPartyId: "CUST-BUYER-01",
        soldQtyMinor: "1000",
        saleProceedsMinor: "30000",
        paymentType: "DEPOSIT_AUTO",
        buyerDepositAccountId: "DEP-BUYER-01",
      },
      { idempotencyKey: "idem-spot-loss" },
      { db: fs }
    );
    assert.equal(sale3.status, "PROCESSED");
    const s3 = sale3.result as {
      outcome: string;
      carryingCostMinor: string;
      realizedLossMinor: string;
      legsCount: number;
    };
    assert.equal(s3.outcome, "LOSS");
    assert.equal(s3.carryingCostMinor, "33334");
    assert.equal(s3.realizedLossMinor, "3334");
    assert.equal(s3.legsCount, 3);
    assert.equal(getGlBalance(db, "5230"), 3334n);
    assert.equal(getGlBalance(db, "1420"), 0n);
    assert.equal(getGlBalance(db, "1910"), 0n);

    // Verify buyer's deposit account was atomically debited by $300.00 ($1,000.00 -> $700.00)
    const buyerDep = db.store.get(
      `${epochPrefix()}/deposit_accounts/DEP-BUYER-01`
    ) as DepositAccountDoc;
    assert.equal(buyerDep.ledgerBalanceMinor, "70000");
    assert.equal(buyerDep.availableBalanceMinor, "70000");

    // Verify zero-composite-index readers
    const sales = await listSalamSpotSales(makerCtx, OFFICE_ID, fs);
    assert.equal(sales.length, 3);
    const partBGl = await getSalamPartBGlBalances(makerCtx, OFFICE_ID, fs);
    assert.equal(partBGl.tradingGainGlCode, "4120");
    assert.equal(partBGl.tradingGainMinor, "6667");
    assert.equal(partBGl.operatingLossGlCode, "5230");
    assert.equal(partBGl.operatingLossMinor, "3334");
  });

  it("GV-09-04 & Smoke Test #2: Extension (zero fee/GL) -> Maturity Gate -> Default (zero GL) -> Cancel Refund (exact remaining capital + SPEC unwind) + State Transition Matrix", async () => {
    const { db, fs } = await seedWorld();
    const makerCtx = makeCtx("MAKER", "maker_omar", "2026-01-10");
    const checkerCtx = makeCtx("CHECKER", "checker_sarah", "2026-01-10");

    // Originate $500.00 for 2.000 units via WIRE (1140)
    const { contractId } = await originateAndApproveSalam(
      fs,
      {
        sellerPartyId: "SUPP-FARM-01",
        sku: "SKU-WHEAT-01",
        itemName: "Organic Durum Wheat",
        commodityGradeSpec: "Protein >= 13%, bulk silos",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "50000",
        contractedQtyMinor: "2000",
        maturityDate: "2026-01-15",
        paymentType: "WIRE",
      },
      "idem-gv0904-adv",
      "2026-01-10"
    );
    assert.equal(getGlBalance(db, "1140"), 4950000n);
    assert.equal(getGlBalance(db, "1220"), 50000n);
    assert.equal(getGlBalance(db, "1225", "SPEC_UNIT"), 2000n);
    assert.equal(getGlBalance(db, "9210", "SPEC_UNIT"), 2000n);

    // Reject cancelling ACTIVE (non-defaulted) contract -> INVALID_STATE_TRANSITION
    const badCancelStaged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId,
        refundPaymentType: "WIRE",
        reason: "Premature cancellation attempt",
      },
      { idempotencyKey: "idem-bad-cancel-active" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(checkerCtx, badCancelStaged.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError && err.code === "INVALID_STATE_TRANSITION"
    );

    // Reject extension with forbidden fee
    const badFeeStaged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXTEND_MATURITY",
      {
        contractId,
        newMaturityDate: "2026-01-20",
        reason: "Try adding fee",
        extensionFeeMinor: "1000",
      },
      { idempotencyKey: "idem-bad-ext-fee" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(checkerCtx, badFeeStaged.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SALAM_EXTENSION_FEE_FORBIDDEN"
    );

    // Valid 4-eyes Maturity Extension: 2026-01-15 -> 2026-01-20 (ZERO GL postings)
    const jeCountBeforeExt = countJournalEntries(db);
    const extStaged = await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:EXTEND_MATURITY",
      {
        contractId,
        newMaturityDate: "2026-01-20",
        reason: "Harvest rain delay — zero-riba extension",
      },
      { idempotencyKey: "idem-ext-ok" },
      { db: fs }
    );
    assert.equal(extStaged.status, "AWAITING_APPROVAL");
    const extApproved = await approveCommand(checkerCtx, extStaged.commandId, {
      db: fs,
    });
    assert.equal(extApproved.status, "PROCESSED");
    assert.equal(countJournalEntries(db), jeCountBeforeExt);
    const afterExt = getContract(db, contractId)!;
    assert.equal(afterExt.status, "EXTENDED");
    assert.equal(afterExt.maturityDate, "2026-01-20");
    assert.equal(afterExt.extensionCount, 1);

    // Reject premature default while businessDate (2026-01-20) <= maturityDate (2026-01-20)
    const onMaturityMaker = makeCtx("MAKER", "maker_omar", "2026-01-20");
    const onMaturityChecker = makeCtx("CHECKER", "checker_sarah", "2026-01-20");
    const premDefStaged = await dispatchCommand(
      onMaturityMaker,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      {
        contractId,
        reason: "Premature default on maturity day",
      },
      { idempotencyKey: "idem-def-premature" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(onMaturityChecker, premDefStaged.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError && err.code === "SALAM_NOT_YET_MATURED"
    );

    // Advance businessDate to 2026-01-21 (> 2026-01-20) and declare default (4-eyes, ZERO GL)
    const postMatMaker = makeCtx("MAKER", "maker_omar", "2026-01-21");
    const postMatChecker = makeCtx("CHECKER", "checker_sarah", "2026-01-21");
    const defStaged = await dispatchCommand(
      postMatMaker,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      {
        contractId,
        reason: "Non-delivery past extended maturity date 2026-01-20",
      },
      { idempotencyKey: "idem-def-ok" },
      { db: fs }
    );
    const defApproved = await approveCommand(postMatChecker, defStaged.commandId, {
      db: fs,
    });
    assert.equal(defApproved.status, "PROCESSED");
    assert.equal(countJournalEntries(db), jeCountBeforeExt);
    assert.equal(getContract(db, contractId)!.status, "DEFAULTED");

    // Reject cancellation with penalty surcharge
    const penCancelStaged = await dispatchCommand(
      postMatMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId,
        refundPaymentType: "WIRE",
        reason: "Attempt penalty on refund",
        penaltySurchargeMinor: "5000",
      },
      { idempotencyKey: "idem-cancel-penalty" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(postMatChecker, penCancelStaged.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SALAM_CANCELLATION_PENALTY_FORBIDDEN"
    );

    // Execute 4-eyes CANCEL_REFUND via WIRE (1140)
    const cancelStaged = await dispatchCommand(
      postMatMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId,
        refundPaymentType: "WIRE",
        reason: "Exact Ras al-Mal refund settled via wire",
      },
      { idempotencyKey: "idem-cancel-ok" },
      { db: fs }
    );
    assert.equal(cancelStaged.status, "AWAITING_APPROVAL");
    const cancelApproved = await approveCommand(
      postMatChecker,
      cancelStaged.commandId,
      { db: fs }
    );
    assert.equal(cancelApproved.status, "PROCESSED");

    // Verify exact GL unwind: 1220 = 0, 1225 = 0, 9210 = 0, 1910 = 0, 1140 restored to $50,000.00
    assert.equal(getGlBalance(db, "1220"), 0n);
    assert.equal(getGlBalance(db, "1225", "SPEC_UNIT"), 0n);
    assert.equal(getGlBalance(db, "9210", "SPEC_UNIT"), 0n);
    assert.equal(getGlBalance(db, "1910"), 0n);
    assert.equal(getGlBalance(db, "1910", "SPEC_UNIT"), 0n);
    assert.equal(getGlBalance(db, "1140"), 5000000n);

    const finalContract = getContract(db, contractId)!;
    assert.equal(finalContract.status, "CANCELLED_REFUNDED");
    assert.equal(finalContract.refundedAdvanceMinor, "50000");
    assert.equal(finalContract.cancelledQtyMinor, "2000");
    assert.equal(finalContract.outstandingAdvanceMinor, "0");

    // Verify cannot cancel an already FULFILLED contract (INVALID_STATE_TRANSITION)
    const { contractId: fulfilledId } = await originateAndApproveSalam(
      fs,
      {
        sellerPartyId: "SUPP-FARM-01",
        sku: "SKU-DATES-01",
        itemName: "Medjool Dates",
        commodityGradeSpec: "Export Grade 1",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "20000",
        contractedQtyMinor: "1000",
        maturityDate: "2026-01-25",
        paymentType: "CASH",
      },
      "idem-fulfilled-adv",
      "2026-01-21"
    );
    await dispatchCommand(
      postMatMaker,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: fulfilledId,
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-DATES-1",
      },
      { idempotencyKey: "idem-fulfilled-del" },
      { db: fs }
    );
    assert.equal(getContract(db, fulfilledId)!.status, "FULFILLED");

    const cancelFulfilledStaged = await dispatchCommand(
      postMatMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId: fulfilledId,
        refundPaymentType: "CASH",
        reason: "Cannot cancel fulfilled contract",
      },
      { idempotencyKey: "idem-cancel-fulfilled" },
      { db: fs }
    );
    await assert.rejects(
      () =>
        approveCommand(postMatChecker, cancelFulfilledStaged.commandId, {
          db: fs,
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "INVALID_STATE_TRANSITION" &&
        err.httpStatus === 409
    );
  });

  it("GV-09-04 Partial Delivery + Default + DEPOSIT_AUTO Refund unwinds only exact remaining advance & qty", async () => {
    const { db, fs } = await seedWorld();
    const makerCtx = makeCtx("MAKER", "maker_omar", "2026-01-10");

    const { contractId } = await originateAndApproveSalam(
      fs,
      {
        sellerPartyId: "SUPP-FARM-01",
        sku: "SKU-BARLEY-01",
        itemName: "Feed Barley",
        commodityGradeSpec: "Grade B, bulk",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "100000",
        contractedQtyMinor: "4000",
        maturityDate: "2026-01-15",
        paymentType: "CASH",
      },
      "idem-partial-cancel-adv",
      "2026-01-10"
    );

    // Partial delivery of 1.000 unit ($250.00 capitalized into 1420; $750.00 + 3.000 units remain)
    await dispatchCommand(
      makerCtx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId,
        deliveredQtyMinor: "1000",
        qualityInspectionRef: "QC-BARLEY-1",
      },
      { idempotencyKey: "idem-partial-cancel-del" },
      { db: fs }
    );
    assert.equal(getGlBalance(db, "1420"), 25000n);
    assert.equal(getGlBalance(db, "1220"), 75000n);
    assert.equal(getGlBalance(db, "1225", "SPEC_UNIT"), 3000n);

    // Default after maturity and refund remaining $750.00 via seller DEPOSIT_AUTO
    const lateMaker = makeCtx("MAKER", "maker_omar", "2026-01-16");
    const lateChecker = makeCtx("CHECKER", "checker_sarah", "2026-01-16");

    const defStaged = await dispatchCommand(
      lateMaker,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      { contractId, reason: "Remaining 3.000 units undelivered" },
      { idempotencyKey: "idem-partial-def" },
      { db: fs }
    );
    await approveCommand(lateChecker, defStaged.commandId, { db: fs });

    const cancelStaged = await dispatchCommand(
      lateMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId,
        refundPaymentType: "DEPOSIT_AUTO",
        sellerDepositAccountId: "DEP-FARM-01",
        reason: "Refund remaining $750.00 capital from seller deposit",
      },
      { idempotencyKey: "idem-partial-refund" },
      { db: fs }
    );
    await approveCommand(lateChecker, cancelStaged.commandId, { db: fs });

    const ctrl = await getSalamControlBalances(lateMaker, OFFICE_ID, fs);
    assert.equal(ctrl.salamAdvanceMinor, "0");
    assert.equal(ctrl.specControlMinor, "0");
    assert.equal(ctrl.specMemoMinor, "0");
    assert.equal(ctrl.salamInventoryMinor, "25000"); // Delivered lot untouched!
    assert.equal(ctrl.multiAssetBridgeUsdMinor, "0");

    // Seller's deposit debited by exact $750.00 ($1,000.00 -> $250.00)
    const sellerDep = db.store.get(
      `${epochPrefix()}/deposit_accounts/DEP-FARM-01`
    ) as DepositAccountDoc;
    assert.equal(sellerDep.ledgerBalanceMinor, "25000");
  });

  it("GV-09-05 Parallel Salam Independence Invariant: original default does NOT mutate Parallel Salam and blocks liability offset", async () => {
    const { db, fs } = await seedWorld();

    // 1. Original Salam (Bank as Buyer from SUPP-FARM-01)
    const { contractId: origId } = await originateAndApproveSalam(
      fs,
      {
        sellerPartyId: "SUPP-FARM-01",
        sku: "SKU-CORN-01",
        itemName: "Yellow Maize",
        commodityGradeSpec: "Grade A, moisture < 14%",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "60000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-01-15",
        paymentType: "CASH",
      },
      "idem-gv0905-orig",
      "2026-01-10"
    );

    // 2. Parallel Salam (Bank as Seller to distinct CUST-BUYER-02)
    const { contractId: parallelId } = await originateAndApproveSalam(
      fs,
      {
        salamRole: "BANK_AS_SELLER_PARALLEL",
        sellerPartyId: "SUPP-FARM-01",
        buyerPartyId: "CUST-BUYER-02",
        parallelSourceContractId: origId,
        sku: "SKU-CORN-01",
        itemName: "Yellow Maize",
        commodityGradeSpec: "Grade A, moisture < 14%",
        warehouseId: "WH-MAIN",
        totalAdvanceMinor: "65000",
        contractedQtyMinor: "3000",
        maturityDate: "2026-01-25",
        paymentType: "CASH",
      },
      "idem-gv0905-parallel",
      "2026-01-10"
    );

    // 3. Original Salam defaults on 2026-01-16
    const lateMaker = makeCtx("MAKER", "maker_omar", "2026-01-16");
    const lateChecker = makeCtx("CHECKER", "checker_sarah", "2026-01-16");
    const origDefStaged = await dispatchCommand(
      lateMaker,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      { contractId: origId, reason: "Original farmer failed delivery" },
      { idempotencyKey: "idem-gv0905-orig-def" },
      { db: fs }
    );
    await approveCommand(lateChecker, origDefStaged.commandId, { db: fs });

    assert.equal(getContract(db, origId)!.status, "DEFAULTED");
    // Parallel Salam MUST remain strictly ACTIVE and unmutated!
    const parallelAfterOrigDef = getContract(db, parallelId)!;
    assert.equal(parallelAfterOrigDef.status, "ACTIVE");
    assert.equal(parallelAfterOrigDef.defaultMarkedDate, null);

    // 4. Attempting to offset or cancel Parallel Salam due to original Salam default MUST fail with PARALLEL_SALAM_DECOUPLING_VIOLATION
    const offsetStaged = await dispatchCommand(
      lateMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId: parallelId,
        refundPaymentType: "CASH",
        reason: "Offset Parallel Salam liability against original Salam default",
        offsetAgainstOriginalContractId: origId,
      },
      { idempotencyKey: "idem-gv0905-offset" },
      { db: fs }
    );
    await assert.rejects(
      () => approveCommand(lateChecker, offsetStaged.commandId, { db: fs }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARALLEL_SALAM_DECOUPLING_VIOLATION" &&
        err.httpStatus === 422
    );

    // Even after Parallel maturity passes, cancelling Parallel Salam when upstream original Salam defaulted is strictly blocked
    const afterParallelMatMaker = makeCtx("MAKER", "maker_omar", "2026-01-26");
    const afterParallelMatChecker = makeCtx(
      "CHECKER",
      "checker_sarah",
      "2026-01-26"
    );
    const parDefStaged = await dispatchCommand(
      afterParallelMatMaker,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      { contractId: parallelId, reason: "Parallel maturity passed" },
      { idempotencyKey: "idem-gv0905-par-def" },
      { db: fs }
    );
    await approveCommand(afterParallelMatChecker, parDefStaged.commandId, {
      db: fs,
    });

    const parCancelStaged = await dispatchCommand(
      afterParallelMatMaker,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId: parallelId,
        refundPaymentType: "CASH",
        reason: "Cancel parallel contract after upstream default",
      },
      { idempotencyKey: "idem-gv0905-par-cancel" },
      { db: fs }
    );
    await assert.rejects(
      () =>
        approveCommand(afterParallelMatChecker, parCancelStaged.commandId, {
          db: fs,
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARALLEL_SALAM_DECOUPLING_VIOLATION" &&
        err.httpStatus === 422
    );
  });
});
