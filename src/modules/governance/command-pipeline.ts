import "server-only";
import { randomUUID } from "node:crypto";
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDoc,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import { serializeBigInts } from "@/lib/money";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { getDefaultMakerCheckerConfig } from "./maker-checker-config";
import type {
  AuditChainVerificationResult,
  AuditHeadDoc,
  CommandAuditLogDoc,
  CommandSourceDoc,
  DispatchCommandOptions,
  DispatchCommandResult,
  IdempotencyClaimDoc,
  MakerCheckerConfigDoc,
  TwoPhaseCommandHandler,
} from "./types";

/**
 * Pure SHA-256 hash material computation used by both append and verification.
 */
export function computeAuditEntryHash(params: {
  auditSeq: number;
  commandId: string;
  commandKey: string;
  eventType: CommandAuditLogDoc["eventType"];
  actorId: string;
  businessDate: string;
  payloadSha256: string;
  prevHash: string;
}): string {
  const hashMaterial = canonicalizeJson({
    auditSeq: params.auditSeq,
    commandId: params.commandId,
    commandKey: params.commandKey,
    eventType: params.eventType,
    actorId: params.actorId,
    businessDate: params.businessDate,
    payloadSha256: params.payloadSha256,
    prevHash: params.prevHash,
  });
  return sha256Hex(hashMaterial);
}

/**
 * O(1) Hash-Chained Audit Log Appender.
 * Computes the next sequential link from meta/audit_head without scanning command_audit_logs.
 */
export function buildAuditChainWrites(
  db: Firestore,
  ctx: ExecutionContext,
  auditHeadSnap: DocumentSnapshot,
  entry: Omit<
    CommandAuditLogDoc,
    "auditSeq" | "auditId" | "prevHash" | "entryHash" | "timestampIso"
  >
): {
  auditLogRef: DocumentReference;
  auditLogDoc: CommandAuditLogDoc;
  auditHeadRef: DocumentReference;
  auditHeadDoc: AuditHeadDoc;
} {
  const headData: AuditHeadDoc = auditHeadSnap.exists
    ? (auditHeadSnap.data() as AuditHeadDoc)
    : { lastAuditSeq: 0, lastEntryHash: "GENESIS", updatedAtIso: "" };

  const nextSeq = headData.lastAuditSeq + 1;
  const prevHash = headData.lastEntryHash;
  const auditId = randomUUID().slice(0, 8).toUpperCase();
  const timestampIso = new Date().toISOString();

  const entryHash = computeAuditEntryHash({
    auditSeq: nextSeq,
    commandId: entry.commandId,
    commandKey: entry.commandKey,
    eventType: entry.eventType,
    actorId: entry.actorId,
    businessDate: entry.businessDate,
    payloadSha256: entry.payloadSha256,
    prevHash,
  });

  const paddedSeq = String(nextSeq).padStart(10, "0");
  const auditLogRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "command_audit_logs",
    `${paddedSeq}_${auditId}`
  );
  const auditHeadRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "meta",
    "audit_head"
  );

  const auditLogDoc: CommandAuditLogDoc = {
    auditSeq: nextSeq,
    auditId,
    ...entry,
    prevHash,
    entryHash,
    timestampIso,
  };

  const auditHeadDoc: AuditHeadDoc = {
    lastAuditSeq: nextSeq,
    lastEntryHash: entryHash,
    updatedAtIso: timestampIso,
  };

  return { auditLogRef, auditLogDoc, auditHeadRef, auditHeadDoc };
}

/**
 * Evaluates whether a command requires 4-eyes Maker-Checker staging.
 * Handles signed amounts (e.g., TELLER_SHIFT:CLOSE varianceMinor) via |amountMinor| >= thresholdMinor.
 */
export function evaluateRequiresApproval(
  config: MakerCheckerConfigDoc | null,
  amountMinor: bigint | undefined
): boolean {
  if (!config || config.policyMode === "DISABLED") return false;
  if (config.policyMode === "ALWAYS_REQUIRED") return true;
  const threshold = BigInt(config.thresholdMinor);
  const evalAmt =
    amountMinor === undefined
      ? 0n
      : amountMinor < 0n
        ? -amountMinor
        : amountMinor;
  return evalAmt >= threshold;
}

