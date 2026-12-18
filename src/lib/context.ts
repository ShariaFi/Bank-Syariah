import "server-only";
import { cache } from "react";
import { randomUUID } from "node:crypto";
import {
  getFirebaseAdmin,
  epochCol,
  tenantMetaDoc,
  type FirebaseHealthResponseOk,
} from "./firebase-admin";
import { getDemoActorSession, type DemoActorId, type DemoActorRole } from "./auth";
import { BankingError, ErrorCode } from "./errors";
import type {
  BusinessDayStatus,
  CoreInspectorSnapshotDto,
} from "./registry/app-registry";

export type EpochLifecycleStatus = "ACTIVE" | "ARCHIVED";
export type { BusinessDayStatus };

/**
 * Firestore Document: tenants/{tenantId}/meta/active
 * NEVER stores actorId or officeId (those are strictly per-request from cookies).
 */
export interface TenantActiveMetaDoc {
  tenantId: string;
  activeEpochId: string;
  activeEpochSeq: number;
  businessDate: string;
  cobDate: string;
  dateEpoch: number;
  status: BusinessDayStatus;
  allowNeutralComparisonMode: boolean;
  version: number;
  updatedAtIso: string;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}
 * Registry metadata for each isolated epoch namespace.
 */
export interface EpochRegistryDoc {
  epochId: string;
  epochSeq: number;
  status: EpochLifecycleStatus;
  createdAtIso: string;
  archivedAtIso: string | null;
  createdByActorId: string;
  seedVersion: string;
}

/**
 * Runtime ExecutionContext passed into every src/modules/** function.
 * Merges tenant-global meta/active with per-request cookie-derived ActorSession.
 */
export interface ExecutionContext {
  readonly tenantId: string;
  readonly epochId: string;
  readonly epochSeq: number;
  readonly businessDate: string;
  readonly cobDate: string;
  readonly dateEpoch: number;
  readonly dayStatus: BusinessDayStatus;
  readonly allowNeutralComparisonMode: boolean;
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly officeId: string;
  readonly requestId: string;
  readonly nowIso: string;
  readonly idempotencyKey?: string;
}

export const DEFAULT_TENANT_ID = "default";
export const BOOTSTRAP_BUSINESS_DATE = "2026-01-15";
export const BOOTSTRAP_COB_DATE = "2026-01-14";

function formatEpochId(seq: number): string {
  return `ep_${String(seq).padStart(3, "0")}`;
}

export async function ensureActiveMetaBootstrapped(
  tenantId: string = DEFAULT_TENANT_ID
): Promise<TenantActiveMetaDoc> {
  const { db } = getFirebaseAdmin();
  const activeRef = tenantMetaDoc(db, tenantId, "active");

  const existing = await activeRef.get();
  if (existing.exists) {
    return existing.data() as TenantActiveMetaDoc;
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(activeRef);
    if (snap.exists) {
      return snap.data() as TenantActiveMetaDoc;
    }

    const nowIso = new Date().toISOString();
    const initialMeta: TenantActiveMetaDoc = {
      tenantId,
      activeEpochId: "ep_001",
      activeEpochSeq: 1,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      cobDate: BOOTSTRAP_COB_DATE,
      dateEpoch: 1,
      status: "OPEN",
      allowNeutralComparisonMode: false,
      version: 1,
      updatedAtIso: nowIso,
    };

    const epochRef = db.doc(`tenants/${tenantId}/epochs/ep_001`);
    const epochDocData: EpochRegistryDoc = {
      epochId: "ep_001",
      epochSeq: 1,
      status: "ACTIVE",
      createdAtIso: nowIso,
      archivedAtIso: null,
      createdByActorId: "system_bootstrap",
      seedVersion: "v3.0.0",
    };

    tx.set(activeRef, initialMeta);
    tx.set(epochRef, epochDocData);
    return initialMeta;
  });
}

