import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  DocumentReference,
  Firestore,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COA_SEED } from "../coa-seed";
import { assertNoCoaCycle, buildCoaRollupTree } from "../coa-service";
import {
  buildSelingerConversionLegs,
  computeNormalNetBalance,
  prepareJournalEntryTx,
  prepareReverseJournalEntryTx,
  SELINGER_BRIDGE_GL_CODE,
} from "../ledger-engine";
import type {
  AccountingRuleDoc,
  GlAccountDoc,
  GlBalanceDoc,
  JournalEntryDoc,
} from "../types";

const BASE_CTX: ExecutionContext = {
  tenantId: "demo-tenant",
  epochId: "epoch-test-01",
  epochSeq: 1,
  officeId: "HO-001",
  actorId: "maker_omar",
  role: "MAKER",
  businessDate: "2026-01-15",
  cobDate: "2026-01-14",
  dateEpoch: 1,
  dayStatus: "OPEN",
  allowNeutralComparisonMode: false,
  requestId: "req-test-001",
  nowIso: "2026-01-15T10:00:00.000Z",
};

interface FakeDocRef {
  path: string;
  id: string;
  collection(name: string): FakeColRef;
}

interface FakeColRef {
  path: string;
  doc(id: string): FakeDocRef;
}

class FakeFirestore {
  readonly store = new Map<string, Record<string, unknown>>();
  lastGetAllPaths: string[] = [];
  lastSetPathCounts = new Map<string, number>();

  collection(name: string): FakeColRef {
    return this.makeCol(name);
  }

  doc(path: string): FakeDocRef {
    const clean = path.replace(/^\/+/, "");
    const parts = clean.split("/");
    return this.makeDoc(clean, parts[parts.length - 1] ?? clean);
  }

  private makeCol(path: string): FakeColRef {
    return {
      path,
      doc: (id: string) => this.makeDoc(`${path}/${id}`, id),
    };
  }

  private makeDoc(path: string, id: string): FakeDocRef {
    return {
      path,
      id,
      collection: (name: string) => this.makeCol(`${path}/${name}`),
    };
  }

  seed(path: string, data: Record<string, unknown>): void {
    this.store.set(path, structuredClone(data));
  }

  read<T>(path: string): T | undefined {
    const val = this.store.get(path);
    return val ? (structuredClone(val) as T) : undefined;
  }

  seedCanonicalCoa(ctx: ExecutionContext): void {
    for (const row of COA_SEED) {
      const doc: GlAccountDoc = {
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
        createdAtIso: ctx.nowIso,
        updatedAtIso: ctx.nowIso,
      };
      this.seed(
        `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_accounts/${row.glCode}`,
        doc as unknown as Record<string, unknown>
      );
    }
  }

  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    let hasWritten = false;
    const pendingWrites: Array<{
      path: string;
      data: Record<string, unknown>;
      merge: boolean;
    }> = [];
    const getAllPaths: string[] = [];
    const setCounts = new Map<string, number>();

    const makeSnap = (path: string, id: string) => {
      const raw = this.store.get(path);
      return {
        exists: raw !== undefined,
        id,
        data: () => (raw !== undefined ? structuredClone(raw) : undefined),
      };
    };

    const fakeTx = {
      get: async (ref: DocumentReference) => {
        if (hasWritten) {
          throw new Error(
            "FIRESTORE_TX_VIOLATION: tx.get called after a write."
          );
        }
        return makeSnap(ref.path, ref.id);
      },
      getAll: async (...refs: DocumentReference[]) => {
        if (hasWritten) {
          throw new Error(
            "FIRESTORE_TX_VIOLATION: tx.getAll called after a write."
          );
        }
        for (const r of refs) {
          getAllPaths.push(r.path);
        }
        return refs.map((r) => makeSnap(r.path, r.id));
      },
      set: (
        ref: DocumentReference,
        data: Record<string, unknown>,
        options?: { merge?: boolean }
      ) => {
        hasWritten = true;
        setCounts.set(ref.path, (setCounts.get(ref.path) ?? 0) + 1);
        pendingWrites.push({
          path: ref.path,
          data: structuredClone(data),
          merge: Boolean(options?.merge),
        });
        return fakeTx;
      },
    };

    const result = await fn(fakeTx as unknown as Transaction);