/**
 * Primary Command Pipeline entry point for all SINGLE_TX_HANDLER domain mutations.
 * Enforces EOD lock, idempotency replay vs payload-mismatch collision, Maker-Checker staging,
 * single-transaction domain prepare -> commit, and O(1) SHA-256 hash-chained audit logging.
 */
export async function dispatchCommand<TPayload, TResult>(
  ctx: ExecutionContext,
  commandKey: string,
  payload: TPayload,
  opts: DispatchCommandOptions,
  depsOverride?: {
    db?: Firestore;
    handlers?: Record<string, TwoPhaseCommandHandler<any, any>>;
  }
): Promise<DispatchCommandResult<TResult>> {
  if (
    ctx.dayStatus === "EOD_RUNNING" &&
    commandKey !== "BUSINESS_DATE:ADVANCE"
  ) {
    throw new BankingError(
      "BUSINESS_DAY_EOD_LOCKED",
      409,
      "Cannot dispatch domain commands while End-of-Day COB pipeline is running."
    );
  }
  if (!opts.idempotencyKey || opts.idempotencyKey.trim().length === 0) {
    throw new BankingError(
      "MISSING_IDEMPOTENCY_KEY",
      400,
      "Command dispatch requires a non-empty idempotencyKey."
    );
  }

  const registry = depsOverride?.handlers ?? COMMAND_HANDLERS;
  const registered = registry[commandKey];
  if (!registered) {
    throw new BankingError(
      "UNKNOWN_COMMAND_KEY",
      400,
      `No command handler registered for "${commandKey}".`
    );
  }
  if ("kind" in registered && registered.kind === "DIRECT_ORCHESTRATOR") {
    throw new BankingError(
      "USE_DIRECT_ORCHESTRATOR",
      400,
      `Command ${commandKey} is a multi-transaction orchestrator and must be invoked via its dedicated orchestrator entry point.`
    );
  }
  const handler = registered as TwoPhaseCommandHandler<TPayload, TResult>;

  const db = depsOverride?.db ?? getFirebaseAdmin().db;
  const payloadJson = canonicalizeJson(payload);
  const payloadSha256 = sha256Hex(payloadJson);
  const claimKey = sha256Hex(
    `${commandKey}::${ctx.officeId}::${opts.idempotencyKey}`
  );

  const claimRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "idempotency_claims",
    claimKey
  );
  const configRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "maker_checker_configs",
    commandKey
  );
  const auditHeadRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "meta",
    "audit_head"
  );

  return db.runTransaction(async (tx) => {
    // --- PHASE 1: READ CLAIM, POLICY CONFIG, AND AUDIT HEAD ---
    const [claimSnap, configSnap, auditHeadSnap] = await tx.getAll(
      claimRef,
      configRef,
      auditHeadRef
    );

    if (claimSnap.exists) {
      const existingClaim = claimSnap.data() as IdempotencyClaimDoc;
      if (existingClaim.requestSha256 !== payloadSha256) {
        throw new BankingError(
          "IDEMPOTENCY_PAYLOAD_MISMATCH",
          409,
          `Idempotency key "${opts.idempotencyKey}" for ${commandKey} was already used with a different payload.`
        );
      }
      if (existingClaim.state === "PROCESSING") {
        throw new BankingError(
          "IDEMPOTENCY_IN_PROGRESS",
          409,
          `Command ${existingClaim.commandId} is currently executing.`
        );
      }
      if (
        existingClaim.state === "COMPLETED" &&
        existingClaim.responseBodyJson
      ) {
        const parsed = JSON.parse(
          existingClaim.responseBodyJson
        ) as DispatchCommandResult<TResult>;
        return { ...parsed, idempotentReplay: true };
      }
    }

    const config: MakerCheckerConfigDoc | null = configSnap.exists
      ? (configSnap.data() as MakerCheckerConfigDoc)
      : getDefaultMakerCheckerConfig(commandKey);

    if (config?.executionMode === "MULTI_TX_ORCHESTRATOR") {
      throw new BankingError(
        "USE_DIRECT_ORCHESTRATOR",
        400,
        `Command ${commandKey} is a multi-transaction orchestrator and must be invoked via its dedicated orchestrator entry point.`
      );
    }

    const requiresApproval = evaluateRequiresApproval(config, opts.amountMinor);
    const commandId = `CMD-${ctx.businessDate.replace(/-/g, "")}-${randomUUID()
      .slice(0, 8)
      .toUpperCase()}`;
    const commandRef = epochDoc(
      db,
      ctx.tenantId,
      ctx.epochId,
      "command_sources",
      commandId
    );
    const nowIso = new Date().toISOString();

    if (requiresApproval) {
      // --- STAGE FOR 4-EYES APPROVAL (ZERO DOMAIN WRITES) ---
      const responsePayload: DispatchCommandResult<TResult> = {
        commandId,
        status: "AWAITING_APPROVAL",
        idempotentReplay: false,
      };
      const responseBodyJson = JSON.stringify(responsePayload);

      const cmdDoc: CommandSourceDoc = {
        commandId,
        idempotencyKey: opts.idempotencyKey,
        commandKey,
        payloadJson,
        payloadSha256,
        makerId: ctx.actorId,
        checkerId: null,
        status: "AWAITING_APPROVAL",
        businessDate: ctx.businessDate,
        officeId: ctx.officeId,
        tenantId: ctx.tenantId,
        amountMinor:
          opts.amountMinor !== undefined ? opts.amountMinor.toString(10) : null,
        assetCode: opts.assetCode ?? null,
        expectedVersion: opts.expectedVersion ?? null,
        resultBodyJson: null,
        rejectionReason: null,
        errorCode: null,
        errorMessage: null,
        submittedAtIso: nowIso,
        resolvedAtIso: null,
        version: 1,
      };

      const claimDoc: IdempotencyClaimDoc = {
        claimKey,
        idempotencyKey: opts.idempotencyKey,
        commandKey,
        officeId: ctx.officeId,
        requestSha256: payloadSha256,
        state: "COMPLETED",
        commandId,
        responseStatus: 202,
        responseBodyJson,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };

      const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
        commandId,
        commandKey,
        eventType: "STAGED_FOR_APPROVAL",
        actorId: ctx.actorId,
        makerId: ctx.actorId,
        checkerId: null,
        officeId: ctx.officeId,
        businessDate: ctx.businessDate,
        payloadSha256,
      });

      tx.set(commandRef, cmdDoc);
      tx.set(claimRef, claimDoc);
      tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
      tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
      return responsePayload;
    }

    // --- DIRECT SINGLE-TX EXECUTION (PHASE 1/2 PREPARE -> PHASE 3 COMMIT) ---
    const prepared = await handler.prepare(tx, ctx, payload, commandId, db);
    const serializedResult = serializeBigInts(prepared.result) as TResult;
    const responsePayload: DispatchCommandResult<TResult> = {
      commandId,
      status: "PROCESSED",
      idempotentReplay: false,
      result: serializedResult,
    };
    const responseBodyJson = JSON.stringify(responsePayload);

    const cmdDoc: CommandSourceDoc = {
      commandId,
      idempotencyKey: opts.idempotencyKey,
      commandKey,
      payloadJson,
      payloadSha256,
      makerId: ctx.actorId,
      checkerId: null,
      status: "PROCESSED",
      businessDate: ctx.businessDate,
      officeId: ctx.officeId,
      tenantId: ctx.tenantId,
      amountMinor:
        opts.amountMinor !== undefined ? opts.amountMinor.toString(10) : null,
      assetCode: opts.assetCode ?? null,
      expectedVersion: opts.expectedVersion ?? null,
      resultBodyJson: JSON.stringify(serializedResult),
      rejectionReason: null,
      errorCode: null,
      errorMessage: null,
      submittedAtIso: nowIso,
      resolvedAtIso: nowIso,
      version: 1,
    };

    const claimDoc: IdempotencyClaimDoc = {
      claimKey,
      idempotencyKey: opts.idempotencyKey,
      commandKey,
      officeId: ctx.officeId,
      requestSha256: payloadSha256,
      state: "COMPLETED",
      commandId,
      responseStatus: 200,
      responseBodyJson,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey,
      eventType: "DIRECT_EXECUTED",
      actorId: ctx.actorId,
      makerId: ctx.actorId,
      checkerId: null,
      officeId: ctx.officeId,
      businessDate: ctx.businessDate,
      payloadSha256,
    });

    // --- PHASE 3: WRITES ONLY ---
    prepared.commit(tx);
    tx.set(commandRef, cmdDoc);
    tx.set(claimRef, claimDoc);
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
    return responsePayload;
  });
}