export async function getExecutionContext(
  tenantId: string = DEFAULT_TENANT_ID,
  idempotencyKey?: string
): Promise<ExecutionContext> {
  const [meta, session] = await Promise.all([
    ensureActiveMetaBootstrapped(tenantId),
    getDemoActorSession(),
  ]);

  return {
    tenantId: meta.tenantId,
    epochId: meta.activeEpochId,
    epochSeq: meta.activeEpochSeq,
    businessDate: meta.businessDate,
    cobDate: meta.cobDate,
    dateEpoch: meta.dateEpoch,
    dayStatus: meta.status,
    allowNeutralComparisonMode: meta.allowNeutralComparisonMode,
    actorId: session.actorId,
    role: session.role,
    officeId: session.officeId,
    requestId: randomUUID(),
    nowIso: new Date().toISOString(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

/**
 * Non-destructive Demo Epoch Rotation:
 * Archives current epoch (retaining 100% of its audit history), creates ep_{N+1},
 * resets businessDate/cobDate/dateEpoch, and updates meta/active atomically.
 */
export async function rotateDemoEpoch(
  tenantId: string = DEFAULT_TENANT_ID
): Promise<{
  previousEpochId: string;
  newEpochId: string;
  businessDate: string;
  cobDate: string;
  dateEpoch: number;
  version: number;
}> {
  const { db } = getFirebaseAdmin();
  const session = await getDemoActorSession();
  const activeRef = tenantMetaDoc(db, tenantId, "active");

  return db.runTransaction(async (tx) => {
    const activeSnap = await tx.get(activeRef);
    if (!activeSnap.exists) {
      throw new BankingError(
        ErrorCode.TENANT_NOT_BOOTSTRAPPED,
        409,
        "Cannot rotate before initial epoch bootstrap."
      );
    }

    const current = activeSnap.data() as TenantActiveMetaDoc;
    if (current.status === "EOD_RUNNING") {
      throw new BankingError(
        ErrorCode.EOD_IN_PROGRESS_ROTATION_BLOCKED,
        409,
        "Cannot rotate demo epoch while End-of-Day COB pipeline is running."
      );
    }

    const nowIso = new Date().toISOString();
    const nextSeq = current.activeEpochSeq + 1;
    const nextEpochId = formatEpochId(nextSeq);

    const oldEpochRef = db.doc(
      `tenants/${tenantId}/epochs/${current.activeEpochId}`
    );
    const newEpochRef = db.doc(`tenants/${tenantId}/epochs/${nextEpochId}`);

    tx.set(
      oldEpochRef,
      { status: "ARCHIVED", archivedAtIso: nowIso },
      { merge: true }
    );

    const newEpochDoc: EpochRegistryDoc = {
      epochId: nextEpochId,
      epochSeq: nextSeq,
      status: "ACTIVE",
      createdAtIso: nowIso,
      archivedAtIso: null,
      createdByActorId: session.actorId,
      seedVersion: "v3.0.0",
    };
    tx.set(newEpochRef, newEpochDoc);

    const updatedMeta: TenantActiveMetaDoc = {
      tenantId,
      activeEpochId: nextEpochId,
      activeEpochSeq: nextSeq,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      cobDate: BOOTSTRAP_COB_DATE,
      dateEpoch: 1,
      status: "OPEN",
      allowNeutralComparisonMode: false,
      version: current.version + 1,
      updatedAtIso: nowIso,
    };
    tx.set(activeRef, updatedMeta);

    return {
      previousEpochId: current.activeEpochId,
      newEpochId: nextEpochId,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      cobDate: BOOTSTRAP_COB_DATE,
      dateEpoch: 1,
      version: updatedMeta.version,
    };
  });
}

/**
 * Per-request memoized ExecutionContext for SSR layouts and pages.
 * Eliminates duplicate tenants/{tenantId}/meta/active reads between RootLayout and page.tsx.
 * Server Actions that mutate epoch/business date should continue using uncached getExecutionContext().
 */
export const getRequestExecutionContext = cache(
  async (tenantId: string = DEFAULT_TENANT_ID): Promise<ExecutionContext> => {
    return getExecutionContext(tenantId);
  }
);

/**
 * Fetches live Financial Core Inspector telemetry for the active epoch.
 * Uses Firestore count() aggregations and single-field orderBy().limit(1)
 * instead of downloading entire collections on every page render.
 */
export async function getCoreInspectorSnapshot(
  tenantId: string = DEFAULT_TENANT_ID,
  ctxOverride?: ExecutionContext
): Promise<CoreInspectorSnapshotDto> {
  const ctx = ctxOverride ?? (await getExecutionContext(tenantId));
  const { db } = getFirebaseAdmin();

  const [journalsCountSnap, approvalsCountSnap, latestAuditSnap] =
    await Promise.all([
      epochCol(db, ctx.tenantId, ctx.epochId, "journals").count().get(),
      epochCol(db, ctx.tenantId, ctx.epochId, "approval_requests")
        .where("status", "==", "PENDING")
        .count()
        .get(),
      epochCol(db, ctx.tenantId, ctx.epochId, "audit_events")
        .orderBy("seq", "desc")
        .limit(1)
        .get(),
    ]);

  let lastAuditSeq = 0;
  let lastAuditHashPrefix = "GENESIS";

  if (!latestAuditSnap.empty) {
    const latest = latestAuditSnap.docs[0]?.data() as
      | {
          seq?: number;
          chainHash?: string;
        }
      | undefined;
    if (latest && typeof latest.seq === "number") {
      lastAuditSeq = latest.seq;
    }
    if (
      latest &&
      typeof latest.chainHash === "string" &&
      latest.chainHash.length > 0
    ) {
      lastAuditHashPrefix = latest.chainHash.slice(0, 12);
    }
  }

  return {
    tenantId: ctx.tenantId,
    epochId: ctx.epochId,
    businessDate: ctx.businessDate,
    cobDate: ctx.cobDate,
    dateEpoch: ctx.dateEpoch,
    dayStatus: ctx.dayStatus,
    actorId: ctx.actorId,
    role: ctx.role,
    officeId: ctx.officeId,
    recentJournalCount: journalsCountSnap.data().count,
    pendingApprovalCount: approvalsCountSnap.data().count,
    lastAuditSeq,
    lastAuditHashPrefix,
  };
}

export interface ShellBootstrapState {
  readonly firestoreConnected: boolean;
  readonly firestoreError: string | null;
  readonly snapshot: CoreInspectorSnapshotDto;
  readonly initialHealth: FirebaseHealthResponseOk | null;
}

/**
 * Safe, per-request deduplicated SSR bootstrap for the Odoo App Shell layout & HomePage.
 * Always resolves signed actor/office cookies; attempts live Firestore context load once per request
 * and returns initial health telemetry so the client shell skips redundant mount-time health probes.
 */
export const getShellBootstrapState = cache(
  async (tenantId: string = DEFAULT_TENANT_ID): Promise<ShellBootstrapState> => {
    const startedAt = Date.now();
    const session = await getDemoActorSession();

    try {
      const ctx = await getRequestExecutionContext(tenantId);
      const handle = getFirebaseAdmin();
      const snapshot = await getCoreInspectorSnapshot(tenantId, ctx);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return {
        firestoreConnected: true,
        firestoreError: null,
        snapshot,
        initialHealth: {
          ok: true,
          projectId: handle.projectId,
          databaseId: handle.databaseId,
          credentialSource: handle.credentialSource,
          configSource: handle.projectIdSource,
          latencyMs,
          firestoreReachable: true,
        },
      };
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : "Firestore connection unavailable during shell bootstrap.";
      return {
        firestoreConnected: false,
        firestoreError: message,
        initialHealth: null,
        snapshot: {
          tenantId,
          epochId: "ep_001",
          businessDate: BOOTSTRAP_BUSINESS_DATE,
          cobDate: BOOTSTRAP_COB_DATE,
          dateEpoch: 1,
          dayStatus: "OPEN",
          actorId: session.actorId,
          role: session.role,
          officeId: session.officeId,
          recentJournalCount: 0,
          pendingApprovalCount: 0,
          lastAuditSeq: 0,
          lastAuditHashPrefix: "OFFLINE",
        },
      };
    }
  }
);