    // Atomic commit on success
    for (const w of pendingWrites) {
      if (w.merge && this.store.has(w.path)) {
        this.store.set(w.path, {
          ...this.store.get(w.path)!,
          ...w.data,
        });
      } else {
        this.store.set(w.path, w.data);
      }
    }
    this.lastGetAllPaths = getAllPaths;
    this.lastSetPathCounts = setCounts;
    return result;
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

function balPath(ctx: ExecutionContext, balanceKey: string): string {
  return `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/gl_balances/${balanceKey}`;
}

function jePath(ctx: ExecutionContext, entryId: string): string {
  return `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/journal_entries/${entryId}`;
}

function makeSeedGlDocs(): GlAccountDoc[] {
  return COA_SEED.map((row) => ({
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
    createdAtIso: BASE_CTX.nowIso,
    updatedAtIso: BASE_CTX.nowIso,
  }));
}

describe("Step 02 — Canonical 70-Account COA Integrity", () => {
  it("contains exactly 70 accounts (17 HEADER, 53 DETAIL) with valid hierarchy and contra-asset sides", () => {
    assert.equal(COA_SEED.length, 70);
    const headers = COA_SEED.filter((r) => r.usage === "HEADER");
    const details = COA_SEED.filter((r) => r.usage === "DETAIL");
    assert.equal(headers.length, 17);
    assert.equal(details.length, 53);

    const byCode = new Map(COA_SEED.map((r) => [r.glCode, r]));
    assert.equal(byCode.size, 70, "All GL codes must be unique");

    for (const row of COA_SEED) {
      if (row.usage === "HEADER") {
        assert.equal(
          row.manualEntriesAllowed,
          false,
          `HEADER ${row.glCode} must not allow manual entries`
        );
      }
      if (row.parentId !== null) {
        const parent = byCode.get(row.parentId);
        assert.ok(parent, `Parent ${row.parentId} missing for ${row.glCode}`);
        assert.equal(
          parent.usage,
          "HEADER",
          `Parent ${row.parentId} of ${row.glCode} must be HEADER`
        );
        assert.equal(
          parent.classification,
          row.classification,
          `Classification mismatch between ${row.glCode} and parent ${row.parentId}`
        );
      }
    }

    for (const contraCode of ["1300", "1310", "1320"]) {
      const contra = byCode.get(contraCode);
      assert.ok(contra, `Contra account ${contraCode} missing`);
      assert.equal(contra.classification, "ASSET");
      assert.equal(contra.normalSide, "CREDIT");
    }
  });

  it("prevents COA ancestor cycles via assertNoCoaCycle", () => {
    const docs = makeSeedGlDocs();
    const map = new Map(docs.map((d) => [d.glCode, d]));

    // Self-parenting
    assert.throws(
      () => assertNoCoaCycle("1100", "1100", map),
      (err: unknown) =>
        err instanceof BankingError && err.code === "COA_CYCLE_DETECTED"
    );

    // Ancestor cycle: making 1000 a child of its descendant 1100
    assert.throws(
      () => assertNoCoaCycle("1000", "1100", map),
      (err: unknown) =>
        err instanceof BankingError && err.code === "COA_CYCLE_DETECTED"
    );

    // Valid re-parenting: moving 1130 under 1200
    assert.doesNotThrow(() => assertNoCoaCycle("1130", "1200", map));
  });
});

describe("Step 02 — Golden Test Vectors (GV-02-01 .. GV-02-06)", () => {
  it("GV-02-01: posts 8-leg balanced complex settlement atomically (145000n === 145000n)", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    const legs = [
      { glCode: "1110", assetCode: "USD" as const, side: "DEBIT" as const, amountMinor: 100000n },
      { glCode: "1210", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 80000n },
      { glCode: "4110", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 15000n },
      { glCode: "2230", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 5000n },
      { glCode: "1310", assetCode: "USD" as const, side: "DEBIT" as const, amountMinor: 25000n },
      { glCode: "4120", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 25000n },
      { glCode: "5210", assetCode: "USD" as const, side: "DEBIT" as const, amountMinor: 20000n },
      { glCode: "2220", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 20000n },
    ];

    const res = await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "GV-02-01-SETTLEMENT",
          sourceModule: "SETTLEMENT",
          description: "8-leg complex Murabaha settlement",
          legs,
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    assert.equal(res.idempotentReplay, false);
    assert.equal(res.legsCount, 8);

    const je = db.read<JournalEntryDoc>(jePath(BASE_CTX, res.entryId));
    assert.ok(je);
    assert.equal(je.assetTotals.USD.debitMinor, "145000");
    assert.equal(je.assetTotals.USD.creditMinor, "145000");

    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1110__USD"))?.netBalanceMinor,
      "100000"
    );
    // 1310 is Contra-Asset (CREDIT-normal): DEBIT 25000 -> netBalanceMinor = -25000
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1310__USD"))?.netBalanceMinor,
      "-25000"
    );
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__4110__USD"))?.netBalanceMinor,
      "15000"
    );
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__5210__USD"))?.netBalanceMinor,
      "20000"
    );
  });

  it("GV-02-02: deduplicates and consolidates duplicate-leg GRN 1430 DR+CR into ONE balance write", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "GV-02-02-GRN-1430",
          sourceModule: "INVENTORY_GRN",
          description: "GRN with same-entry 1430 DR+CR clearing",
          legs: [
            { glCode: "1430", assetCode: "USD", side: "DEBIT", amountMinor: 500000n },
            { glCode: "2210", assetCode: "USD", side: "CREDIT", amountMinor: 500000n },
            { glCode: "1410", assetCode: "USD", side: "DEBIT", amountMinor: 500000n },
            { glCode: "1430", assetCode: "USD", side: "CREDIT", amountMinor: 500000n },
          ],
        },
        db.asFirestore()
      );
      prepared.commit(tx);
    });

    // Verify tx.getAll read gl_accounts/1430 and gl_balances/HO-001__1430__USD ONCE each
    const gl1430Reads = db.lastGetAllPaths.filter((p) =>
      p.endsWith("/gl_accounts/1430")
    );
    const bal1430Path = balPath(BASE_CTX, "HO-001__1430__USD");
    const bal1430Reads = db.lastGetAllPaths.filter((p) => p === bal1430Path);
    assert.equal(gl1430Reads.length, 1);
    assert.equal(bal1430Reads.length, 1);

    // Verify AT MOST ONE tx.set on HO-001__1430__USD
    assert.equal(db.lastSetPathCounts.get(bal1430Path), 1);

    const bal1430 = db.read<GlBalanceDoc>(bal1430Path);
    assert.ok(bal1430);
    assert.equal(bal1430.debitTotalMinor, "500000");
    assert.equal(bal1430.creditTotalMinor, "500000");
    assert.equal(bal1430.netBalanceMinor, "0");
    assert.equal(bal1430.version, 1);
  });

  it("GV-02-03: enforces Selinger multi-asset USD <-> GOLD_G conversion via 1910 and rejects unbalanced cross-asset", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    const legs = buildSelingerConversionLegs({
      assetOut: "USD",
      amountOutMinor: 850000n,
      sourceGlCode: "1140",
      assetIn: "GOLD_G",
      amountInMinor: 100000n,
      targetGlCode: "1110",
      memo: "100.000g gold bullion purchase at $85/g",
    });

    assert.equal(legs.length, 4);
    assert.equal(legs[0].glCode, SELINGER_BRIDGE_GL_CODE);
    assert.equal(legs[3].glCode, SELINGER_BRIDGE_GL_CODE);

    await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "GV-02-03-SELINGER-OK",
          sourceModule: "TREASURY",
          description: "Buy 100.000g gold bullion for $8,500.00 via 1910 bridge",
          legs,
        },
        db.asFirestore()
      );
      prepared.commit(tx);
    });

    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1910__USD"))?.netBalanceMinor,
      "850000"
    );
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1110__GOLD_G"))?.netBalanceMinor,
      "100000"
    );
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1910__GOLD_G"))?.netBalanceMinor,
      "-100000"
    );

    // Negative test: omit leg 4 so GOLD_G is unbalanced
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareJournalEntryTx(
            tx,
            BASE_CTX,
            {
              idempotencyKey: "GV-02-03-SELINGER-FAIL",
              sourceModule: "TREASURY",
              description: "Broken Selinger entry missing GOLD_G credit leg",
              legs: legs.slice(0, 3),
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "UNBALANCED_JOURNAL_PER_ASSET" &&
        err.httpStatus === 400
    );
  });

  it("GV-02-04: rejects postings on or before latestClosingDate with ACCOUNTING_CLOSED (409) and allows next day", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);
    db.seed(
      `tenants/${BASE_CTX.tenantId}/epochs/${BASE_CTX.epochId}/gl_closures/HO-001__LATEST`,
      { latestClosingDate: "2026-01-14" }
    );

    const sampleLegs = [
      { glCode: "1140", assetCode: "USD" as const, side: "DEBIT" as const, amountMinor: 10000n },
      { glCode: "3220", assetCode: "USD" as const, side: "CREDIT" as const, amountMinor: 10000n },
    ];

    for (const closedDate of ["2026-01-14", "2026-01-10"]) {
      await assert.rejects(
        () =>
          db.runTransaction(async (tx) => {
            const prepared = await prepareJournalEntryTx(
              tx,
              BASE_CTX,
              {
                idempotencyKey: `GV-02-04-${closedDate}`,
                sourceModule: "MANUAL",
                effectiveDate: closedDate,
                isManual: true,
                description: `Attempt on closed date ${closedDate}`,
                legs: sampleLegs,
              },
              db.asFirestore()
            );
            prepared.commit(tx);
          }),
        (err: unknown) =>
          err instanceof BankingError &&
          err.code === "ACCOUNTING_CLOSED" &&
          err.httpStatus === 409
      );
    }

    // Effective date 2026-01-15 (strictly after 2026-01-14) succeeds
    const okRes = await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "GV-02-04-2026-01-15",
          sourceModule: "MANUAL",
          effectiveDate: "2026-01-15",
          isManual: true,
          description: "Valid open-period posting",
          legs: sampleLegs,
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    assert.ok(okRes.entryId.startsWith("JE-20260115-"));
  });

  it("GV-02-05: Linked Mirror Reversal zeros balances and blocks double-reversal & reversal-of-reversal", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    const original = await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "GV-02-05-ORIG",
          sourceModule: "MANUAL",
          isManual: true,
          description: "Initial capital injection",
          legs: [
            { glCode: "1140", assetCode: "USD", side: "DEBIT", amountMinor: 1000000n },
            { glCode: "3220", assetCode: "USD", side: "CREDIT", amountMinor: 1000000n },
          ],
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    const rev = await db.runTransaction(async (tx) => {
      const prepared = await prepareReverseJournalEntryTx(
        tx,
        BASE_CTX,
        {
          originalEntryId: original.entryId,
          idempotencyKey: "GV-02-05-REV-1",
          reason: "Entered duplicate injection",
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    const origDoc = db.read<JournalEntryDoc>(jePath(BASE_CTX, original.entryId));
    const revDoc = db.read<JournalEntryDoc>(jePath(BASE_CTX, rev.reversalEntryId));
    assert.equal(origDoc?.status, "REVERSED");
    assert.equal(origDoc?.reversedByTransactionId, rev.reversalEntryId);
    assert.equal(revDoc?.reversesTransactionId, original.entryId);

    // Balances return to 0n
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__1140__USD"))?.netBalanceMinor,
      "0"
    );
    assert.equal(
      db.read<GlBalanceDoc>(balPath(BASE_CTX, "HO-001__3220__USD"))?.netBalanceMinor,
      "0"
    );

    // Second reversal of original -> ALREADY_REVERSED (409)
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareReverseJournalEntryTx(
            tx,
            BASE_CTX,
            {
              originalEntryId: original.entryId,
              idempotencyKey: "GV-02-05-REV-2",
              reason: "Attempt double reversal",
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "ALREADY_REVERSED" &&
        err.httpStatus === 409
    );

    // Reversal of the reversal -> CANNOT_REVERSE_REVERSAL (409)
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareReverseJournalEntryTx(
            tx,
            BASE_CTX,
            {
              originalEntryId: rev.reversalEntryId,
              idempotencyKey: "GV-02-05-REV-OF-REV",
              reason: "Attempt reversal of reversal",
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "CANNOT_REVERSE_REVERSAL" &&
        err.httpStatus === 409
    );
  });

  it("GV-02-06: Contra-Asset (1300/1310/1320) negates into 1000 Assets recursive HEADER rollup", () => {
    const accounts = makeSeedGlDocs();
    const balances = new Map<string, bigint>([
      ["1140", 10000000n], // $100,000.00 (DEBIT-normal)
      ["1310", 1000000n],  // $10,000.00 (CREDIT-normal contra-asset)
      ["1320", 300000n],   // $3,000.00 (CREDIT-normal contra-asset)
    ]);

    const tree = buildCoaRollupTree(accounts, balances);
    const assetsRoot = tree.find((n) => n.glCode === "1000");
    assert.ok(assetsRoot);

    const cashHeader = assetsRoot.children.find((n) => n.glCode === "1100");
    const contraHeader = assetsRoot.children.find((n) => n.glCode === "1300");
    assert.equal(cashHeader?.rolledUpBalanceMinor, 10000000n);
    assert.equal(contraHeader?.rolledUpBalanceMinor, 1300000n);
    assert.equal(assetsRoot.rolledUpBalanceMinor, 8700000n);
  });
});

describe("Step 02 — Idempotency, Manual Guards, Asset Allowlist & Accounting Rules", () => {
  it("handles idempotent replay and rejects payload mismatch", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    const first = await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "IDEM-KEY-1",
          sourceModule: "MANUAL",
          isManual: true,
          description: "First post",
          legs: [
            { glCode: "1140", assetCode: "USD", side: "DEBIT", amountMinor: 5000n },
            { glCode: "3220", assetCode: "USD", side: "CREDIT", amountMinor: 5000n },
          ],
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    const replay = await db.runTransaction(async (tx) => {
      const prepared = await prepareJournalEntryTx(
        tx,
        BASE_CTX,
        {
          idempotencyKey: "IDEM-KEY-1",
          sourceModule: "MANUAL",
          isManual: true,
          description: "Replay post",
          legs: [
            { glCode: "1140", assetCode: "USD", side: "DEBIT", amountMinor: 5000n },
            { glCode: "3220", assetCode: "USD", side: "CREDIT", amountMinor: 5000n },
          ],
        },
        db.asFirestore()
      );
      prepared.commit(tx);
      return prepared;
    });

    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.entryId, first.entryId);
    assert.equal(db.lastSetPathCounts.size, 0);

    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareJournalEntryTx(
            tx,
            BASE_CTX,
            {
              idempotencyKey: "IDEM-KEY-1",
              sourceModule: "MANUAL",
              isManual: true,
              description: "Tampered amount",
              legs: [
                { glCode: "1140", assetCode: "USD", side: "DEBIT", amountMinor: 9000n },
                { glCode: "3220", assetCode: "USD", side: "CREDIT", amountMinor: 9000n },
              ],
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "IDEMPOTENCY_PAYLOAD_MISMATCH" &&
        err.httpStatus === 409
    );
  });

  it("enforces manualEntriesAllowed, allowedAssets, and Accounting Rules", async () => {
    const db = new FakeFirestore();
    db.seedCanonicalCoa(BASE_CTX);

    // Control account 1110 forbids manual entries
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareJournalEntryTx(
            tx,
            BASE_CTX,
            {
              idempotencyKey: "MANUAL-FORBIDDEN-1",
              sourceModule: "MANUAL",
              isManual: true,
              description: "Should fail on control account 1110",
              legs: [
                { glCode: "1110", assetCode: "USD", side: "DEBIT", amountMinor: 1000n },
                { glCode: "3220", assetCode: "USD", side: "CREDIT", amountMinor: 1000n },
              ],
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_MANUAL_ENTRY_FORBIDDEN" &&
        err.httpStatus === 403
    );

    // USD-only account 1140 rejects GOLD_G
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareJournalEntryTx(
            tx,
            BASE_CTX,
            {
              idempotencyKey: "ASSET-FORBIDDEN-1",
              sourceModule: "TREASURY",
              description: "GOLD_G not allowed on 1140",
              legs: [
                { glCode: "1140", assetCode: "GOLD_G", side: "DEBIT", amountMinor: 1000n },
                { glCode: "1910", assetCode: "GOLD_G", side: "CREDIT", amountMinor: 1000n },
              ],
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_ASSET_NOT_ALLOWED" &&
        err.httpStatus === 400
    );

    // Accounting rule enforcement
    const rule: AccountingRuleDoc = {
      ruleId: "RULE-CAPITAL",
      name: "Capital Injection",
      officeId: null,
      debitGlCode: "1140",
      debitTagCode: null,
      allowMultipleDebits: false,
      creditGlCode: "3220",
      creditTagCode: null,
      allowMultipleCredits: false,
      description: "DR 1140 / CR 3220 only",
      disabled: false,
      version: 1,
      createdAtIso: BASE_CTX.nowIso,
    };
    db.seed(
      `tenants/${BASE_CTX.tenantId}/epochs/${BASE_CTX.epochId}/accounting_rules/${rule.ruleId}`,
      rule as unknown as Record<string, unknown>
    );

    // Violating credit account (2220 instead of 3220)
    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          const prepared = await prepareJournalEntryTx(
            tx,
            BASE_CTX,
            {
              idempotencyKey: "RULE-VIOLATION-1",
              sourceModule: "MANUAL",
              accountingRuleId: "RULE-CAPITAL",
              isManual: true,
              description: "Wrong credit GL",
              legs: [
                { glCode: "1140", assetCode: "USD", side: "DEBIT", amountMinor: 1000n },
                { glCode: "2220", assetCode: "USD", side: "CREDIT", amountMinor: 1000n },
              ],
            },
            db.asFirestore()
          );
          prepared.commit(tx);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "ACCOUNTING_RULE_VIOLATION" &&
        err.httpStatus === 400
    );

    // computeNormalNetBalance sanity
    assert.equal(computeNormalNetBalance("DEBIT", 500n, 200n), 300n);
    assert.equal(computeNormalNetBalance("CREDIT", 500n, 200n), -300n);
  });
});