/**
 * Approves a staged AWAITING_APPROVAL command and atomically executes its TwoPhaseCommandHandler
 * inside ONE Firestore transaction. Enforces strict 4-eyes separation (ZERO super-user bypass).
 */
export async function approveCommand<TResult = unknown>(
  ctx: ExecutionContext,
  commandId: string,
  depsOverride?: {
    db?: Firestore;
    handlers?: Record<string, TwoPhaseCommandHandler<any, any>>;
  }
): Promise<{ commandId: string; status: "PROCESSED"; result: TResult }> {
  if (ctx.dayStatus === "EOD_RUNNING") {
    throw new BankingError(
      "BUSINESS_DAY_EOD_LOCKED",
      409,
      "Cannot approve commands while EOD COB is running."
    );
  }

  const db = depsOverride?.db ?? getFirebaseAdmin().db;
  const registry = depsOverride?.handlers ?? COMMAND_HANDLERS;
  const commandRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "command_sources",
    commandId
  );
  const auditHeadRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "meta",
    "audit_head"
  );

  return db.runTransaction(async (tx) => {
    const [cmdSnap, auditHeadSnap] = await tx.getAll(commandRef, auditHeadRef);
    if (!cmdSnap.exists) {
      throw new BankingError(
        "COMMAND_NOT_FOUND",
        404,
        `Command ${commandId} not found.`
      );
    }

    const cmd = cmdSnap.data() as CommandSourceDoc;
    if (cmd.status !== "AWAITING_APPROVAL") {
      throw new BankingError(
        "COMMAND_NOT_AWAITING_APPROVAL",
        409,
        `Command ${commandId} has status ${cmd.status} and cannot be approved.`
      );
    }

    // STRICT 4-EYES RULE: ZERO SUPER-USER BYPASS
    if (cmd.makerId === ctx.actorId) {
      throw new BankingError(
        "SELF_APPROVAL_FORBIDDEN",
        403,
        `Actor ${ctx.actorId} cannot approve command ${commandId} that they submitted (4-eyes violation).`
      );
    }

    const registered = registry[cmd.commandKey];
    if (!registered) {
      throw new BankingError(
        "UNKNOWN_COMMAND_KEY",
        400,
        `Handler missing for ${cmd.commandKey}.`
      );
    }
    if ("kind" in registered && registered.kind === "DIRECT_ORCHESTRATOR") {
      throw new BankingError(
        "USE_DIRECT_ORCHESTRATOR",
        400,
        `Command ${cmd.commandKey} is a multi-transaction orchestrator.`
      );
    }
    const handler = registered as TwoPhaseCommandHandler<unknown, TResult>;

    const parsedPayload = JSON.parse(cmd.payloadJson) as unknown;
    // Execute using the command's original officeId so cross-office checker approval hits the exact target office
    const execCtx: ExecutionContext = {
      ...ctx,
      officeId: cmd.officeId,
    };

    const prepared = await handler.prepare(
      tx,
      execCtx,
      parsedPayload,
      commandId,
      db
    );
    const serializedResult = serializeBigInts(prepared.result) as TResult;
    const nowIso = new Date().toISOString();

    const auditWrites = buildAuditChainWrites(db, execCtx, auditHeadSnap, {
      commandId,
      commandKey: cmd.commandKey,
      eventType: "APPROVED_AND_EXECUTED",
      actorId: ctx.actorId,
      makerId: cmd.makerId,
      checkerId: ctx.actorId,
      officeId: cmd.officeId,
      businessDate: ctx.businessDate,
      payloadSha256: cmd.payloadSha256,
    });

    // --- PHASE 3: WRITES ONLY ---
    prepared.commit(tx);
    tx.set(
      commandRef,
      {
        status: "PROCESSED",
        checkerId: ctx.actorId,
        resultBodyJson: JSON.stringify(serializedResult),
        resolvedAtIso: nowIso,
        version: cmd.version + 1,
      },
      { merge: true }
    );
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);

    return { commandId, status: "PROCESSED", result: serializedResult };
  });
}

