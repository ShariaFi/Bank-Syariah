import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { seedDefaultProductMappings } from "@/modules/accounting/product-gl.service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import { seedMakerCheckerConfigs } from "@/modules/governance/maker-checker-config";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import type { GlBalanceDoc } from "@/modules/ledger/types";
import { seedDefaultOffices } from "@/modules/parties/office-service";
import { createSupplierTx, verifySupplierTx } from "@/modules/parties/party-service";
import {
  buildInventoryLotId,
  prepareConsumeOwnedInventoryTx,
  prepareReceiveSalamInventoryTx,
} from "../inventory-service";
import {
  approvePurchaseOrderTx,
  cancelPurchaseOrderTx,
  createPurchaseOrderTx,
  receiveGoodsTx,
  reverseGrnTx,
  reverseSettlementTx,
  settleSupplierTx,
} from "../procurement-service";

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

      let matches = true;
      for (const clause of this.clauses) {
        const actual = v[clause.field];
        if (clause.op === "==" && actual !== clause.value) {
          matches = false;
          break;
        }
        if (
          clause.op === ">=" &&
          !(typeof actual === "string" && typeof clause.value === "string" && actual >= clause.value)
        ) {
          matches = false;
          break;
        }
        if (
          clause.op === "<=" &&
          !(typeof actual === "string" && typeof clause.value === "string" && actual <= clause.value)
        ) {
          matches = false;
          break;
        }
      }
      if (matches) {
        docs.push(new FakeDocSnap(new FakeDocRef(this.db, k, remainder), remainder, v));
      }
    }
    const limited =
      this.limitCount !== undefined ? docs.slice(0, this.limitCount) : docs;
    return { docs: limited, empty: limited.length === 0 };
  }
}

class FakeCollectionRef extends FakeQuery {
  constructor(
    private readonly dbRef: FakeFirestore,
    path: string
  ) {
    super(dbRef, path, []);
  }

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.dbRef, `${this.path}/${id}`, id);
  }
}

class FakeWriteBatch {
  private readonly ops: Array<{
    path: string;
    data: Record<string, unknown>;
    merge?: boolean;
  }> = [];

  constructor(private readonly db: FakeFirestore) {}

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.ops.push({
      path: ref.path,
      data: structuredClone(data),
      merge: opts?.merge,
    });
    return this;
  }

  async commit(): Promise<void> {
    for (const op of this.ops) {
      this.db.setDoc(op.path, op.data, op.merge);
    }
  }
}

class FakeTransaction {
  private hasWritten = false;
  private readonly pendingWrites: Array<{
    path: string;
    data: Record<string, unknown>;
    merge?: boolean;
  }> = [];

  constructor(private readonly db: FakeFirestore) {}

  private assertReadBeforeWrite() {
    if (this.hasWritten) {
      throw new Error(
        "Firestore transactions require all reads to be executed before all writes."
      );
    }
  }

  async get(refOrQuery: FakeDocRef | FakeQuery): Promise<any> {
    this.assertReadBeforeWrite();
    if (refOrQuery instanceof FakeDocRef) {
      return this.db.getDoc(refOrQuery.path);
    }
    return refOrQuery.get();
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    this.assertReadBeforeWrite();
    return refs.map((r) => this.db.getDoc(r.path));
  }

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.hasWritten = true;
    this.pendingWrites.push({
      path: ref.path,
      data: structuredClone(data),
      merge: opts?.merge,
    });
    return this;
  }

  commitAll(): void {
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
    const id = path.split("/").pop() ?? path;
    return new FakeDocRef(this, path, id);
  }

  batch(): FakeWriteBatch {
    return new FakeWriteBatch(this);
  }

  getDoc(path: string): FakeDocSnap {
    const id = path.split("/").pop() ?? path;
    const val = this.store.get(path);
    return new FakeDocSnap(new FakeDocRef(this, path, id), id, val);
  }

  setDoc(
    path: string,
    data: Record<string, unknown>,
    merge?: boolean
  ): void {
    if (merge) {
      const existing = this.store.get(path) ?? {};
      this.store.set(path, { ...existing, ...structuredClone(data) });
    } else {
      this.store.set(path, structuredClone(data));
    }
  }

  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    const tx = new FakeTransaction(this);
    const result = await fn(tx);
    tx.commitAll();
    return result;
  }
}

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: "t_test",
    epochId: "ep_001",
    epochSeq: 1,
    businessDate: "2026-01-16",
    cobDate: "2026-01-15",
    dateEpoch: 2,
    dayStatus: "OPEN",
    allowNeutralComparisonMode: false,
    actorId: "maker_omar",
    role: "MAKER",
    officeId: "HO-001",
    requestId: "req_test_06",
    nowIso: "2026-01-16T10:00:00.000Z",
    ...overrides,
  };
}

