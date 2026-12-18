import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import {
  batchResolveProductGlsTx,
  listProductGlMappingsWithValidation,
  listProductMappingRevisions,
  loadProductGlMappingTx,
  resolveProductGl,
  resolveProductRule,
  seedDefaultProductMappings,
  upsertProductGlMappingTx,
} from "@/modules/accounting/product-gl.service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import {
  prepareJournalEntryTx,
  prepareReverseJournalEntryTx,
} from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc } from "@/modules/ledger/types";
import { loadProductGlMappingTx as reExportedLoader } from "../product-accounting-service";
import { PRODUCT_GL_SEED } from "../product-seed";
import type {
  ProductGlMappingDoc,
  ProductGlMappingRevisionDoc,
} from "../types";

/**
 * Strict in-memory Firestore fake enforcing read-before-write in transactions,
 * supporting tx.get (DocRef & Query), tx.getAll, tx.set, doc.get, collection.where().get(), and batch().
 */
class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string,
    public readonly id: string
  ) {}

  async get(): Promise<FakeDocSnap> {
    return this.db.getDoc(this.path);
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
    private readonly field: string,
    private readonly op: string,
    private readonly targetValue: unknown
  ) {}

  async get(): Promise<{ docs: FakeDocSnap[] }> {
    const prefix = `${this.path}/`;
    const docs: FakeDocSnap[] = [];
    for (const [k, v] of this.db.store.entries()) {
      if (k.startsWith(prefix)) {
        const remainder = k.slice(prefix.length);
        if (!remainder.includes("/")) {
          if (this.op === "==" && v[this.field] === this.targetValue) {
            docs.push(
              new FakeDocSnap(
                new FakeDocRef(this.db, k, remainder),
                remainder,
                v
              )
            );
          }
        }
      }
    }
    return { docs };
  }
}

class FakeCollectionRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string
  ) {}

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.db, `${this.path}/${id}`, id);
  }

  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(this.db, this.path, field, op, value);
  }

  async get(): Promise<{ docs: FakeDocSnap[] }> {
    const prefix = `${this.path}/`;
    const docs: FakeDocSnap[] = [];
    for (const [k, v] of this.db.store.entries()) {
      if (k.startsWith(prefix)) {
        const remainder = k.slice(prefix.length);
        if (!remainder.includes("/")) {
          docs.push(
            new FakeDocSnap(new FakeDocRef(this.db, k, remainder), remainder, v)
          );
        }
      }
    }
    return { docs };
  }
}

class FakeFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();
  public transactionDepth = 0;

  doc(path: string): FakeDocRef {
    const parts = path.split("/");
    return new FakeDocRef(this, path, parts[parts.length - 1]);
  }

  collection(path: string): FakeCollectionRef {
    return new FakeCollectionRef(this, path);
  }

  batch() {
    const ops: Array<{ ref: FakeDocRef; data: Record<string, unknown> }> = [];
    return {
      set: (ref: FakeDocRef, data: Record<string, unknown>) => {
        ops.push({ ref, data: structuredClone(data) });
      },
      commit: async () => {
        for (const op of ops) {
          this.store.set(op.ref.path, op.data);
        }
      },
    };
  }

  async getDoc(path: string): Promise<FakeDocSnap> {
    const ref = this.doc(path);
    return new FakeDocSnap(ref, ref.id, this.store.get(path));
  }

  seed(path: string, data: Record<string, unknown>): void {
    this.store.set(path, structuredClone(data));
  }

  read(path: string): Record<string, unknown> | undefined {
    const v = this.store.get(path);
    return v ? structuredClone(v) : undefined;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    if (this.transactionDepth > 0) {
      throw new Error("NESTED_TRANSACTION_FORBIDDEN");
    }
    this.transactionDepth += 1;
    let hasWritten = false;
    const stagedWrites: Array<{
      path: string;
      data: Record<string, unknown>;
      merge: boolean;
    }> = [];

    const tx = {
      get: async (target: FakeDocRef | FakeQuery | FakeCollectionRef) => {
        if (hasWritten) {
          throw new Error("FIRESTORE_READ_AFTER_WRITE");
        }
        if (target instanceof FakeDocRef) {
          return new FakeDocSnap(target, target.id, this.store.get(target.path));
        }
        return target.get();
      },
      getAll: async (...refs: FakeDocRef[]) => {
        if (hasWritten) {
          throw new Error("FIRESTORE_READ_AFTER_WRITE");
        }
        return refs.map(
          (ref) => new FakeDocSnap(ref, ref.id, this.store.get(ref.path))
        );
      },
      set: (
        ref: FakeDocRef,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        hasWritten = true;
        stagedWrites.push({
          path: ref.path,
          data: structuredClone(data),
          merge: Boolean(opts?.merge),
        });
      },
    };

    try {
      const result = await fn(tx);
      for (const write of stagedWrites) {
        if (write.merge) {
          const prev = this.store.get(write.path) ?? {};
          this.store.set(write.path, { ...prev, ...write.data });
        } else {
          this.store.set(write.path, write.data);
        }
      }
      return result;
    } finally {
      this.transactionDepth -= 1;
    }
  }
}