/**
 * Rejects a staged AWAITING_APPROVAL command with strict 4-eyes separation and hash-chained audit entry.
 */
export async function rejectCommand(
  ctx: ExecutionContext,
  commandId: string,
  reason: string,
  dbOverride?: Firestore
): Promise<{ commandId: string; status: "REJECTED" }> {
  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0 || trimmedReason.length > 500) {
    throw new BankingError(
      "INVALID_REJECTION_REASON",
      400,
      "Rejection reason must be 1 to 500 characters."
    );
  }

  const db = dbOverride ?? getFirebaseAdmin().db;
  const commandRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "command_sources",
    commandId
  );
  const auditHeadRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "meta",
    "audit_head"
  );

  return db.runTransaction(async (tx) => {
    const [cmdSnap, auditHeadSnap] = await tx.getAll(commandRef, auditHeadRef);
    if (!cmdSnap.exists) {
      throw new BankingError(
        "COMMAND_NOT_FOUND",
        404,
        `Command ${commandId} not found.`
      );
    }
    const cmd = cmdSnap.data() as CommandSourceDoc;
    if (cmd.status !== "AWAITING_APPROVAL") {
      throw new BankingError(
        "COMMAND_NOT_AWAITING_APPROVAL",
        409,
        `Command ${commandId} is not awaiting approval.`
      );
    }
    if (cmd.makerId === ctx.actorId) {
      throw new BankingError(
        "SELF_APPROVAL_FORBIDDEN",
        403,
        `Maker ${ctx.actorId} cannot reject their own command via checker action.`
      );
    }

    const nowIso = new Date().toISOString();
    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey: cmd.commandKey,
      eventType: "REJECTED",
      actorId: ctx.actorId,
      makerId: cmd.makerId,
      checkerId: ctx.actorId,
      officeId: cmd.officeId,
      businessDate: ctx.businessDate,
      payloadSha256: cmd.payloadSha256,
    });

    tx.set(
      commandRef,
      {
        status: "REJECTED",
        checkerId: ctx.actorId,
        rejectionReason: trimmedReason,
        resolvedAtIso: nowIso,
        version: cmd.version + 1,
      },
      { merge: true }
    );
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);

    return { commandId, status: "REJECTED" };
  });
}

