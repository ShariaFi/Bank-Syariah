import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext, TenantActiveMetaDoc } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { COA_SEED } from "@/modules/ledger/coa-seed";
import {
  advanceBusinessDay,
  addCalendarDaysIso,
} from "../business-date-service";
import {
  approveCommand,
  dispatchCommand,
  evaluateRequiresApproval,
  rejectCommand,
  verifyAuditChainEntries,
  verifyAuditHashChain,
} from "../command-pipeline";
import {
  CANONICAL_MAKER_CHECKER_MATRIX,
  getDefaultMakerCheckerConfig,
  seedMakerCheckerConfigs,
} from "../maker-checker-config";
import type {
  AuditHeadDoc,
  CommandAuditLogDoc,
  CommandSourceDoc,
  EodCobHook,
  GlClosureLatestSentinelDoc,
  TwoPhaseCommandHandler,
} from "../types";

/**
 * Strict in-memory Firestore fake enforcing Firestore's read-before-write transaction rule,
 * supporting tx.get, tx.getAll, tx.set (with merge), doc(path), and collection(path).get().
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

class FakeCollectionRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string
  ) {}

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.db, `${this.path}/${id}`, id);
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
  public transactionCount = 0;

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
      throw new Error(
        "NESTED_TRANSACTION_FORBIDDEN: Firestore does not permit nested runTransaction calls."
      );
    }
    this.transactionDepth += 1;
    this.transactionCount += 1;
    let hasWritten = false;
    const stagedWrites: Array<{
      path: string;
      data: Record<string, unknown>;
      merge: boolean;
    }> = [];

    const tx = {
      get: async (ref: FakeDocRef) => {
        if (hasWritten) {
          throw new Error(
            `FIRESTORE_READ_AFTER_WRITE: attempted tx.get(${ref.path}) after a write.`
          );
        }
        return new FakeDocSnap(ref, ref.id, this.store.get(ref.path));
      },
      getAll: async (...refs: FakeDocRef[]) => {
        if (hasWritten) {
          throw new Error(
            "FIRESTORE_READ_AFTER_WRITE: attempted tx.getAll() after a write."
          );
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
    requestId: "req-test-1",
    nowIso: "2026-01-15T10:00:00.000Z",
    ...overrides,
  };
}

function seedTenantActiveMeta(
  db: FakeFirestore,
  overrides?: Partial<TenantActiveMetaDoc>
): void {
  const meta: TenantActiveMetaDoc = {
    tenantId: "default",
    activeEpochId: "ep_test",
    activeEpochSeq: 1,
    businessDate: "2026-01-15",
    cobDate: "2026-01-14",
    dateEpoch: 1,
    status: "OPEN",
    allowNeutralComparisonMode: false,
    version: 1,
    updatedAtIso: "2026-01-15T00:00:00.000Z",
    ...overrides,
  };
  db.seed(
    "tenants/default/meta/active",
    meta as unknown as Record<string, unknown>
  );
}

function seedMinimalCoa(db: FakeFirestore): void {
  const nowIso = "2026-01-15T00:00:00.000Z";
  for (const row of COA_SEED) {
    db.seed(`tenants/default/epochs/ep_test/gl_accounts/${row.glCode}`, {
      ...row,
      active: true,
      version: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    });
  }
}

describe("Step 03 — Governance Command Pipeline, Maker-Checker, GL Closure & Business Date COB", () => {
  it("Canonical 49-key Maker-Checker matrix is complete, unique, and Step 03 command handlers are registered", async () => {
    assert.equal(CANONICAL_MAKER_CHECKER_MATRIX.length, 49);
    const uniqueKeys = new Set(
      CANONICAL_MAKER_CHECKER_MATRIX.map((r) => r.commandKey)
    );
    assert.equal(uniqueKeys.size, 49);

    // Spot-check critical canonical policies from Spec 03
    const journalManual = getDefaultMakerCheckerConfig("JOURNAL:POST_MANUAL");
    assert.equal(journalManual?.policyMode, "THRESHOLD_GATED");
    assert.equal(journalManual?.thresholdMinor, "500000");

    const murabahaExec = getDefaultMakerCheckerConfig(
      "MURABAHA_CONTRACT:EXECUTE"
    );
    assert.equal(murabahaExec?.policyMode, "THRESHOLD_GATED");
    assert.equal(murabahaExec?.thresholdMinor, "2500000");

    const tellerClose = getDefaultMakerCheckerConfig("TELLER_SHIFT:CLOSE");
    assert.equal(tellerClose?.policyMode, "THRESHOLD_GATED");
    assert.equal(tellerClose?.thresholdMinor, "5000");

    const cobAdvance = getDefaultMakerCheckerConfig("BUSINESS_DATE:ADVANCE");
    assert.equal(cobAdvance?.executionMode, "MULTI_TX_ORCHESTRATOR");
    assert.equal(cobAdvance?.policyMode, "DISABLED");

    const glClosureCreate = getDefaultMakerCheckerConfig("GL_CLOSURE:CREATE");
    assert.equal(glClosureCreate?.policyMode, "ALWAYS_REQUIRED");

    // Verify all 9 Step 03 handlers exist in COMMAND_HANDLERS
    const requiredStep03Keys = [
      "JOURNAL:POST_MANUAL",
      "JOURNAL:REVERSE",
      "COA:CREATE",
      "COA:UPDATE",
      "ACCOUNTING_RULE:CREATE",
      "GL_CLOSURE:CREATE",
      "GL_CLOSURE:DELETE",
      "BUSINESS_DATE:ADVANCE",
      "MAKER_CHECKER:UPDATE_CONFIG",
    ];
    for (const key of requiredStep03Keys) {
      assert.ok(
        COMMAND_HANDLERS[key],
        `Expected COMMAND_HANDLERS["${key}"] to be registered`
      );
    }

    // Verify seedMakerCheckerConfigs writes all 49 docs cleanly and is idempotent
    const db = new FakeFirestore();
    const ctx = makeCtx();
    const firstSeed = await seedMakerCheckerConfigs(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(firstSeed.seededCount, 49);
    assert.equal(firstSeed.existingCount, 0);
    const secondSeed = await seedMakerCheckerConfigs(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(secondSeed.seededCount, 0);
    assert.equal(secondSeed.existingCount, 49);
  });

  it("GV-03-01: Idempotency exact replay vs IDEMPOTENCY_PAYLOAD_MISMATCH (409)", async () => {
    const db = new FakeFirestore();
    const ctx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    let domainWriteCount = 0;

    const testHandler: TwoPhaseCommandHandler<
      { narration: string; amountMinor: string },
      { postedId: string }
    > = {
      kind: "TWO_PHASE",
      prepare: async (_tx, _ctx, payload, commandId, firestore) => {
        const ref = firestore!.doc(
          `tenants/default/epochs/ep_test/test_posts/${commandId}`
        );
        return {
          result: { postedId: `POST-${commandId}` },
          commit: (tx) => {
            domainWriteCount += 1;
            tx.set(ref, { narration: payload.narration, commandId });
          },
        };
      },
    };

    const handlers = { "JOURNAL:POST_MANUAL": testHandler };
    const payloadA = { narration: "Petty cash expense", amountMinor: "100000" };

    // 1. Initial dispatch ($1,000.00 < $5,000.00 threshold -> direct execution)
    const first = await dispatchCommand<typeof payloadA, { postedId: string }>(
      ctx,
      "JOURNAL:POST_MANUAL",
      payloadA,
      { idempotencyKey: "k-001", amountMinor: 100000n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(first.status, "PROCESSED");
    assert.equal(first.idempotentReplay, false);
    assert.equal(domainWriteCount, 1);

    const headAfterFirst = db.read(
      "tenants/default/epochs/ep_test/meta/audit_head"
    ) as unknown as AuditHeadDoc;
    assert.equal(headAfterFirst.lastAuditSeq, 1);

    // 2. Exact replay with same idempotencyKey & identical payload
    const replay = await dispatchCommand<typeof payloadA, { postedId: string }>(
      ctx,
      "JOURNAL:POST_MANUAL",
      payloadA,
      { idempotencyKey: "k-001", amountMinor: 100000n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.commandId, first.commandId);
    assert.deepEqual(replay.result, first.result);
    assert.equal(domainWriteCount, 1);

    const headAfterReplay = db.read(
      "tenants/default/epochs/ep_test/meta/audit_head"
    ) as unknown as AuditHeadDoc;
    assert.equal(headAfterReplay.lastAuditSeq, 1);

    // 3. Same idempotencyKey with mutated payload -> IDEMPOTENCY_PAYLOAD_MISMATCH (409)
    await assert.rejects(
      () =>
        dispatchCommand(
          ctx,
          "JOURNAL:POST_MANUAL",
          { narration: "Petty cash expense", amountMinor: "100001" },
          { idempotencyKey: "k-001", amountMinor: 100001n, assetCode: "USD" },
          { db: db as unknown as Firestore, handlers }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "IDEMPOTENCY_PAYLOAD_MISMATCH" &&
        err.httpStatus === 409
    );
  });

  it("GV-03-02: Threshold-gated Maker-Checker staging, strict 4-eyes SELF_APPROVAL_FORBIDDEN, atomic approval & SHA-256 chain", async () => {
    const db = new FakeFirestore();
    const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });
    let domainCommitted = false;

    const murabahaHandler: TwoPhaseCommandHandler<
      { contractRef: string; costMinor: string },
      { contractRef: string; executed: boolean }
    > = {
      kind: "TWO_PHASE",
      prepare: async (_tx, _ctx, payload, _commandId, firestore) => {
        const ref = firestore!.doc(
          `tenants/default/epochs/ep_test/murabaha_contracts/${payload.contractRef}`
        );
        return {
          result: { contractRef: payload.contractRef, executed: true },
          commit: (tx) => {
            domainCommitted = true;
            tx.set(ref, {
              contractRef: payload.contractRef,
              costMinor: payload.costMinor,
              status: "ACTIVE",
            });
          },
        };
      },
    };

    const handlers = { "MURABAHA_CONTRACT:EXECUTE": murabahaHandler };

    // 1. Maker dispatches $25,000.00 (2500000n >= threshold 2500000n) -> STAGED
    const staged = await dispatchCommand(
      makerCtx,
      "MURABAHA_CONTRACT:EXECUTE",
      { contractRef: "MRB-2026-001", costMinor: "2500000" },
      { idempotencyKey: "mrb-k-01", amountMinor: 2500000n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(staged.status, "AWAITING_APPROVAL");
    assert.equal(domainCommitted, false);
    assert.equal(
      db.read("tenants/default/epochs/ep_test/murabaha_contracts/MRB-2026-001"),
      undefined
    );

    // 2. Maker attempts to self-approve -> SELF_APPROVAL_FORBIDDEN (403)
    await assert.rejects(
      () =>
        approveCommand(makerCtx, staged.commandId, {
          db: db as unknown as Firestore,
          handlers,
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SELF_APPROVAL_FORBIDDEN" &&
        err.httpStatus === 403
    );
    assert.equal(domainCommitted, false);

    // 3. Checker approves -> atomic execution + CommandSource PROCESSED + Audit seq 1 -> 2
    const approved = await approveCommand<{
      contractRef: string;
      executed: boolean;
    }>(checkerCtx, staged.commandId, {
      db: db as unknown as Firestore,
      handlers,
    });
    assert.equal(approved.status, "PROCESSED");
    assert.equal(approved.result.executed, true);
    assert.equal(domainCommitted, true);

    const cmdDoc = db.read(
      `tenants/default/epochs/ep_test/command_sources/${staged.commandId}`
    ) as unknown as CommandSourceDoc;
    assert.equal(cmdDoc.status, "PROCESSED");
    assert.equal(cmdDoc.makerId, "maker_omar");
    assert.equal(cmdDoc.checkerId, "checker_sarah");
    assert.equal(cmdDoc.version, 2);

    // 4. Verify SHA-256 hash chain linkage
    const verification = await verifyAuditHashChain(
      checkerCtx,
      db as unknown as Firestore
    );
    assert.equal(verification.valid, true);
    assert.equal(verification.totalEntries, 2);
    assert.equal(verification.headAuditSeq, 2);
  });

  it("GV-03-03: Signed variance threshold evaluation on TELLER_SHIFT:CLOSE", async () => {
    const config = getDefaultMakerCheckerConfig("TELLER_SHIFT:CLOSE");
    assert.ok(config);
    assert.equal(evaluateRequiresApproval(config, -4999n), false);
    assert.equal(evaluateRequiresApproval(config, -5000n), true);
    assert.equal(evaluateRequiresApproval(config, 7500n), true);
    assert.equal(evaluateRequiresApproval(config, 0n), false);

    // Also test through dispatchCommand directly
    const db = new FakeFirestore();
    const ctx = makeCtx({ actorId: "teller_ali", role: "TELLER" });
    const dummyHandler: TwoPhaseCommandHandler<
      { shiftId: string; varianceMinor: string },
      { closed: boolean }
    > = {
      kind: "TWO_PHASE",
      prepare: async () => ({
        result: { closed: true },
        commit: () => {},
      }),
    };
    const handlers = { "TELLER_SHIFT:CLOSE": dummyHandler };

    const r1 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { shiftId: "S-1", varianceMinor: "-4999" },
      { idempotencyKey: "shift-1", amountMinor: -4999n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(r1.status, "PROCESSED");

    const r2 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { shiftId: "S-2", varianceMinor: "-5000" },
      { idempotencyKey: "shift-2", amountMinor: -5000n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(r2.status, "AWAITING_APPROVAL");

    const r3 = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      { shiftId: "S-3", varianceMinor: "7500" },
      { idempotencyKey: "shift-3", amountMinor: 7500n, assetCode: "USD" },
      { db: db as unknown as Firestore, handlers }
    );
    assert.equal(r3.status, "AWAITING_APPROVAL");
  });

  it("GV-03-04: GL Closure create, enforcement (GL_CLOSURE_VIOLATION), LIFO delete & pointer rollback", async () => {
    const db = new FakeFirestore();
    seedMinimalCoa(db);
    const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

    // Create closure 2026-01-10 (staged because ALWAYS_REQUIRED, then approved)
    const c1 = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:CREATE",
      { officeId: "HO-001", closingDate: "2026-01-10", comments: "Mid-month 1" },
      { idempotencyKey: "glc-1" },
      { db: db as unknown as Firestore }
    );
    assert.equal(c1.status, "AWAITING_APPROVAL");
    await approveCommand(checkerCtx, c1.commandId, {
      db: db as unknown as Firestore,
    });

    // Create closure 2026-01-14 (staged + approved)
    const c2 = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:CREATE",
      { officeId: "HO-001", closingDate: "2026-01-14", comments: "Mid-month 2" },
      { idempotencyKey: "glc-2" },
      { db: db as unknown as Firestore }
    );
    await approveCommand(checkerCtx, c2.commandId, {
      db: db as unknown as Firestore,
    });

    const latestAfter2 = db.read(
      "tenants/default/epochs/ep_test/gl_closures/HO-001__LATEST"
    ) as unknown as GlClosureLatestSentinelDoc;
    assert.equal(latestAfter2.latestClosingDate, "2026-01-14");
    assert.deepEqual(latestAfter2.activeClosureDates, [
      "2026-01-10",
      "2026-01-14",
    ]);

    // Verify posting a manual journal (< $5,000 direct execution) on 2026-01-14 rejects with GL_CLOSURE_VIOLATION (409)
    await assert.rejects(
      () =>
        dispatchCommand(
          makerCtx,
          "JOURNAL:POST_MANUAL",
          {
            officeId: "HO-001",
            effectiveDate: "2026-01-14",
            sourceModule: "MANUAL",
            sourceEntityId: "CLOSED-DATE-TEST",
            description: "Attempt posting into closed period",
            legs: [
              {
                glCode: "1110",
                side: "DR",
                assetCode: "USD",
                amountMinor: "100000",
              },
              {
                glCode: "2110",
                side: "CR",
                assetCode: "USD",
                amountMinor: "100000",
              },
            ],
          },
          { idempotencyKey: "post-closed-date", amountMinor: 100000n, assetCode: "USD" },
          { db: db as unknown as Firestore }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_CLOSURE_VIOLATION" &&
        err.httpStatus === 409
    );

    // Attempt to delete 2026-01-10 (non-latest) -> fails with GL_CLOSURE_NOT_LATEST (409) upon approval
    const badDel = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:DELETE",
      { officeId: "HO-001", closingDate: "2026-01-10" },
      { idempotencyKey: "gld-bad" },
      { db: db as unknown as Firestore }
    );
    await assert.rejects(
      () =>
        approveCommand(checkerCtx, badDel.commandId, {
          db: db as unknown as Firestore,
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "GL_CLOSURE_NOT_LATEST" &&
        err.httpStatus === 409
    );

    // Delete 2026-01-14 -> rolls back HO-001__LATEST to 2026-01-10
    const del14 = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:DELETE",
      { officeId: "HO-001", closingDate: "2026-01-14" },
      { idempotencyKey: "gld-14" },
      { db: db as unknown as Firestore }
    );
    await approveCommand(checkerCtx, del14.commandId, {
      db: db as unknown as Firestore,
    });
    const latestAfterDel14 = db.read(
      "tenants/default/epochs/ep_test/gl_closures/HO-001__LATEST"
    ) as unknown as GlClosureLatestSentinelDoc;
    assert.equal(latestAfterDel14.latestClosingDate, "2026-01-10");
    assert.deepEqual(latestAfterDel14.activeClosureDates, ["2026-01-10"]);

    // Delete 2026-01-10 -> rolls back HO-001__LATEST to null
    const del10 = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:DELETE",
      { officeId: "HO-001", closingDate: "2026-01-10" },
      { idempotencyKey: "gld-10" },
      { db: db as unknown as Firestore }
    );
    await approveCommand(checkerCtx, del10.commandId, {
      db: db as unknown as Firestore,
    });
    const latestAfterDel10 = db.read(
      "tenants/default/epochs/ep_test/gl_closures/HO-001__LATEST"
    ) as unknown as GlClosureLatestSentinelDoc;
    assert.equal(latestAfterDel10.latestClosingDate, null);
    assert.deepEqual(latestAfterDel10.activeClosureDates, []);
  });

  it("GV-03-05: Non-nested 3-step advanceBusinessDay() COB pipeline + mid-COB hook failure recovery", async () => {
    const db = new FakeFirestore();
    seedTenantActiveMeta(db);
    const ctx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

    assert.equal(addCalendarDaysIso("2026-01-15", 1), "2026-01-16");
    assert.equal(addCalendarDaysIso("2026-01-31", 1), "2026-02-01");

    // Verify hooks observe status === "EOD_RUNNING" and run OUTSIDE any Firestore transaction
    const observedStatuses: string[] = [];
    const hook1: EodCobHook = async (cobCtx) => {
      assert.equal(db.transactionDepth, 0);
      const liveMeta = db.read(
        "tenants/default/meta/active"
      ) as unknown as TenantActiveMetaDoc;
      observedStatuses.push(liveMeta.status);
      assert.equal(cobCtx.dayStatus, "EOD_RUNNING");
      return {
        hookName: "murabaha_accrual_mock",
        processedCount: 3,
        skippedCount: 0,
        journalsPosted: 3,
      };
    };
    const hook2: EodCobHook = async () => {
      assert.equal(db.transactionDepth, 0);
      return {
        hookName: "ijarah_accrual_mock",
        processedCount: 2,
        skippedCount: 1,
        journalsPosted: 2,
      };
    };

    const res = await advanceBusinessDay(ctx, {
      db: db as unknown as Firestore,
      hooks: [hook1, hook2],
    });
    assert.deepEqual(observedStatuses, ["EOD_RUNNING"]);
    assert.equal(res.previousBusinessDate, "2026-01-15");
    assert.equal(res.newBusinessDate, "2026-01-16");
    assert.equal(res.newCobDate, "2026-01-15");
    assert.equal(res.newDateEpoch, 2);
    assert.equal(res.hookResults.length, 2);

    const metaAfter = db.read(
      "tenants/default/meta/active"
    ) as unknown as TenantActiveMetaDoc;
    assert.equal(metaAfter.status, "OPEN");
    assert.equal(metaAfter.businessDate, "2026-01-16");
    assert.equal(metaAfter.cobDate, "2026-01-15");
    assert.equal(metaAfter.dateEpoch, 2);

    // Simulate mid-COB hook failure: status must recover to OPEN without advancing date
    const failingHook: EodCobHook = async () => {
      throw new Error("Simulated transient accrual failure");
    };
    await assert.rejects(
      () =>
        advanceBusinessDay(
          { ...ctx, businessDate: "2026-01-16", cobDate: "2026-01-15", dateEpoch: 2 },
          { db: db as unknown as Firestore, hooks: [hook1, failingHook] }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "COB_HOOK_EXECUTION_FAILED" &&
        err.httpStatus === 500
    );

    const metaAfterFailure = db.read(
      "tenants/default/meta/active"
    ) as unknown as TenantActiveMetaDoc;
    assert.equal(metaAfterFailure.status, "OPEN");
    assert.equal(metaAfterFailure.businessDate, "2026-01-16");
    assert.equal(metaAfterFailure.dateEpoch, 2);

    // Audit chain should remain unbroken across ORCHESTRATOR_COMPLETED + FAILED entries
    const verification = await verifyAuditHashChain(
      ctx,
      db as unknown as Firestore
    );
    assert.equal(verification.valid, true);
    assert.equal(verification.totalEntries, 2);
  });

  it("Audit hash-chain tamper detection, rejection flow, and EOD_RUNNING write freeze", async () => {
    const db = new FakeFirestore();
    const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

    // EOD_RUNNING blocks dispatchCommand and approveCommand with BUSINESS_DAY_EOD_LOCKED (409)
    await assert.rejects(
      () =>
        dispatchCommand(
          makeCtx({ dayStatus: "EOD_RUNNING" }),
          "GL_CLOSURE:CREATE",
          { officeId: "HO-001", closingDate: "2026-01-14" },
          { idempotencyKey: "eod-lock-test" },
          { db: db as unknown as Firestore }
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "BUSINESS_DAY_EOD_LOCKED" &&
        err.httpStatus === 409
    );

    // Stage a closure and test rejectCommand validations + valid rejection
    const staged = await dispatchCommand(
      makerCtx,
      "GL_CLOSURE:CREATE",
      { officeId: "HO-001", closingDate: "2026-01-12" },
      { idempotencyKey: "rej-test-1" },
      { db: db as unknown as Firestore }
    );

    await assert.rejects(
      () =>
        rejectCommand(
          checkerCtx,
          staged.commandId,
          "   ",
          db as unknown as Firestore
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "INVALID_REJECTION_REASON"
    );

    await assert.rejects(
      () =>
        rejectCommand(
          makerCtx,
          staged.commandId,
          "Self reject attempt",
          db as unknown as Firestore
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "SELF_APPROVAL_FORBIDDEN"
    );

    const rejected = await rejectCommand(
      checkerCtx,
      staged.commandId,
      "Closing date pending reconciliation",
      db as unknown as Firestore
    );
    assert.equal(rejected.status, "REJECTED");

    const intact = await verifyAuditHashChain(
      checkerCtx,
      db as unknown as Firestore
    );
    assert.equal(intact.valid, true);
    assert.equal(intact.totalEntries, 2);

    // Mutate one audit log entry and verify verifyAuditChainEntries detects tampering
    const logsSnap = await db
      .collection("tenants/default/epochs/ep_test/command_audit_logs")
      .get();
    const entries = logsSnap.docs.map(
      (d) => d.data() as unknown as CommandAuditLogDoc
    );
    const head = db.read(
      "tenants/default/epochs/ep_test/meta/audit_head"
    ) as unknown as AuditHeadDoc;

    const tamperedEntries = structuredClone(entries);
    const seq1 = tamperedEntries.find((e) => e.auditSeq === 1)!;
    seq1.actorId = "tampered_actor";
    const tamperResult = verifyAuditChainEntries(tamperedEntries, head);
    assert.equal(tamperResult.valid, false);
    assert.equal(tamperResult.brokenAtSeq, 1);
  });
});