function makeCtx(overrides?: Partial<ExecutionContext>): ExecutionContext {
  return {
    tenantId: "default",
    epochId: "ep_test",
    epochSeq: 1,
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-15",
    cobDate: "2026-01-14",
    dateEpoch: 1,
    dayStatus: "OPEN",
    allowNeutralComparisonMode: false,
    requestId: "req-prod-test",
    nowIso: "2026-01-15T10:00:00.000Z",
    ...overrides,
  };
}

function seed70Coa(db: FakeFirestore): void {
  const nowIso = "2026-01-15T00:00:00.000Z";
  for (const row of COA_SEED) {
    db.seed(`tenants/default/epochs/ep_test/gl_accounts/${row.glCode}`, {
      ...row,
      disabled: false,
      tagCode: null,
      description: null,
      version: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    });
  }
}

describe("Step 04 — Dynamic Product-to-GL Accounting Mapping Studio", () => {
  it("Canonical 8-product seed passes live 70-account COA validation and exports canonical loader", async () => {
    assert.equal(PRODUCT_GL_SEED.length, 8);
    assert.equal(loadProductGlMappingTx, reExportedLoader);
    assert.ok(COMMAND_HANDLERS["PRODUCT_MAPPING:UPSERT"]);

    const db = new FakeFirestore();
    seed70Coa(db);
    const ctx = makeCtx();

    const seeded = await seedDefaultProductMappings(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(seeded.seededCount, 8);
    assert.equal(seeded.existingCount, 0);

    // Idempotent second seed writes 0
    const second = await seedDefaultProductMappings(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(second.seededCount, 0);
    assert.equal(second.existingCount, 8);

    const listing = await listProductGlMappingsWithValidation(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(listing.products.length, 8);
    for (const prod of listing.products) {
      const val = listing.validations[prod.productCode];
      assert.equal(
        val.valid,
        true,
        `Expected ${prod.productCode} to be valid, got issues: ${JSON.stringify(val.issues)}`
      );
    }

    // Verify MRB-RETAIL-01 binds optional FEE_INCOME -> 4210 per addendum
    const mrb = await loadProductGlMappingTx(
      null,
      ctx,
      "MRB-RETAIL-01",
      db as unknown as Firestore
    );
    assert.equal(mrb.roleBindings.FEE_INCOME, "4210");
  });

  it("GV-04-01: 3-tier precedence resolution on MRB-RETAIL-01 (tx + standalone + batch) & balanced legs", async () => {
    const db = new FakeFirestore();
    seed70Coa(db);
    const ctx = makeCtx();
    await seedDefaultProductMappings(ctx, db as unknown as Firestore);

    // Standalone path (tx === null)
    const tazirStandalone = await resolveProductGl(
      null,
      ctx,
      "MRB-RETAIL-01",
      "CHARITY_TAZIR_POOL",
      { paymentType: "DEPOSIT_AUTO", chargeCode: "TAZIR" },
      db as unknown as Firestore
    );
    assert.equal(tazirStandalone.glCode, "2410");
    assert.equal(tazirStandalone.resolutionSource, "CHARGE_OVERRIDE");
    assert.equal(tazirStandalone.classification, "LIABILITY");

    const procWire = await resolveProductGl(
      null,
      ctx,
      "PROC-STD",
      "FUND_SOURCE",
      { paymentType: "WIRE" },
      db as unknown as Firestore
    );
    assert.equal(procWire.glCode, "1140");
    assert.equal(procWire.resolutionSource, "PAYMENT_TYPE_OVERRIDE");

    // Transactional path (tx.get + batchResolveProductGlsTx)
    const txResults = await db.runTransaction(async (tx) => {
      const fund = await resolveProductGl(
        tx,
        ctx,
        "MRB-RETAIL-01",
        "FUND_SOURCE",
        { paymentType: "DEPOSIT_AUTO" },
        db as unknown as Firestore
      );
      const recv = await resolveProductGl(
        tx,
        ctx,
        "MRB-RETAIL-01",
        "RECEIVABLE_CONTROL",
        {},
        db as unknown as Firestore
      );
      const defMargin = await resolveProductGl(
        tx,
        ctx,
        "MRB-RETAIL-01",
        "DEFERRED_MARGIN_RECV",
        {},
        db as unknown as Firestore
      );
      const tazir = await resolveProductGl(
        tx,
        ctx,
        "MRB-RETAIL-01",
        "CHARITY_TAZIR_POOL",
        { paymentType: "DEPOSIT_AUTO", chargeCode: "TAZIR" },
        db as unknown as Firestore
      );
      const batch = await batchResolveProductGlsTx(
        tx,
        ctx,
        "MRB-RETAIL-01",
        [
          {
            key: "fund",
            role: "FUND_SOURCE",
            options: { paymentType: "DEPOSIT_AUTO" },
          },
          { key: "tazir", role: "CHARITY_TAZIR_POOL", options: { chargeCode: "TAZIR" } },
        ],
        db as unknown as Firestore
      );
      const regime = await resolveProductRule(
        tx,
        ctx,
        "MRB-RETAIL-01",
        db as unknown as Firestore
      );
      return { fund, recv, defMargin, tazir, batch, regime };
    });

    assert.equal(txResults.fund.glCode, "2110");
    assert.equal(txResults.fund.classification, "LIABILITY");
    assert.equal(txResults.fund.resolutionSource, "PAYMENT_TYPE_OVERRIDE");
    assert.equal(txResults.recv.glCode, "1210");
    assert.equal(txResults.defMargin.glCode, "1215");
    assert.equal(txResults.tazir.glCode, "2410");
    assert.equal(txResults.tazir.resolutionSource, "CHARGE_OVERRIDE");
    assert.equal(txResults.batch.fund.glCode, "2110");
    assert.equal(txResults.batch.tazir.glCode, "2410");
    assert.equal(txResults.regime, "ACCRUAL_PERIODIC");
  });

  it("GV-04-02: Hard Shariah guard rejections (ACCRUAL_UPFRONT on MURABAHA & Charity-as-Income)", async () => {
    const db = new FakeFirestore();
    seed70Coa(db);
    const strictCtx = makeCtx({ allowNeutralComparisonMode: false });
    await seedDefaultProductMappings(strictCtx, db as unknown as Firestore);

    const mrb = await loadProductGlMappingTx(
      null,
      strictCtx,
      "MRB-RETAIL-01",
      db as unknown as Firestore
    );

    // Case A: ACCRUAL_UPFRONT rejected when allowNeutralComparisonMode === false
    await assert.rejects(
      () =>
        dispatchCommand(
          strictCtx,
          "PRODUCT_MAPPING:UPSERT",
          {
            productCode: mrb.productCode,
            displayName: mrb.displayName,
            domainType: mrb.domainType,
            primaryAsset: mrb.primaryAsset,
            supportedAssets: mrb.supportedAssets,
            accountingRegime: "ACCRUAL_UPFRONT",
            status: "ACTIVE",
            roleBindings: mrb.roleBindings,
            paymentTypeOverrides: mrb.paymentTypeOverrides,
            chargeOverrides: mrb.chargeOverrides,
            changeReason: "Test Shariah upfront block",
            expectedVersion: 1,
          },
          { idempotencyKey: "gv0402-case-a" },
          { db: db as unknown as Firestore }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN" &&
        err.httpStatus === 422
    );

    const unchanged = await loadProductGlMappingTx(
      null,
      strictCtx,
      "MRB-RETAIL-01",
      db as unknown as Firestore
    );
    assert.equal(unchanged.version, 1);

    // Case B: Neutral Comparison Mode escape hatch allows ACCRUAL_UPFRONT when 0 active contracts
    const neutralCtx = makeCtx({ allowNeutralComparisonMode: true });
    const updated = await dispatchCommand<unknown, ProductGlMappingDoc>(
      neutralCtx,
      "PRODUCT_MAPPING:UPSERT",
      {
        productCode: mrb.productCode,
        displayName: mrb.displayName,
        domainType: mrb.domainType,
        primaryAsset: mrb.primaryAsset,
        supportedAssets: mrb.supportedAssets,
        accountingRegime: "ACCRUAL_UPFRONT",
        status: "ACTIVE",
        roleBindings: mrb.roleBindings,
        paymentTypeOverrides: mrb.paymentTypeOverrides,
        chargeOverrides: mrb.chargeOverrides,
        changeReason: "Enable neutral comparison mode",
        expectedVersion: 1,
      },
      { idempotencyKey: "gv0402-case-b" },
      { db: db as unknown as Firestore }
    );
    assert.equal(updated.status, "PROCESSED");
    assert.equal(updated.result?.version, 2);
    assert.equal(updated.result?.accountingRegime, "ACCRUAL_UPFRONT");

    const rev2 = db.read(
      "tenants/default/epochs/ep_test/product_gl_mapping_revisions/MRB-RETAIL-01__v2"
    ) as unknown as ProductGlMappingRevisionDoc;
    assert.equal(rev2.version, 2);

    // Runtime resolveProductRule blocks ACCRUAL_UPFRONT if called under strictCtx
    await assert.rejects(
      () =>
        resolveProductRule(
          null,
          strictCtx,
          "MRB-RETAIL-01",
          db as unknown as Firestore
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN"
    );

    // Case C: Charity mapped to INCOME (4210) blocked even in Neutral Comparison Mode
    await assert.rejects(
      () =>
        dispatchCommand(
          neutralCtx,
          "PRODUCT_MAPPING:UPSERT",
          {
            productCode: mrb.productCode,
            displayName: mrb.displayName,
            domainType: mrb.domainType,
            primaryAsset: mrb.primaryAsset,
            supportedAssets: mrb.supportedAssets,
            accountingRegime: "ACCRUAL_PERIODIC",
            status: "ACTIVE",
            roleBindings: { ...mrb.roleBindings, CHARITY_TAZIR_POOL: "4210" },
            paymentTypeOverrides: mrb.paymentTypeOverrides,
            chargeOverrides: mrb.chargeOverrides,
            changeReason: "Attempt illegal charity-to-income mapping",
            expectedVersion: 2,
          },
          { idempotencyKey: "gv0402-case-c1" },
          { db: db as unknown as Firestore }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "CHARITY_INCOME_CLASSIFICATION_FORBIDDEN" &&
        err.httpStatus === 422
    );

    await assert.rejects(
      () =>
        dispatchCommand(
          neutralCtx,
          "PRODUCT_MAPPING:UPSERT",
          {
            productCode: mrb.productCode,
            displayName: mrb.displayName,
            domainType: mrb.domainType,
            primaryAsset: mrb.primaryAsset,
            supportedAssets: mrb.supportedAssets,
            accountingRegime: "ACCRUAL_PERIODIC",
            status: "ACTIVE",
            roleBindings: mrb.roleBindings,
            paymentTypeOverrides: mrb.paymentTypeOverrides,
            chargeOverrides: { ...mrb.chargeOverrides, TAZIR: "4210" },
            changeReason: "Attempt illegal TAZIR charge override to income",
            expectedVersion: 2,
          },
          { idempotencyKey: "gv0402-case-c2" },
          { db: db as unknown as Firestore }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "CHARITY_INCOME_CLASSIFICATION_FORBIDDEN" &&
        err.httpStatus === 422
    );
  });

  it("GV-04-03: GL eligibility (HEADER / DISABLED) & multi-asset compatibility guards", async () => {
    const db = new FakeFirestore();
    seed70Coa(db);
    const ctx = makeCtx();
    await seedDefaultProductMappings(ctx, db as unknown as Firestore);

    const proc = await loadProductGlMappingTx(
      null,
      ctx,
      "PROC-STD",
      db as unknown as Firestore
    );

    // Case A: HEADER GL 1100 rejected with GL_ACCOUNT_NOT_DETAIL (422)
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          upsertProductGlMappingTx(
            tx,
            ctx,
            {
              productCode: proc.productCode,
              displayName: proc.displayName,
              domainType: proc.domainType,
              primaryAsset: proc.primaryAsset,
              supportedAssets: proc.supportedAssets,
              accountingRegime: proc.accountingRegime,
              status: "ACTIVE",
              roleBindings: { ...proc.roleBindings, FUND_SOURCE: "1100" },
              paymentTypeOverrides: proc.paymentTypeOverrides,
              chargeOverrides: proc.chargeOverrides,
              changeReason: "Invalid header test",
              expectedVersion: 1,
            },
            db as unknown as Firestore
          )
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_ACCOUNT_NOT_DETAIL" &&
        err.httpStatus === 422
    );

    // Case B: Disabled GL 1140 rejected at runtime resolution
    const gl1140 = db.read("tenants/default/epochs/ep_test/gl_accounts/1140")!;
    db.seed("tenants/default/epochs/ep_test/gl_accounts/1140", {
      ...gl1140,
      disabled: true,
    });
    await assert.rejects(
      () =>
        resolveProductGl(
          null,
          ctx,
          "PROC-STD",
          "FUND_SOURCE",
          { paymentType: "WIRE" },
          db as unknown as Firestore
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_ACCOUNT_DISABLED" &&
        err.httpStatus === 422
    );

    // Case C: Asset mismatch on GLD-CUST-01 (VAULT_BULLION -> USD-only 1120)
    const gld = await loadProductGlMappingTx(
      null,
      ctx,
      "GLD-CUST-01",
      db as unknown as Firestore
    );
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          upsertProductGlMappingTx(
            tx,
            ctx,
            {
              productCode: gld.productCode,
              displayName: gld.displayName,
              domainType: gld.domainType,
              primaryAsset: gld.primaryAsset,
              supportedAssets: gld.supportedAssets,
              accountingRegime: gld.accountingRegime,
              status: "ACTIVE",
              roleBindings: { ...gld.roleBindings, VAULT_BULLION: "1120" },
              paymentTypeOverrides: gld.paymentTypeOverrides,
              chargeOverrides: gld.chargeOverrides,
              changeReason: "Asset mismatch test",
              expectedVersion: 1,
            },
            db as unknown as Firestore
          )
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_ASSET_INCOMPATIBLE" &&
        err.httpStatus === 422
    );

    // Case D: Wildcard asset GL 1930 accepted for GOLD_G
    const contra = await resolveProductGl(
      null,
      ctx,
      "GLD-CUST-01",
      "OPENING_CONTRA",
      { assetCode: "GOLD_G" },
      db as unknown as Firestore
    );
    assert.equal(contra.glCode, "1930");
    assert.equal(contra.resolutionSource, "BASE_ROLE");
  });

  it("GV-04-04: Studio re-binding v1 -> v2 & historical mirror reversal isolation", async () => {
    const db = new FakeFirestore();
    seed70Coa(db);
    const ctx = makeCtx();
    await seedDefaultProductMappings(ctx, db as unknown as Firestore);

    // Step 1: Initial settlement under PROC-STD v1 (FUND_SOURCE -> 1110)
    const fundV1 = await resolveProductGl(
      null,
      ctx,
      "PROC-STD",
      "FUND_SOURCE",
      {},
      db as unknown as Firestore
    );
    const payableV1 = await resolveProductGl(
      null,
      ctx,
      "PROC-STD",
      "SUPPLIER_PAYABLE",
      {},
      db as unknown as Firestore
    );
    assert.equal(fundV1.glCode, "1110");
    assert.equal(payableV1.glCode, "2210");

    const j1 = await db.runTransaction(async (tx) => {
      const prep = await prepareJournalEntryTx(
        tx,
        ctx,
        {
          idempotencyKey: "gv0404-j1",
          sourceModule: "PROCUREMENT",
          sourceEntityId: "PO-001",
          effectiveDate: "2026-01-15",
          officeId: "HO-001",
          isManual: false,
          description: "Supplier settlement under PROC-STD v1",
          legs: [
            {
              glCode: payableV1.glCode,
              assetCode: "USD",
              side: "DEBIT",
              amountMinor: 500000n,
            },
            {
              glCode: fundV1.glCode,
              assetCode: "USD",
              side: "CREDIT",
              amountMinor: 500000n,
            },
          ],
        },
        db as unknown as Firestore
      );
      prep.commit(tx);
      return prep;
    });

    // Step 2: Re-bind PROC-STD.FUND_SOURCE to 1130 (v2)
    const procV1 = await loadProductGlMappingTx(
      null,
      ctx,
      "PROC-STD",
      db as unknown as Firestore
    );
    const rebind = await dispatchCommand<unknown, ProductGlMappingDoc>(
      ctx,
      "PRODUCT_MAPPING:UPSERT",
      {
        productCode: procV1.productCode,
        displayName: procV1.displayName,
        domainType: procV1.domainType,
        primaryAsset: procV1.primaryAsset,
        supportedAssets: procV1.supportedAssets,
        accountingRegime: procV1.accountingRegime,
        status: "ACTIVE",
        roleBindings: { ...procV1.roleBindings, FUND_SOURCE: "1130" },
        paymentTypeOverrides: procV1.paymentTypeOverrides,
        chargeOverrides: procV1.chargeOverrides,
        changeReason: "Switch default procurement funding to Central Bank 1130",
        expectedVersion: 1,
      },
      { idempotencyKey: "gv0404-rebind" },
      { db: db as unknown as Firestore }
    );
    assert.equal(rebind.result?.version, 2);

    // Step 3: Reverse J1 — MUST reverse 1110 & 2210 (zeroing balances) without touching 1130
    await db.runTransaction(async (tx) => {
      const rev = await prepareReverseJournalEntryTx(
        tx,
        ctx,
        {
          originalEntryId: j1.entryId,
          idempotencyKey: "gv0404-rev-j1",
          reason: "Reverse v1 supplier settlement",
          reversalDate: "2026-01-15",
        },
        db as unknown as Firestore
      );
      rev.commit(tx);
    });

    const bal1110AfterRev = db.read(
      "tenants/default/epochs/ep_test/gl_balances/HO-001__1110__USD"
    ) as unknown as GlBalanceDoc;
    const bal2210AfterRev = db.read(
      "tenants/default/epochs/ep_test/gl_balances/HO-001__2210__USD"
    ) as unknown as GlBalanceDoc;
    const bal1130AfterRev = db.read(
      "tenants/default/epochs/ep_test/gl_balances/HO-001__1130__USD"
    );
    assert.equal(bal1110AfterRev.netBalanceMinor, "0");
    assert.equal(bal2210AfterRev.netBalanceMinor, "0");
    assert.equal(bal1130AfterRev, undefined);

    // Step 4: New settlement under v2 resolves 1130 and posts to 1130
    const fundV2 = await resolveProductGl(
      null,
      ctx,
      "PROC-STD",
      "FUND_SOURCE",
      {},
      db as unknown as Firestore
    );
    assert.equal(fundV2.glCode, "1130");
    assert.equal(fundV2.productVersion, 2);

    await db.runTransaction(async (tx) => {
      const prep = await prepareJournalEntryTx(
        tx,
        ctx,
        {
          idempotencyKey: "gv0404-j3",
          sourceModule: "PROCUREMENT",
          sourceEntityId: "PO-002",
          effectiveDate: "2026-01-15",
          officeId: "HO-001",
          isManual: false,
          description: "Supplier settlement under PROC-STD v2",
          legs: [
            {
              glCode: payableV1.glCode,
              assetCode: "USD",
              side: "DEBIT",
              amountMinor: 500000n,
            },
            {
              glCode: fundV2.glCode,
              assetCode: "USD",
              side: "CREDIT",
              amountMinor: 500000n,
            },
          ],
        },
        db as unknown as Firestore
      );
      prep.commit(tx);
    });

    const bal1110Final = db.read(
      "tenants/default/epochs/ep_test/gl_balances/HO-001__1110__USD"
    ) as unknown as GlBalanceDoc;
    const bal1130Final = db.read(
      "tenants/default/epochs/ep_test/gl_balances/HO-001__1130__USD"
    ) as unknown as GlBalanceDoc;
    assert.equal(bal1110Final.netBalanceMinor, "0");
    assert.equal(bal1130Final.netBalanceMinor, "-500000");

    // Verify revision history lists v2 then v1
    const revisions = await listProductMappingRevisions(
      ctx,
      "PROC-STD",
      db as unknown as Firestore
    );
    assert.equal(revisions.length, 2);
    assert.equal(revisions[0].version, 2);
    assert.equal(revisions[1].version, 1);
  });

  it("Lifecycle, concurrency lock, and active-contract regime lock guards", async () => {
    const db = new FakeFirestore();
    seed70Coa(db);
    const ctx = makeCtx();
    await seedDefaultProductMappings(ctx, db as unknown as Firestore);

    const mrb = await loadProductGlMappingTx(
      null,
      ctx,
      "MRB-RETAIL-01",
      db as unknown as Firestore
    );

    // Optimistic concurrency conflict (stale version 99)
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          upsertProductGlMappingTx(
            tx,
            ctx,
            {
              productCode: mrb.productCode,
              displayName: mrb.displayName,
              domainType: mrb.domainType,
              primaryAsset: mrb.primaryAsset,
              supportedAssets: mrb.supportedAssets,
              accountingRegime: mrb.accountingRegime,
              status: "ACTIVE",
              roleBindings: mrb.roleBindings,
              paymentTypeOverrides: mrb.paymentTypeOverrides,
              chargeOverrides: mrb.chargeOverrides,
              changeReason: "Stale lock test",
              expectedVersion: 99,
            },
            db as unknown as Firestore
          )
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "CONCURRENCY_CONFLICT" &&
        err.httpStatus === 409
    );

    // Active contract locks accountingRegime change
    db.seed("tenants/default/epochs/ep_test/murabaha_contracts/MRB-C-1", {
      contractId: "MRB-C-1",
      productCode: "MRB-RETAIL-01",
      status: "ACTIVE",
    });
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          upsertProductGlMappingTx(
            tx,
            ctx,
            {
              productCode: mrb.productCode,
              displayName: mrb.displayName,
              domainType: mrb.domainType,
              primaryAsset: mrb.primaryAsset,
              supportedAssets: mrb.supportedAssets,
              accountingRegime: "CASH_BASED",
              status: "ACTIVE",
              roleBindings: mrb.roleBindings,
              paymentTypeOverrides: mrb.paymentTypeOverrides,
              chargeOverrides: mrb.chargeOverrides,
              changeReason: "Attempt regime switch with active contract",
              expectedVersion: 1,
            },
            db as unknown as Firestore
          )
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PRODUCT_REGIME_LOCKED_BY_ACTIVE_CONTRACTS" &&
        err.httpStatus === 422
    );
  });
});