function epochPath(ctx: ExecutionContext, col: string, docId: string): string {
  return `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/${col}/${docId}`;
}

function getGlBalance(
  fakeDb: FakeFirestore,
  ctx: ExecutionContext,
  glCode: string
): bigint {
  const snap = fakeDb.getDoc(
    epochPath(ctx, "gl_balances", `${ctx.officeId}__${glCode}__USD`)
  );
  if (!snap.exists) return 0n;
  const doc = snap.data() as unknown as GlBalanceDoc;
  return BigInt(doc.netBalanceMinor);
}

async function bootstrapEnvironment(): Promise<{
  fakeDb: FakeFirestore;
  db: Firestore;
  makerCtx: ExecutionContext;
  checkerCtx: ExecutionContext;
}> {
  const fakeDb = new FakeFirestore();
  const db = fakeDb as unknown as Firestore;
  const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
  const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

  // Seed 70-account COA
  const nowIso = makerCtx.nowIso;
  for (const acc of COA_SEED) {
    fakeDb.setDoc(epochPath(makerCtx, "gl_accounts", acc.glCode), {
      ...acc,
      disabled: false,
      version: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    });
  }

  // Seed Maker-Checker configs, Product GL Mappings (including PROC-STD), and Offices
  await seedMakerCheckerConfigs(makerCtx, db);
  await seedDefaultProductMappings(makerCtx, db);
  await seedDefaultOffices(makerCtx, db);

  // Create & Verify SUP-001 (4-eyes: maker creates, checker verifies)
  await fakeDb.runTransaction(async (tx) => {
    const p = await createSupplierTx(
      tx as any,
      makerCtx,
      {
        partyId: "SUP-001",
        officeId: "HO-001",
        legalName: "Crescent Wholesale",
        taxOrIdRef: "TAX-SUP-001",
        tradeLicenseRef: "TL-8841",
        settlementBankRef: "IBAN-9901",
        allowedCommodityCategories: ["ELECTRONICS", "SOLAR"],
      },
      db
    );
    p.commit(tx as any);
  });

  await fakeDb.runTransaction(async (tx) => {
    const p = await verifySupplierTx(
      tx as any,
      checkerCtx,
      {
        partyId: "SUP-001",
        targetVerificationStatus: "VERIFIED",
        verificationNotes: "Verified for procurement",
      },
      db
    );
    p.commit(tx as any);
  });

  return { fakeDb, db, makerCtx, checkerCtx };
}

