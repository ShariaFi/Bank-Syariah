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
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc, JournalEntryDoc } from "@/modules/ledger/types";
import { seedDefaultOffices } from "@/modules/parties/office-service";
import { createPartyTx } from "@/modules/parties/party-service";
import {
  prepareCreditDepositTx,
  prepareDebitDepositTx,
} from "../deposit-service";
import {
  computeGoldReserveCoverage,
  computeShiftCloseVariance,
} from "../teller-service";
import type {
  AccountHoldDoc,
  DepositAccountDoc,
  DepositTransactionDoc,
  TellerSessionDoc,
} from "../types";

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
        docs.push(new FakeDocSnap(new FakeDocRef(this.db, k, remainder), remainder, v));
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
    epochId: "ep_test",
    epochSeq: 1,
    businessDate: "2026-10-01",
    cobDate: "2026-09-30",
    dateEpoch: 1,
    dayStatus: "OPEN",
    actorId: "maker_omar",
    role: "MAKER",
    officeId: "HO-001",
    allowNeutralComparisonMode: false,
    requestId: "req-step07-test",
    nowIso: "2026-10-01T10:00:00.000Z",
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

  // Create and activate customer CUST-001
  await db.runTransaction(async (tx) => {
    const prepared = await createPartyTx(
      tx,
      ctx,
      {
        partyId: "CUST-001",
        partyType: "CUSTOMER",
        legalName: "Amina Al-Farsi",
        officeId: ctx.officeId,
        taxOrIdRef: "ID-2026-001",
      },
      db
    );
    prepared.commit(tx);
  });
  await dispatchCommand(
    ctx,
    "PARTY:TRANSITION_STATUS",
    {
      partyId: "CUST-001",
      targetStatus: "ACTIVE",
      reason: "KYC verified for tests",
    },
    { idempotencyKey: "bootstrap-activate-cust001" },
    { db }
  );

  return fakeDb;
}

