import "server-only";
import { randomUUID } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext, TenantActiveMetaDoc } from "@/lib/context";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochDoc,
  getFirebaseAdmin,
  tenantMetaDoc,
} from "@/lib/firebase-admin";
import { runMurabahaCobHook } from "@/modules/contracts/murabaha-lifecycle-ops";
import { buildAuditChainWrites } from "./command-pipeline";
import type {
  CommandSourceDoc,
  EodCobHook,
  EodCobHookResult,
} from "./types";

export const EOD_COB_HOOKS: EodCobHook[] = [
  (ctx) => runMurabahaCobHook(ctx),
  // @SLOT:EOD_COB_HOOKS
];

export function addCalendarDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export interface AdvanceBusinessDayResult {
  commandId: string;
  previousBusinessDate: string;
  newBusinessDate: string;
  newCobDate: string;
  newDateEpoch: number;
  hookResults: EodCobHookResult[];
}

/**
 * Multi-Transaction Direct Orchestrator (BUSINESS_DATE:ADVANCE).
 * Strictly non-nested:
 *   Tx 1 (CAS OPEN -> EOD_RUNNING)
 *   -> Bounded per-contract EOD_COB_HOOKS (outside any Firestore transaction)
 *   -> Tx 2 (CAS EOD_RUNNING -> OPEN + advance date + append hash-chained audit entry).
 * On hook error, runs a recovery transaction reverting status to OPEN without advancing businessDate.
 */