/**
 * Pure audit hash-chain verifier (recomputes every SHA-256 link from GENESIS to audit_head).
 */
export function verifyAuditChainEntries(
  entries: readonly CommandAuditLogDoc[],
  head: AuditHeadDoc | null
): AuditChainVerificationResult {
  const checkedAtIso = new Date().toISOString();
  const sorted = [...entries].sort((a, b) => a.auditSeq - b.auditSeq);

  if (sorted.length === 0) {
    const headSeq = head?.lastAuditSeq ?? 0;
    const headHash = head?.lastEntryHash ?? "GENESIS";
    const valid = headSeq === 0 && headHash === "GENESIS";
    return {
      valid,
      totalEntries: 0,
      headAuditSeq: headSeq,
      headEntryHash: headHash,
      checkedAtIso,
      brokenAtSeq: valid ? null : 0,
      brokenReason: valid
        ? null
        : `Audit head mismatch: expected seq 0 / GENESIS, got seq ${headSeq} / ${headHash}.`,
    };
  }

  let expectedPrevHash = "GENESIS";
  let expectedSeq = 1;

  for (const log of sorted) {
    if (log.auditSeq !== expectedSeq) {
      return {
        valid: false,
        totalEntries: sorted.length,
        headAuditSeq: head?.lastAuditSeq ?? 0,
        headEntryHash: head?.lastEntryHash ?? "GENESIS",
        checkedAtIso,
        brokenAtSeq: log.auditSeq,
        brokenReason: `Sequence gap detected: expected auditSeq ${expectedSeq}, found ${log.auditSeq}.`,
      };
    }
    if (log.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        totalEntries: sorted.length,
        headAuditSeq: head?.lastAuditSeq ?? 0,
        headEntryHash: head?.lastEntryHash ?? "GENESIS",
        checkedAtIso,
        brokenAtSeq: log.auditSeq,
        brokenReason: `Broken prevHash link at auditSeq ${log.auditSeq}: expected ${expectedPrevHash.slice(0, 12)}, got ${log.prevHash.slice(0, 12)}.`,
      };
    }
    const recomputed = computeAuditEntryHash({
      auditSeq: log.auditSeq,
      commandId: log.commandId,
      commandKey: log.commandKey,
      eventType: log.eventType,
      actorId: log.actorId,
      businessDate: log.businessDate,
      payloadSha256: log.payloadSha256,
      prevHash: log.prevHash,
    });
    if (recomputed !== log.entryHash) {
      return {
        valid: false,
        totalEntries: sorted.length,
        headAuditSeq: head?.lastAuditSeq ?? 0,
        headEntryHash: head?.lastEntryHash ?? "GENESIS",
        checkedAtIso,
        brokenAtSeq: log.auditSeq,
        brokenReason: `Tampered SHA-256 hash at auditSeq ${log.auditSeq}: expected ${recomputed.slice(0, 12)}, stored ${log.entryHash.slice(0, 12)}.`,
      };
    }

    expectedPrevHash = log.entryHash;
    expectedSeq += 1;
  }

  const lastLog = sorted[sorted.length - 1];
  if (
    !head ||
    head.lastAuditSeq !== lastLog.auditSeq ||
    head.lastEntryHash !== lastLog.entryHash
  ) {
    return {
      valid: false,
      totalEntries: sorted.length,
      headAuditSeq: head?.lastAuditSeq ?? 0,
      headEntryHash: head?.lastEntryHash ?? "GENESIS",
      checkedAtIso,
      brokenAtSeq: lastLog.auditSeq,
      brokenReason: `Audit head sentinel out of sync with final log entry #${lastLog.auditSeq}.`,
    };
  }

  return {
    valid: true,
    totalEntries: sorted.length,
    headAuditSeq: head.lastAuditSeq,
    headEntryHash: head.lastEntryHash,
    checkedAtIso,
    brokenAtSeq: null,
    brokenReason: null,
  };
}