function getGlBal(
  fakeDb: FakeFirestore,
  ctx: ExecutionContext,
  glCode: string,
  assetCode: "USD" | "GOLD_G" = "USD"
): bigint {
  const path = `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${ctx.officeId}__${glCode}__${assetCode}`;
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

describe("Step 07 — Multi-Asset Deposits, Gold Custody, Holds, Vault & Teller Engine", () => {
  it("registers all 9 canonical Step 07 command handlers", () => {
    const required = [
      "TELLER_VAULT:FUND_VAULT",
      "TELLER_VAULT:ALLOCATE",
      "TELLER_SHIFT:OPEN",
      "TELLER_SHIFT:CLOSE",
      "DEPOSIT:OPEN",
      "DEPOSIT:TX",
      "DEPOSIT:PLACE_HOLD",
      "DEPOSIT:RELEASE_HOLD",
      "DEPOSIT:TRANSITION_STATUS",
    ];
    for (const key of required) {
      assert.ok(COMMAND_HANDLERS[key], `Missing command handler: ${key}`);
    }
  });

  it("GV-07-01: Vault Funding, Shift Overlap/Overnight Guards & Vault-to-Teller Allocation", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    // 1. Fund Main Vault with $5,000.00 USD
    const fundRes = await dispatchCommand(
      ctx,
      "TELLER_VAULT:FUND_VAULT",
      {
        officeId: ctx.officeId,
        assetCode: "USD",
        amountMinor: "500000",
        note: "Initial vault liquidity",
      },
      { idempotencyKey: "gv07-01-fund", amountMinor: 500000n },
      { db }
    );
    assert.equal(fundRes.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "1110", "USD"), 500000n);
    assert.equal(getGlBal(fakeDb, ctx, "3220", "USD"), 500000n);

    // 2. Negative test A — overnight shift 22:00-02:00 rejected with 400 TELLER_INVALID_SHIFT_HOURS
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "TELLER_SHIFT:OPEN",
          {
            officeId: ctx.officeId,
            tellerUserId: "USR-T1",
            isFullDay: false,
            shiftStartTime: "22:00",
            shiftEndTime: "02:00",
          },
          { idempotencyKey: "gv07-01-overnight" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "TELLER_INVALID_SHIFT_HOURS" &&
        err.httpStatus === 400
    );

    // 3. Valid part-day shift 09:00-13:00
    const open1 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      {
        officeId: ctx.officeId,
        tellerUserId: "USR-T1",
        isFullDay: false,
        shiftStartTime: "09:00",
        shiftEndTime: "13:00",
      },
      { idempotencyKey: "gv07-01-shift1" },
      { db }
    );
    const shift1Id = (open1.result as { sessionId: string }).sessionId;
    assert.ok(shift1Id);

    // 4. Allocate $1,000.00 from Main Vault to shift1
    const alloc = await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      {
        sessionId: shift1Id,
        amountMinor: "100000",
        note: "Morning float",
      },
      { idempotencyKey: "gv07-01-alloc1", amountMinor: 100000n },
      { db }
    );
    assert.equal(alloc.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "1110", "USD"), 400000n);
    assert.equal(getGlBal(fakeDb, ctx, "1120", "USD"), 100000n);
    assert.equal(
      (alloc.result as { expectedCashMinor: string }).expectedCashMinor,
      "100000"
    );

    // 5. Close shift1 balanced (declared = 100000n)
    const close1 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      {
        sessionId: shift1Id,
        declaredCashMinor: "100000",
        note: "Balanced morning close",
      },
      { idempotencyKey: "gv07-01-close1", amountMinor: 0n },
      { db }
    );
    assert.equal(close1.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "1110", "USD"), 500000n);
    assert.equal(getGlBal(fakeDb, ctx, "1120", "USD"), 0n);

    // 6. Negative test B — shared boundary 13:00-17:00 rejected with 409 TELLER_SHIFT_OVERLAP
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "TELLER_SHIFT:OPEN",
          {
            officeId: ctx.officeId,
            tellerUserId: "USR-T1",
            isFullDay: false,
            shiftStartTime: "13:00",
            shiftEndTime: "17:00",
          },
          { idempotencyKey: "gv07-01-overlap" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "TELLER_SHIFT_OVERLAP" &&
        err.httpStatus === 409
    );

    // 7. Valid adjacent shift 13:01-17:00 succeeds
    const open2 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      {
        officeId: ctx.officeId,
        tellerUserId: "USR-T1",
        isFullDay: false,
        shiftStartTime: "13:01",
        shiftEndTime: "17:00",
      },
      { idempotencyKey: "gv07-01-shift2" },
      { db }
    );
    assert.equal(open2.status, "PROCESSED");
    assert.equal(
      (open2.result as { session: TellerSessionDoc }).session.status,
      "OPEN"
    );
  });

  it("GV-07-02: USD Wadiah Deposit, Partial/Full Hold Release, Withdrawal Block & Closure Guard", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    // Pre-state: Fund vault, open TSH-01, allocate $1,000, open ACC-USD-01
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:FUND_VAULT",
      { assetCode: "USD", amountMinor: "500000", note: "Seed" },
      { idempotencyKey: "gv02-fund" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-01", tellerUserId: "teller_ali", isFullDay: true },
      { idempotencyKey: "gv02-open-shift" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      { sessionId: "TSH-01", amountMinor: "100000", note: "Float" },
      { idempotencyKey: "gv02-alloc" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      {
        accountId: "ACC-USD-01",
        partyId: "CUST-001",
        productCode: "WAD-USD-01",
      },
      { idempotencyKey: "gv02-open-acc" },
      { db }
    );

    // Step 1: Deposit $1,000.00
    const dep = await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-USD-01",
        txType: "CASH_DEPOSIT",
        amountMinor: "100000",
        tellerSessionId: "TSH-01",
        note: "Cash deposit",
      },
      { idempotencyKey: "gv02-dep" },
      { db }
    );
    assert.equal(dep.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "1120", "USD"), 200000n);
    assert.equal(getGlBal(fakeDb, ctx, "2110", "USD"), 100000n);

    // Step 2: Place $400.00 hold
    const holdRes = await dispatchCommand(
      ctx,
      "DEPOSIT:PLACE_HOLD",
      {
        holdId: "HLD-01",
        accountId: "ACC-USD-01",
        amountMinor: "40000",
        reason: "Collateral earmark",
      },
      { idempotencyKey: "gv02-hold" },
      { db }
    );
    assert.equal(holdRes.status, "PROCESSED");
    assert.equal(getGlBal(fakeDb, ctx, "2110", "USD"), 60000n);
    assert.equal(getGlBal(fakeDb, ctx, "2130", "USD"), 40000n);

    // Step 3: Attempt $700.00 withdrawal -> 422 DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TX",
          {
            accountId: "ACC-USD-01",
            txType: "CASH_WITHDRAWAL",
            amountMinor: "70000",
            tellerSessionId: "TSH-01",
            note: "Over-available withdrawal",
          },
          { idempotencyKey: "gv02-wdr-fail" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE" &&
        err.httpStatus === 422
    );

    // Step 4: Attempt CLOSE with non-zero balance -> 422 DEPOSIT_CLOSE_NONZERO_BALANCE
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TRANSITION_STATUS",
          { accountId: "ACC-USD-01", action: "CLOSE" },
          { idempotencyKey: "gv02-close-fail" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "DEPOSIT_CLOSE_NONZERO_BALANCE" &&
        err.httpStatus === 422
    );

    // Step 5: Partial release $150.00
    const rel1 = await dispatchCommand(
      ctx,
      "DEPOSIT:RELEASE_HOLD",
      { holdId: "HLD-01", releaseAmountMinor: "15000", reason: "Partial release" },
      { idempotencyKey: "gv02-rel1" },
      { db }
    );
    const hold1 = (rel1.result as { hold: AccountHoldDoc }).hold;
    assert.equal(hold1.status, "PARTIALLY_RELEASED");
    assert.equal(hold1.remainingAmountMinor, "25000");

    // Step 6: Full remainder release $250.00
    const rel2 = await dispatchCommand(
      ctx,
      "DEPOSIT:RELEASE_HOLD",
      { holdId: "HLD-01", releaseAmountMinor: "25000", reason: "Final release" },
      { idempotencyKey: "gv02-rel2" },
      { db }
    );
    const hold2 = (rel2.result as { hold: AccountHoldDoc }).hold;
    assert.equal(hold2.status, "RELEASED");
    assert.equal(hold2.remainingAmountMinor, "0");
    assert.equal(getGlBal(fakeDb, ctx, "2130", "USD"), 0n);
    assert.equal(getGlBal(fakeDb, ctx, "2110", "USD"), 100000n);

    // Step 7: Full withdrawal $1,000.00 + Close account
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-USD-01",
        txType: "CASH_WITHDRAWAL",
        amountMinor: "100000",
        tellerSessionId: "TSH-01",
        note: "Full cashout",
      },
      { idempotencyKey: "gv02-wdr-full" },
      { db }
    );
    const closeAcc = await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      { accountId: "ACC-USD-01", action: "CLOSE" },
      { idempotencyKey: "gv02-close-ok" },
      { db }
    );
    assert.equal(
      (closeAcc.result as { account: DepositAccountDoc }).account.status,
      "CLOSED"
    );
    const tsh = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/teller_sessions/TSH-01`
    ) as unknown as TellerSessionDoc;
    assert.equal(tsh.expectedCashMinor, "100000");
  });

  it("GV-07-03: Multi-Asset Gold Custody (GOLD_G Scale 3) & Exact Gold Reserve Coverage Identity", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      {
        accountId: "ACC-GLD-01",
        partyId: "CUST-001",
        productCode: "GLD-CUST-01",
      },
      { idempotencyKey: "gv03-open" },
      { db }
    );

    // 1. Fund proprietary gold 500.000 g
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:FUND_VAULT",
      { assetCode: "GOLD_G", amountMinor: "500000", note: "Proprietary bars" },
      { idempotencyKey: "gv03-fund-gold" },
      { db }
    );
    // 2. Customer bullion deposit 250.500 g
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-GLD-01",
        txType: "VAULT_BULLION_DEPOSIT",
        amountMinor: "250500",
        note: "Customer bullion deposit",
      },
      { idempotencyKey: "gv03-dep-gold" },
      { db }
    );
    // 3. Hold 100.000 g
    await dispatchCommand(
      ctx,
      "DEPOSIT:PLACE_HOLD",
      {
        holdId: "HLD-GLD-01",
        accountId: "ACC-GLD-01",
        amountMinor: "100000",
        reason: "Gold collateral earmark",
      },
      { idempotencyKey: "gv03-hold-gold" },
      { db }
    );
    // 4. Partial release 40.000 g
    await dispatchCommand(
      ctx,
      "DEPOSIT:RELEASE_HOLD",
      { holdId: "HLD-GLD-01", releaseAmountMinor: "40000", reason: "Partial release" },
      { idempotencyKey: "gv03-rel-gold" },
      { db }
    );
    // 5. Bullion withdrawal 50.500 g
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-GLD-01",
        txType: "VAULT_BULLION_WITHDRAWAL",
        amountMinor: "50500",
        note: "Physical gold withdrawal",
      },
      { idempotencyKey: "gv03-wdr-gold" },
      { db }
    );

    const coverage = await computeGoldReserveCoverage(ctx, ctx.officeId, db);
    assert.equal(coverage.vaultGoldMinor, 700000n);
    assert.equal(coverage.custodyLiabilityMinor, 140000n);
    assert.equal(coverage.holdEscrowGoldMinor, 60000n);
    assert.equal(coverage.proprietaryContraCreditMinor, 500000n);
    assert.equal(coverage.coverageHealthy, true);
    assert.equal(coverage.exactIdentityBalanced, true);

    const acc = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/ACC-GLD-01`
    ) as unknown as DepositAccountDoc;
    assert.equal(acc.ledgerBalanceMinor, "200000");
    assert.equal(acc.activeHoldsMinor, "60000");
    assert.equal(acc.availableBalanceMinor, "140000");
  });

  it("GV-07-04: Drawer Overdraft Rejection & Shift-Close Variance Branches (Incl. Zero-Leg Omission & Maker-Checker)", async () => {
    const ctx = makeCtx();
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    await dispatchCommand(
      ctx,
      "TELLER_VAULT:FUND_VAULT",
      { assetCode: "USD", amountMinor: "1000000", note: "Big vault" },
      { idempotencyKey: "gv04-fund" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      { accountId: "ACC-04", partyId: "CUST-001", productCode: "WAD-USD-01" },
      { idempotencyKey: "gv04-acc" },
      { db }
    );

    // Seed account with $1,000 via a separate shift TSH-SEED
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-SEED", tellerUserId: "teller_seed", isFullDay: true },
      { idempotencyKey: "gv04-open-seed" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-04",
        txType: "CASH_DEPOSIT",
        amountMinor: "100000",
        tellerSessionId: "TSH-SEED",
      },
      { idempotencyKey: "gv04-seed-dep" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { sessionId: "TSH-SEED", declaredCashMinor: "100000" },
      { idempotencyKey: "gv04-close-seed", amountMinor: 0n },
      { db }
    );

    // Sub-Case A: Drawer Overdraft Guard ($100 in drawer, $500 withdrawal fails, $100 succeeds)
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-A", tellerUserId: "teller_a", isFullDay: true },
      { idempotencyKey: "gv04-open-a" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      { sessionId: "TSH-A", amountMinor: "10000" },
      { idempotencyKey: "gv04-alloc-a" },
      { db }
    );
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TX",
          {
            accountId: "ACC-04",
            txType: "CASH_WITHDRAWAL",
            amountMinor: "50000",
            tellerSessionId: "TSH-A",
          },
          { idempotencyKey: "gv04-a-overdraft" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "TELLER_INSUFFICIENT_DRAWER_CASH" &&
        err.httpStatus === 422
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-04",
        txType: "CASH_WITHDRAWAL",
        amountMinor: "10000",
        tellerSessionId: "TSH-A",
      },
      { idempotencyKey: "gv04-a-exact" },
      { db }
    );
    const tshA = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/teller_sessions/TSH-A`
    ) as unknown as TellerSessionDoc;
    assert.equal(tshA.expectedCashMinor, "0");

    // Close TSH-A with 0 expected and 0 declared -> clean close, zero journal entry
    const closeA = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { sessionId: "TSH-A", declaredCashMinor: "0" },
      { idempotencyKey: "gv04-close-a", amountMinor: 0n },
      { db }
    );
    assert.equal(
      (closeA.result as { journalEntryId: string | null }).journalEntryId,
      null
    );

    // Sub-Case B: Partial Shortage ($1,000 expected, $985 declared -> -$15 direct settle)
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-B", tellerUserId: "teller_b", isFullDay: true },
      { idempotencyKey: "gv04-open-b" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      { sessionId: "TSH-B", amountMinor: "100000" },
      { idempotencyKey: "gv04-alloc-b" },
      { db }
    );
    const varB = await computeShiftCloseVariance(ctx, "TSH-B", 98500n, db);
    assert.equal(varB.varianceMinor, -1500n);
    const closeB = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { sessionId: "TSH-B", declaredCashMinor: "98500" },
      { idempotencyKey: "gv04-close-b", amountMinor: varB.varianceMinor },
      { db }
    );
    assert.equal(closeB.status, "PROCESSED");
    const jeB = getJournal(
      fakeDb,
      ctx,
      (closeB.result as { journalEntryId: string }).journalEntryId
    );
    assert.equal(jeB.legs.length, 3);
    assert.ok(jeB.legs.some((l) => l.glCode === "1110" && l.side === "DEBIT" && l.amountMinor === "98500"));
    assert.ok(jeB.legs.some((l) => l.glCode === "5210" && l.side === "DEBIT" && l.amountMinor === "1500"));
    assert.ok(jeB.legs.some((l) => l.glCode === "1120" && l.side === "CREDIT" && l.amountMinor === "100000"));

    // Sub-Case C: Total Shortage ($200 expected, $0 declared -> -$200 Maker-Checker -> Zero-Leg Omission!)
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-C", tellerUserId: "teller_c", isFullDay: true },
      { idempotencyKey: "gv04-open-c" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      { sessionId: "TSH-C", amountMinor: "20000" },
      { idempotencyKey: "gv04-alloc-c" },
      { db }
    );
    const varC = await computeShiftCloseVariance(ctx, "TSH-C", 0n, db);
    assert.equal(varC.varianceMinor, -20000n);
    const closeCStaged = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { sessionId: "TSH-C", declaredCashMinor: "0" },
      { idempotencyKey: "gv04-close-c", amountMinor: varC.varianceMinor },
      { db }
    );
    assert.equal(closeCStaged.status, "AWAITING_APPROVAL");

    const closeCApproved = await approveCommand(
      checkerCtx,
      closeCStaged.commandId,
      { db }
    );
    assert.equal(closeCApproved.status, "PROCESSED");
    const jeC = getJournal(
      fakeDb,
      ctx,
      (closeCApproved.result as { journalEntryId: string }).journalEntryId
    );
    assert.equal(jeC.legs.length, 2, "Zero-leg omission must emit exactly 2 legs (no 0n 1110 leg)");
    assert.ok(!jeC.legs.some((l) => l.glCode === "1110"));
    assert.ok(jeC.legs.some((l) => l.glCode === "5210" && l.side === "DEBIT" && l.amountMinor === "20000"));
    assert.ok(jeC.legs.some((l) => l.glCode === "1120" && l.side === "CREDIT" && l.amountMinor === "20000"));

    // Sub-Case D: Cash Overage ($1,000 expected, $1,075 declared -> +$75 Maker-Checker)
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-D", tellerUserId: "teller_d", isFullDay: true },
      { idempotencyKey: "gv04-open-d" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      { sessionId: "TSH-D", amountMinor: "100000" },
      { idempotencyKey: "gv04-alloc-d" },
      { db }
    );
    const varD = await computeShiftCloseVariance(ctx, "TSH-D", 107500n, db);
    assert.equal(varD.varianceMinor, 7500n);
    const closeDStaged = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { sessionId: "TSH-D", declaredCashMinor: "107500" },
      { idempotencyKey: "gv04-close-d", amountMinor: varD.varianceMinor },
      { db }
    );
    assert.equal(closeDStaged.status, "AWAITING_APPROVAL");

    const closeDApproved = await approveCommand(
      checkerCtx,
      closeDStaged.commandId,
      { db }
    );
    assert.equal(closeDApproved.status, "PROCESSED");
    const jeD = getJournal(
      fakeDb,
      ctx,
      (closeDApproved.result as { journalEntryId: string }).journalEntryId
    );
    assert.equal(jeD.legs.length, 3);
    assert.ok(jeD.legs.some((l) => l.glCode === "1110" && l.side === "DEBIT" && l.amountMinor === "107500"));
    assert.ok(jeD.legs.some((l) => l.glCode === "1120" && l.side === "CREDIT" && l.amountMinor === "100000"));
    assert.ok(jeD.legs.some((l) => l.glCode === "5210" && l.side === "CREDIT" && l.amountMinor === "7500"));
    assert.equal(getGlBal(fakeDb, ctx, "1120", "USD"), 0n);
  });

  it("GV-07-05: Composable 2-Phase Cross-Module Hooks (prepareDebitDepositTx & prepareCreditDepositTx) Atomicity & Rollback", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    // Pre-state: ACC-USD-02 with ledger=80000n, activeHolds=20000n, available=60000n
    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-05", tellerUserId: "teller_ali", isFullDay: true },
      { idempotencyKey: "gv05-open-shift" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      { accountId: "ACC-USD-02", partyId: "CUST-001", productCode: "WAD-USD-01" },
      { idempotencyKey: "gv05-open-acc" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-USD-02",
        txType: "CASH_DEPOSIT",
        amountMinor: "80000",
        tellerSessionId: "TSH-05",
      },
      { idempotencyKey: "gv05-dep" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:PLACE_HOLD",
      {
        holdId: "HLD-05",
        accountId: "ACC-USD-02",
        amountMinor: "20000",
        reason: "Earmark",
      },
      { idempotencyKey: "gv05-hold" },
      { db }
    );

    const txCountBefore = Array.from(fakeDb.store.keys()).filter((k) =>
      k.includes("/deposit_transactions/")
    ).length;

    // Sub-Case B: Atomic Rollback — caller throws after Phase 1 before commit(tx)
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const je = await prepareJournalEntryTx(
            tx,
            ctx,
            {
              officeId: ctx.officeId,
              effectiveDate: ctx.businessDate,
              idempotencyKey: "gv05-rollback-je",
              description: "Simulated aborted Murabaha repayment",
              sourceModule: "murabaha",
              legs: [
                { glCode: "2110", assetCode: "USD", side: "DEBIT", amountMinor: 50000n },
                { glCode: "1210", assetCode: "USD", side: "CREDIT", amountMinor: 50000n },
              ],
            },
            db
          );
          await prepareDebitDepositTx(
            tx,
            ctx,
            {
              accountId: "ACC-USD-02",
              amountMinor: 50000n,
              referenceId: "MRB-SIM-ABORT",
              note: "Aborted repayment",
              journalEntryId: je.entryId,
            },
            db
          );
          throw new Error("SIMULATED_CALLER_ABORT");
        }),
      /SIMULATED_CALLER_ABORT/
    );

    const accAfterAbort = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/ACC-USD-02`
    ) as unknown as DepositAccountDoc;
    assert.equal(accAfterAbort.ledgerBalanceMinor, "80000");
    assert.equal(accAfterAbort.availableBalanceMinor, "60000");
    const txCountAfterAbort = Array.from(fakeDb.store.keys()).filter((k) =>
      k.includes("/deposit_transactions/")
    ).length;
    assert.equal(txCountAfterAbort, txCountBefore);

    // Sub-Case A: Atomic Success (prepareDebitDepositTx + prepareJournalEntryTx)
    let debitEntryId = "";
    await db.runTransaction(async (tx) => {
      const je = await prepareJournalEntryTx(
        tx,
        ctx,
        {
          officeId: ctx.officeId,
          effectiveDate: ctx.businessDate,
          idempotencyKey: "gv05-commit-je",
          description: "Murabaha auto-debit repayment",
          sourceModule: "murabaha",
          legs: [
            { glCode: "2110", assetCode: "USD", side: "DEBIT", amountMinor: 50000n },
            { glCode: "1210", assetCode: "USD", side: "CREDIT", amountMinor: 50000n },
          ],
        },
        db
      );
      debitEntryId = je.entryId;
      const debitOp = await prepareDebitDepositTx(
        tx,
        ctx,
        {
          accountId: "ACC-USD-02",
          amountMinor: 50000n,
          referenceId: "MRB-SIM-001",
          note: "Auto-debit repayment",
          journalEntryId: je.entryId,
        },
        db
      );
      je.commit(tx);
      debitOp.commit(tx);
    });

    const accAfterDebit = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/ACC-USD-02`
    ) as unknown as DepositAccountDoc;
    assert.equal(accAfterDebit.ledgerBalanceMinor, "30000");
    assert.equal(accAfterDebit.activeHoldsMinor, "20000");
    assert.equal(accAfterDebit.availableBalanceMinor, "10000");

    const linkedTx = Array.from(fakeDb.store.values()).find(
      (v) =>
        (v as unknown as DepositTransactionDoc).txType === "INTERNAL_DEBIT" &&
        (v as unknown as DepositTransactionDoc).journalEntryId === debitEntryId
    ) as unknown as DepositTransactionDoc | undefined;
    assert.ok(linkedTx, "Expected 1-to-1 deposit_transactions row linked to journalEntryId");
    assert.equal(linkedTx.amountMinor, "50000");

    // Also verify prepareCreditDepositTx restores balance atomically
    await db.runTransaction(async (tx) => {
      const je = await prepareJournalEntryTx(
        tx,
        ctx,
        {
          officeId: ctx.officeId,
          effectiveDate: ctx.businessDate,
          idempotencyKey: "gv05-credit-je",
          description: "Mudharabah profit distribution credit",
          sourceModule: "investments",
          legs: [
            { glCode: "2230", assetCode: "USD", side: "DEBIT", amountMinor: 15000n },
            { glCode: "2110", assetCode: "USD", side: "CREDIT", amountMinor: 15000n },
          ],
        },
        db
      );
      const creditOp = await prepareCreditDepositTx(
        tx,
        ctx,
        {
          accountId: "ACC-USD-02",
          amountMinor: 15000n,
          referenceId: "DIST-001",
          note: "Profit payout",
          journalEntryId: je.entryId,
        },
        db
      );
      je.commit(tx);
      creditOp.commit(tx);
    });

    const accAfterCredit = fakeDb.store.get(
      `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/deposit_accounts/ACC-USD-02`
    ) as unknown as DepositAccountDoc;
    assert.equal(accAfterCredit.ledgerBalanceMinor, "45000");
    assert.equal(accAfterCredit.availableBalanceMinor, "25000");
  });

  it("Lifecycle Guards: PENDING/DORMANT/FROZEN gates, CUSTODY_FEE posting & zero hardcoded GLs", async () => {
    const ctx = makeCtx();
    const fakeDb = await bootstrapTestEnv(ctx);
    const db = fakeDb as unknown as Firestore;

    await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      { sessionId: "TSH-LIFE", tellerUserId: "teller_ali", isFullDay: true },
      { idempotencyKey: "life-shift" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      {
        accountId: "ACC-LIFE",
        partyId: "CUST-001",
        productCode: "WAD-USD-01",
        initialApprovalRequired: true,
      },
      { idempotencyKey: "life-open" },
      { db }
    );

    // PENDING blocks deposit
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TX",
          {
            accountId: "ACC-LIFE",
            txType: "CASH_DEPOSIT",
            amountMinor: "50000",
            tellerSessionId: "TSH-LIFE",
          },
          { idempotencyKey: "life-dep-pend" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "DEPOSIT_NOT_ACTIVE"
    );

    // ACTIVATE -> deposit -> place hold -> FREEZE (requires reason) -> hold release still allowed!
    await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      { accountId: "ACC-LIFE", action: "ACTIVATE" },
      { idempotencyKey: "life-act" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-LIFE",
        txType: "CASH_DEPOSIT",
        amountMinor: "50000",
        tellerSessionId: "TSH-LIFE",
      },
      { idempotencyKey: "life-dep-ok" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:PLACE_HOLD",
      {
        holdId: "HLD-LIFE",
        accountId: "ACC-LIFE",
        amountMinor: "10000",
        reason: "Compliance",
      },
      { idempotencyKey: "life-hold" },
      { db }
    );
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TRANSITION_STATUS",
          { accountId: "ACC-LIFE", action: "FREEZE", reason: "" },
          { idempotencyKey: "life-freeze-noreason" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "VALIDATION_REASON_REQUIRED"
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      {
        accountId: "ACC-LIFE",
        action: "FREEZE",
        reason: "AML investigation",
      },
      { idempotencyKey: "life-freeze-ok" },
      { db }
    );
    // FROZEN allows hold release
    const relFrozen = await dispatchCommand(
      ctx,
      "DEPOSIT:RELEASE_HOLD",
      { holdId: "HLD-LIFE", reason: "Release while frozen" },
      { idempotencyKey: "life-rel-frozen" },
      { db }
    );
    assert.equal(relFrozen.status, "PROCESSED");

    // UNFREEZE -> CUSTODY_FEE ($5.00 -> DR 2110 / CR 4210)
    await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      { accountId: "ACC-LIFE", action: "UNFREEZE", reason: "Cleared" },
      { idempotencyKey: "life-unfreeze" },
      { db }
    );
    await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      { accountId: "ACC-LIFE", txType: "CUSTODY_FEE", amountMinor: "500" },
      { idempotencyKey: "life-fee" },
      { db }
    );
    assert.equal(getGlBal(fakeDb, ctx, "4210", "USD"), 500n);

    // MARK_DORMANT -> withdrawal blocked, credit auto-reactivates to ACTIVE
    await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      { accountId: "ACC-LIFE", action: "MARK_DORMANT" },
      { idempotencyKey: "life-dormant" },
      { db }
    );
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "DEPOSIT:TX",
          {
            accountId: "ACC-LIFE",
            txType: "CASH_WITHDRAWAL",
            amountMinor: "1000",
            tellerSessionId: "TSH-LIFE",
          },
          { idempotencyKey: "life-dormant-wdr" },
          { db }
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "DEPOSIT_ACCOUNT_DORMANT"
    );
    const reactivated = await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: "ACC-LIFE",
        txType: "CASH_DEPOSIT",
        amountMinor: "1000",
        tellerSessionId: "TSH-LIFE",
      },
      { idempotencyKey: "life-dormant-dep" },
      { db }
    );
    assert.equal(
      (reactivated.result as { account: DepositAccountDoc }).account.status,
      "ACTIVE"
    );
  });
});