export async function advanceBusinessDay(
  ctx: ExecutionContext,
  depsOverride?: {
    db?: Firestore;
    hooks?: readonly EodCobHook[];
  }
): Promise<AdvanceBusinessDayResult> {
  const db = depsOverride?.db ?? getFirebaseAdmin().db;
  const hooks = depsOverride?.hooks ?? EOD_COB_HOOKS;
  const activeRef = tenantMetaDoc(db, ctx.tenantId, "active");
  const commandId = `CMD-COB-${ctx.businessDate.replace(/-/g, "")}-${randomUUID()
    .slice(0, 8)
    .toUpperCase()}`;

  // --- STEP 1 (Tx 1): Atomic CAS OPEN -> EOD_RUNNING ---
  const lockedMeta = await db.runTransaction(async (tx) => {
    const snap = await tx.get(activeRef);
    if (!snap.exists) {
      throw new BankingError(
        "TENANT_NOT_BOOTSTRAPPED",
        409,
        "Tenant meta/active missing."
      );
    }
    const meta = snap.data() as TenantActiveMetaDoc;
    if (meta.status !== "OPEN") {
      throw new BankingError(
        "BUSINESS_DAY_NOT_OPEN",
        409,
        `Cannot start COB advance: current day status is ${meta.status}.`
      );
    }
    tx.set(
      activeRef,
      {
        status: "EOD_RUNNING",
        version: meta.version + 1,
        updatedAtIso: new Date().toISOString(),
      },
      { merge: true }
    );
    return meta;
  });

  const hookResults: EodCobHookResult[] = [];
  const cobExecutionCtx: ExecutionContext = {
    ...ctx,
    businessDate: lockedMeta.businessDate,
    cobDate: lockedMeta.cobDate,
    dayStatus: "EOD_RUNNING",
  };

  // --- STEP 2 (Between Transactions — Non-Nested): Execute Bounded Idempotent Hooks ---
  try {
    for (const hook of hooks) {
      const res = await hook(cobExecutionCtx);
      hookResults.push(res);
    }
  } catch (hookError: unknown) {
    const errorMessage =
      hookError instanceof Error
        ? hookError.message
        : "EOD COB hook failed; business day lock released.";

    // Recovery Transaction: Release EOD_RUNNING lock without advancing businessDate and record FAILED audit entry
    const auditHeadRef = epochDoc(
      db,
      ctx.tenantId,
      ctx.epochId,
      "meta",
      "audit_head"
    );
    const failedPayloadJson = canonicalizeJson({
      previousBusinessDate: lockedMeta.businessDate,
      errorMessage,
      completedHooks: hookResults,
    });
    const failedPayloadSha256 = sha256Hex(failedPayloadJson);

    await db.runTransaction(async (tx) => {
      const [snap, auditHeadSnap] = await tx.getAll(activeRef, auditHeadRef);
      if (
        snap.exists &&
        (snap.data() as TenantActiveMetaDoc).status === "EOD_RUNNING"
      ) {
        const cur = snap.data() as TenantActiveMetaDoc;
        tx.set(
          activeRef,
          {
            status: "OPEN",
            version: cur.version + 1,
            updatedAtIso: new Date().toISOString(),
          },
          { merge: true }
        );
      }

      const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
        commandId,
        commandKey: "BUSINESS_DATE:ADVANCE",
        eventType: "FAILED",
        actorId: ctx.actorId,
        makerId: ctx.actorId,
        checkerId: null,
        officeId: ctx.officeId,
        businessDate: lockedMeta.businessDate,
        payloadSha256: failedPayloadSha256,
      });
      tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
      tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
    });

    throw new BankingError("COB_HOOK_EXECUTION_FAILED", 500, errorMessage);
  }

  // --- STEP 3 (Tx 2): Atomic CAS EOD_RUNNING -> OPEN, Advance Date & Append Audit Chain ---
  const newBusinessDate = addCalendarDaysIso(lockedMeta.businessDate, 1);
  const newCobDate = lockedMeta.businessDate;
  const newDateEpoch = lockedMeta.dateEpoch + 1;
  const auditHeadRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "meta",
    "audit_head"
  );
  const commandRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "command_sources",
    commandId
  );

  const payloadJson = canonicalizeJson({
    previousBusinessDate: lockedMeta.businessDate,
    newBusinessDate,
    newCobDate,
    newDateEpoch,
    hookResults,
  });
  const payloadSha256 = sha256Hex(payloadJson);

  await db.runTransaction(async (tx) => {
    const [activeSnap, auditHeadSnap] = await tx.getAll(
      activeRef,
      auditHeadRef
    );
    if (!activeSnap.exists) {
      throw new BankingError(
        "TENANT_NOT_BOOTSTRAPPED",
        409,
        "Tenant meta/active missing during COB completion."
      );
    }
    const current = activeSnap.data() as TenantActiveMetaDoc;
    if (current.status !== "EOD_RUNNING") {
      throw new BankingError(
        "EOD_NOT_RUNNING",
        409,
        "Expected EOD_RUNNING status during COB completion."
      );
    }

    const nowIso = new Date().toISOString();
    tx.set(
      activeRef,
      {
        businessDate: newBusinessDate,
        cobDate: newCobDate,
        dateEpoch: newDateEpoch,
        status: "OPEN",
        version: current.version + 1,
        updatedAtIso: nowIso,
      },
      { merge: true }
    );

    const cmdDoc: CommandSourceDoc = {
      commandId,
      idempotencyKey: `COB-ADVANCE-${lockedMeta.businessDate}-${lockedMeta.dateEpoch}`,
      commandKey: "BUSINESS_DATE:ADVANCE",
      payloadJson,
      payloadSha256,
      makerId: ctx.actorId,
      checkerId: null,
      status: "PROCESSED",
      businessDate: lockedMeta.businessDate,
      officeId: ctx.officeId,
      tenantId: ctx.tenantId,
      amountMinor: null,
      assetCode: null,
      expectedVersion: null,
      resultBodyJson: payloadJson,
      rejectionReason: null,
      errorCode: null,
      errorMessage: null,
      submittedAtIso: nowIso,
      resolvedAtIso: nowIso,
      version: 1,
    };

    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey: "BUSINESS_DATE:ADVANCE",
      eventType: "ORCHESTRATOR_COMPLETED",
      actorId: ctx.actorId,
      makerId: ctx.actorId,
      checkerId: null,
      officeId: ctx.officeId,
      businessDate: newBusinessDate,
      payloadSha256,
    });

    tx.set(commandRef, cmdDoc);
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
  });

  return {
    commandId,
    previousBusinessDate: lockedMeta.businessDate,
    newBusinessDate,
    newCobDate,
    newDateEpoch,
    hookResults,
  };
}