/**
 * Recomputes every SHA-256 link in command_audit_logs and compares against meta/audit_head.
 */
export async function verifyAuditHashChain(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<AuditChainVerificationResult> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const [logsSnap, headSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "command_audit_logs").get(),
    epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head").get(),
  ]);

  const entries = logsSnap.docs.map((d) => d.data() as CommandAuditLogDoc);
  const head = headSnap.exists ? (headSnap.data() as AuditHeadDoc) : null;
  return verifyAuditChainEntries(entries, head);
}

/**
 * Lists CommandSource records in the active epoch (sorted newest-first in TS; zero composite indexes).
 */
export async function listCommandSources(
  ctx: ExecutionContext,
  options?: { status?: CommandSourceDoc["status"]; limit?: number }
): Promise<CommandSourceDoc[]> {
  const { db } = getFirebaseAdmin();
  const colRef = epochColFromCtx(db, ctx, "command_sources");
  const snap = options?.status
    ? await colRef.where("status", "==", options.status).get()
    : await colRef.get();

  const items = snap.docs.map((d) => d.data() as CommandSourceDoc);
  items.sort((a, b) => {
    const t = b.submittedAtIso.localeCompare(a.submittedAtIso);
    if (t !== 0) return t;
    return b.commandId.localeCompare(a.commandId);
  });

  if (options?.limit && options.limit > 0) {
    return items.slice(0, options.limit);
  }
  return items;
}

/**
 * Lists append-only CommandAuditLog entries in descending auditSeq order.
 */
export async function listCommandAuditLogs(
  ctx: ExecutionContext,
  limit = 100
): Promise<CommandAuditLogDoc[]> {
  const { db } = getFirebaseAdmin();
  const snap = await epochColFromCtx(db, ctx, "command_audit_logs").get();
  const logs = snap.docs.map((d) => d.data() as CommandAuditLogDoc);
  logs.sort((a, b) => b.auditSeq - a.auditSeq);
  return limit > 0 ? logs.slice(0, limit) : logs;
}

/**
 * Single-scan loader for Governance workbench: reads command_audit_logs + meta/audit_head ONCE
 * to produce both the descending audit log view and full SHA-256 chain verification.
 */
export async function loadAuditLogsAndVerifyChain(
  ctx: ExecutionContext,
  limit = 150,
  dbOverride?: Firestore
): Promise<{
  auditLogs: CommandAuditLogDoc[];
  auditVerification: AuditChainVerificationResult;
}> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const [logsSnap, headSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "command_audit_logs").get(),
    epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head").get(),
  ]);

  const entries = logsSnap.docs.map((d) => d.data() as CommandAuditLogDoc);
  const head = headSnap.exists ? (headSnap.data() as AuditHeadDoc) : null;
  const auditVerification = verifyAuditChainEntries(entries, head);

  const sortedDesc = [...entries].sort((a, b) => b.auditSeq - a.auditSeq);
  const auditLogs = limit > 0 ? sortedDesc.slice(0, limit) : sortedDesc;

  return { auditLogs, auditVerification };
}