describe("Step 06 — Procurement & Verified Bank-Owned Inventory", () => {
  it("GV-06-01 & GV-06-02: Partial GRNs, damaged rejection, final-receipt remainder absorption & Wire settlement", async () => {
    const { fakeDb, db, makerCtx, checkerCtx } = await bootstrapEnvironment();

    // Create PO-001: 3.000 units (3000n) at $100.00 total (10000n)
    await fakeDb.runTransaction(async (tx) => {
      const p = await createPurchaseOrderTx(
        tx as any,
        makerCtx,
        {
          poId: "PO-001",
          supplierPartyId: "SUP-001",
          sku: "SOLAR-INV-5KW",
          batchId: "B01",
          itemName: "Solar Inverter 5kW",
          warehouseId: "WH-01",
          orderedQtyMinor: "3000",
          orderedTotalCostMinor: "10000",
          submitForApproval: true,
        },
        db
      );
      p.commit(tx as any);
    });

    await fakeDb.runTransaction(async (tx) => {
      const p = await approvePurchaseOrderTx(
        tx as any,
        checkerCtx,
        { poId: "PO-001", decision: "APPROVE" },
        db
      );
      p.commit(tx as any);
    });

    // GV-06-01 Step 1: GRN-1 accepted 1000n + rejected 500n -> receiptCost = 3333n
    const grn1 = await fakeDb.runTransaction(async (tx) => {
      const p = await receiveGoodsTx(
        tx as any,
        makerCtx,
        {
          grnId: "GRN-1",
          poId: "PO-001",
          acceptedQtyMinor: "1000",
          rejectedQtyMinor: "500",
          rejectionReason: "Cracked housing on 0.500 unit",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(grn1.grn.receiptCostMinor, "3333");
    assert.equal(grn1.po.status, "PARTIALLY_RECEIVED");
    assert.equal(grn1.po.receivedQtyMinor, "1000");
    assert.equal(grn1.po.rejectedQtyMinor, "500");
    assert.equal(grn1.po.receivedTotalCostMinor, "3333");
    assert.equal(getGlBalance(fakeDb, makerCtx, "1430"), 0n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1410"), 3333n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "2210"), 3333n);

    // Pure inspection rejection (accepted=0, rejected=250) -> zero ledger impact
    const grnRejectOnly = await fakeDb.runTransaction(async (tx) => {
      const p = await receiveGoodsTx(
        tx as any,
        makerCtx,
        {
          grnId: "GRN-REJ",
          poId: "PO-001",
          acceptedQtyMinor: "0",
          rejectedQtyMinor: "250",
          rejectionReason: "Water damage during transit",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(grnRejectOnly.journalId, null);
    assert.equal(grnRejectOnly.grn.receiptCostMinor, "0");
    assert.equal(getGlBalance(fakeDb, makerCtx, "1410"), 3333n);

    // GV-06-01 Step 2: GRN-2 accepted 1000n -> receiptCost = 3333n
    const grn2 = await fakeDb.runTransaction(async (tx) => {
      const p = await receiveGoodsTx(
        tx as any,
        makerCtx,
        {
          grnId: "GRN-2",
          poId: "PO-001",
          acceptedQtyMinor: "1000",
          rejectedQtyMinor: "0",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(grn2.grn.receiptCostMinor, "3333");
    assert.equal(grn2.po.receivedTotalCostMinor, "6666");

    // GV-06-01 Step 3: GRN-3 final accepted 1000n -> remainder absorption 10000 - 6666 = 3334n
    const grn3 = await fakeDb.runTransaction(async (tx) => {
      const p = await receiveGoodsTx(
        tx as any,
        makerCtx,
        {
          grnId: "GRN-3",
          poId: "PO-001",
          acceptedQtyMinor: "1000",
          rejectedQtyMinor: "0",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(grn3.grn.receiptCostMinor, "3334");
    assert.equal(grn3.po.status, "RECEIVED");
    assert.equal(grn3.po.receivedTotalCostMinor, "10000");
    assert.equal(grn3.lot?.ownedQtyMinor, "3000");
    assert.equal(grn3.lot?.totalCostMinor, "10000");
    assert.equal(getGlBalance(fakeDb, makerCtx, "1410"), 10000n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "2210"), 10000n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1430"), 0n);

    // GV-06-02 Step 1: Partial WIRE settlement 4000n (DR 2210 / CR 1140)
    const set1 = await fakeDb.runTransaction(async (tx) => {
      const p = await settleSupplierTx(
        tx as any,
        makerCtx,
        {
          settlementId: "SET-1",
          poId: "PO-001",
          amountMinor: "4000",
          paymentType: "WIRE",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(set1.po.settledAmountMinor, "4000");
    assert.equal(set1.po.status, "RECEIVED");
    assert.equal(getGlBalance(fakeDb, makerCtx, "2210"), 6000n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1140"), -4000n);

    // GV-06-02 Step 2: Over-settlement 7000n > 6000n -> 422 SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await settleSupplierTx(
            tx as any,
            makerCtx,
            {
              settlementId: "SET-BAD",
              poId: "PO-001",
              amountMinor: "7000",
              paymentType: "WIRE",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE" &&
        err.httpStatus === 422
    );

    // GV-06-02 Step 3: Final WIRE settlement 6000n -> SETTLED, 2210 = 0n, 1140 = -10000n
    const set2 = await fakeDb.runTransaction(async (tx) => {
      const p = await settleSupplierTx(
        tx as any,
        makerCtx,
        {
          settlementId: "SET-2",
          poId: "PO-001",
          amountMinor: "6000",
          paymentType: "WIRE",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(set2.po.settledAmountMinor, "10000");
    assert.equal(set2.po.status, "SETTLED");
    assert.equal(getGlBalance(fakeDb, makerCtx, "2210"), 0n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1140"), -10000n);

    // GV-06-05 Step 1: GRN-3 undo blocked while settledAmount > remainingReceivedCost
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await reverseGrnTx(
            tx as any,
            makerCtx,
            "GRN-3",
            "Undo attempt while settled",
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GRN_REVERSAL_EXCEEDS_UNSETTLED_PAYABLE" &&
        err.httpStatus === 422
    );

    // GV-06-05 Step 2: Reverse SET-2 -> PO reverts SETTLED -> RECEIVED, settledAmount = 4000
    const revSet = await fakeDb.runTransaction(async (tx) => {
      const p = await reverseSettlementTx(
        tx as any,
        makerCtx,
        "SET-2",
        "Wire recall",
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(revSet.po.status, "RECEIVED");
    assert.equal(revSet.po.settledAmountMinor, "4000");

    // GV-06-05 Step 3: Reverse GRN-3 -> 4-leg mirror reversal, lot = 2000/6666, 1410 = 6666, 2210 = 2666, 1140 = -4000, 1430 = 0
    const revGrn = await fakeDb.runTransaction(async (tx) => {
      const p = await reverseGrnTx(
        tx as any,
        makerCtx,
        "GRN-3",
        "Return batch to supplier",
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(revGrn.po.status, "PARTIALLY_RECEIVED");
    assert.equal(revGrn.po.receivedQtyMinor, "2000");
    assert.equal(revGrn.po.receivedTotalCostMinor, "6666");
    assert.equal(revGrn.lot?.ownedQtyMinor, "2000");
    assert.equal(revGrn.lot?.totalCostMinor, "6666");
    assert.equal(getGlBalance(fakeDb, makerCtx, "1410"), 6666n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "2210"), 2666n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1140"), -4000n);
    assert.equal(getGlBalance(fakeDb, makerCtx, "1430"), 0n);
  });

  it("GV-06-03: Zero-ghost-cent prepareConsumeOwnedInventoryTx across 3 Murabaha sales", async () => {
    const { fakeDb, db, makerCtx } = await bootstrapEnvironment();
    const lotId = buildInventoryLotId("HO-001", "WH-01", "SOLAR-INV-5KW", "B01");

    fakeDb.setDoc(epochPath(makerCtx, "inventory_lots", lotId), {
      lotId,
      officeId: "HO-001",
      warehouseId: "WH-01",
      sku: "SOLAR-INV-5KW",
      batchId: "B01",
      itemName: "Solar Inverter 5kW",
      sourceType: "PROCUREMENT",
      sourceGlRole: "INVENTORY_ASSET",
      ownedQtyMinor: "3000",
      reservedQtyMinor: "0",
      totalCostMinor: "10000",
      weightedAvgUnitCostMinor: "3333",
      status: "AVAILABLE",
      createdAtUtc: makerCtx.nowIso,
      updatedAtUtc: makerCtx.nowIso,
      version: 1,
    });

    // Consumption 1: 1000n -> 3333n
    const c1 = await fakeDb.runTransaction(async (tx) => {
      const p = await prepareConsumeOwnedInventoryTx(
        tx as any,
        makerCtx,
        { lotId, qtyMinor: 1000n },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(c1.costMinor, 3333n);
    assert.equal(c1.sourceGlRole, "INVENTORY_ASSET");
    assert.equal(c1.lot.ownedQtyMinor, "2000");
    assert.equal(c1.lot.totalCostMinor, "6667");
    assert.equal(c1.lot.status, "AVAILABLE");

    // Consumption 2: 1000n -> 3333n
    const c2 = await fakeDb.runTransaction(async (tx) => {
      const p = await prepareConsumeOwnedInventoryTx(
        tx as any,
        makerCtx,
        { lotId, qtyMinor: 1000n },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(c2.costMinor, 3333n);
    assert.equal(c2.lot.ownedQtyMinor, "1000");
    assert.equal(c2.lot.totalCostMinor, "3334");
    assert.equal(c2.lot.weightedAvgUnitCostMinor, "3334");

    // Consumption 3 (final unit): 1000n -> exact remaining 3334n, DEPLETED
    const c3 = await fakeDb.runTransaction(async (tx) => {
      const p = await prepareConsumeOwnedInventoryTx(
        tx as any,
        makerCtx,
        { lotId, qtyMinor: 1000n },
        db
      );
      p.commit(tx as any);
      return p;
    });
    assert.equal(c3.costMinor, 3334n);
    assert.equal(c3.lot.ownedQtyMinor, "0");
    assert.equal(c3.lot.totalCostMinor, "0");
    assert.equal(c3.lot.status, "DEPLETED");
    assert.equal(c1.costMinor + c2.costMinor + c3.costMinor, 10000n);
  });

  it("GV-06-04: prepareReceiveSalamInventoryTx capitalizes into SALAM_INVENTORY (1420) & rejects cross-source merge", async () => {
    const { fakeDb, db, makerCtx } = await bootstrapEnvironment();

    const res = await fakeDb.runTransaction(async (tx) => {
      const p = await prepareReceiveSalamInventoryTx(
        tx as any,
        makerCtx,
        {
          sku: "WHEAT-GRADE-A",
          batchId: "HARVEST-26",
          itemName: "Wheat Grade A",
          warehouseId: "WH-AGRI-01",
          qtyMinor: 5000n,
          costMinor: 1_250_000n,
          sourceContractId: "SLM-2026-01",
        },
        db
      );
      p.commit(tx as any);
      return p;
    });

    assert.equal(res.lotId, "HO-001__WH-AGRI-01__WHEAT-GRADE-A__HARVEST-26");
    assert.equal(res.lot.sourceType, "SALAM_DELIVERY");
    assert.equal(res.lot.sourceGlRole, "SALAM_INVENTORY");
    assert.equal(res.lot.ownedQtyMinor, "5000");
    assert.equal(res.lot.totalCostMinor, "1250000");
    assert.equal(res.lot.weightedAvgUnitCostMinor, "250000");
    assert.equal(res.lot.status, "AVAILABLE");
  });

  it("Command Pipeline Integration, Unverified Supplier Block, Cancel Guard & $10k Maker-Checker Threshold", async () => {
    for (const key of [
      "PROCUREMENT_PO:CREATE",
      "PROCUREMENT_PO:APPROVE",
      "PROCUREMENT_PO:RECEIVE_GOODS",
      "PROCUREMENT_PO:SETTLE_SUPPLIER",
      "PROCUREMENT_PO:CANCEL",
    ]) {
      assert.ok(COMMAND_HANDLERS[key], `Missing handler ${key}`);
      assert.equal(COMMAND_HANDLERS[key].kind, "TWO_PHASE");
    }

    const { fakeDb, db, makerCtx, checkerCtx } = await bootstrapEnvironment();

    // Create an UNVERIFIED supplier SUP-UNV -> PO creation must fail
    await fakeDb.runTransaction(async (tx) => {
      const p = await createSupplierTx(
        tx as any,
        makerCtx,
        {
          partyId: "SUP-UNV",
          officeId: "HO-001",
          legalName: "Unverified Trader",
          taxOrIdRef: "TAX-UNV-1",
          tradeLicenseRef: "TL-UNV",
          settlementBankRef: "IBAN-UNV",
          allowedCommodityCategories: ["ELECTRONICS"],
        },
        db
      );
      p.commit(tx as any);
    });

    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "PROCUREMENT_PO:CREATE",
          {
            poId: "PO-UNV",
            supplierPartyId: "SUP-UNV",
            sku: "SKU-1",
            batchId: "B1",
            itemName: "Blocked Item",
            warehouseId: "WH-1",
            orderedQtyMinor: "1000",
            orderedTotalCostMinor: "50000",
          },
          { idempotencyKey: "IDEM-PO-UNV" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "PARTY_NOT_ACTIVE"
    );

    // Cancel PO with zero receipts succeeds
    await dispatchCommand(
      makerCtx,
      "PROCUREMENT_PO:CREATE",
      {
        poId: "PO-CAN",
        supplierPartyId: "SUP-001",
        sku: "SKU-CAN",
        batchId: "BC",
        itemName: "Cancellable Item",
        warehouseId: "WH-1",
        orderedQtyMinor: "1000",
        orderedTotalCostMinor: "50000",
        submitForApproval: false,
      },
      { idempotencyKey: "IDEM-PO-CAN" },
      { db }
    );
    const cancelled = await dispatchCommand(
      makerCtx,
      "PROCUREMENT_PO:CANCEL",
      { poId: "PO-CAN", reason: "No longer needed" },
      { idempotencyKey: "IDEM-PO-CAN-EXEC" },
      { db }
    );
    assert.equal(cancelled.status, "PROCESSED");

    // Full command pipeline smoke flow: PO >= $10,000 stages SETTLE_SUPPLIER for Maker-Checker
    await dispatchCommand(
      makerCtx,
      "PROCUREMENT_PO:CREATE",
      {
        poId: "PO-BIG",
        supplierPartyId: "SUP-001",
        sku: "SERVER-RACK",
        batchId: "B-BIG",
        itemName: "Enterprise Server Rack",
        warehouseId: "WH-1",
        orderedQtyMinor: "10000",
        orderedTotalCostMinor: "1200000", // $12,000.00 >= $10,000 threshold
        submitForApproval: true,
      },
      { idempotencyKey: "IDEM-PO-BIG" },
      { db }
    );
    await dispatchCommand(
      checkerCtx,
      "PROCUREMENT_PO:APPROVE",
      { poId: "PO-BIG", decision: "APPROVE" },
      { idempotencyKey: "IDEM-PO-BIG-APP" },
      { db }
    );
    await dispatchCommand(
      makerCtx,
      "PROCUREMENT_PO:RECEIVE_GOODS",
      {
        poId: "PO-BIG",
        acceptedQtyMinor: "10000",
        rejectedQtyMinor: "0",
      },
      { idempotencyKey: "IDEM-PO-BIG-GRN" },
      { db }
    );
    const stagedSettle = await dispatchCommand(
      makerCtx,
      "PROCUREMENT_PO:SETTLE_SUPPLIER",
      {
        poId: "PO-BIG",
        amountMinor: "1200000",
        paymentType: "WIRE",
      },
      { idempotencyKey: "IDEM-PO-BIG-SET", amountMinor: 1_200_000n },
      { db }
    );
    assert.equal(stagedSettle.status, "AWAITING_APPROVAL");

    // Cancel after receipt fails with PO_ALREADY_HAS_RECEIPTS
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await cancelPurchaseOrderTx(
            tx as any,
            makerCtx,
            { poId: "PO-BIG", reason: "Too late" },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError && err.code === "PO_ALREADY_HAS_RECEIPTS"
    );
  });
});
