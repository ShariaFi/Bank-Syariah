import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDoc,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { GlClosureDoc, GlClosureLatestSentinelDoc } from "./types";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface CreateGlClosurePayload {
  officeId: string;
  closingDate: string;
  comments?: string | null;
}

export interface DeleteGlClosurePayload {
  officeId: string;
  closingDate: string;
}

/**
 * 2-Phase transactional handler for GL_CLOSURE:CREATE.
 * Atomically persists gl_closures/{officeId}__{closingDate} and updates {officeId}__LATEST.
 */
export async function prepareCreateGlClosureTx(
  tx: Transaction,
  ctx: ExecutionContext,
  payload: CreateGlClosurePayload,
  dbOverride?: Firestore
): Promise<{
  result: { closureId: string; officeId: string; latestClosingDate: string };
  commit: (tx: Transaction) => void;
}> {
  const officeId = payload.officeId?.trim() || ctx.officeId;
  const closingDate = payload.closingDate?.trim() || "";

  if (!ISO_DATE_REGEX.test(closingDate)) {
    throw new BankingError(
      "INVALID_EFFECTIVE_DATE",
      400,
      `Invalid closing date "${closingDate}". Expected YYYY-MM-DD.`
    );
  }
  if (closingDate > ctx.businessDate) {
    throw new BankingError(
      "GL_CLOSURE_FUTURE_DATE",
      400,
      `Closing date ${closingDate} cannot exceed current businessDate ${ctx.businessDate}.`
    );
  }

  const db = dbOverride ?? getFirebaseAdmin().db;
  const closureId = `${officeId}__${closingDate}`;
  const closureRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    closureId
  );
  const latestRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    `${officeId}__LATEST`
  );

  const [closureSnap, latestSnap] = await tx.getAll(closureRef, latestRef);
  const latestData: GlClosureLatestSentinelDoc = latestSnap.exists
    ? (latestSnap.data() as GlClosureLatestSentinelDoc)
    : {
        officeId,
        latestClosingDate: null,
        latestClosureId: null,
        activeClosureDates: [],
        version: 0,
        updatedAtIso: "",
      };

  if (closureSnap.exists && (closureSnap.data() as GlClosureDoc).active) {
    throw new BankingError(
      "GL_CLOSURE_DUPLICATE",
      409,
      `Active closure already exists for ${closureId}.`
    );
  }
  if (
    latestData.latestClosingDate &&
    closingDate <= latestData.latestClosingDate
  ) {
    throw new BankingError(
      "GL_CLOSURE_BEFORE_LATEST",
      409,
      `New closing date ${closingDate} must be strictly after latest closure ${latestData.latestClosingDate}.`
    );
  }

  const nowIso = new Date().toISOString();
  const nextDates = [...latestData.activeClosureDates, closingDate].sort();

  const closureDoc: GlClosureDoc = {
    closureId,
    officeId,
    closingDate,
    comments: payload.comments?.trim() || null,
    createdByActorId: ctx.actorId,
    createdAtIso: nowIso,
    active: true,
    reopenedByActorId: null,
    reopenedAtIso: null,
    version:
      (closureSnap.exists ? (closureSnap.data() as GlClosureDoc).version : 0) +
      1,
  };

  const nextLatest: GlClosureLatestSentinelDoc = {
    officeId,
    latestClosingDate: closingDate,
    latestClosureId: closureId,
    activeClosureDates: nextDates,
    version: latestData.version + 1,
    updatedAtIso: nowIso,
  };

  return {
    result: { closureId, officeId, latestClosingDate: closingDate },
    commit: (commitTx) => {
      commitTx.set(closureRef, closureDoc);
      commitTx.set(latestRef, nextLatest);
    },
  };
}

/**
 * 2-Phase transactional handler for GL_CLOSURE:DELETE (soft-reopen).
 * Only the latest active closure for an office can be deleted; atomically rolls back {officeId}__LATEST.
 */
export async function prepareDeleteGlClosureTx(
  tx: Transaction,
  ctx: ExecutionContext,
  payload: DeleteGlClosurePayload,
  dbOverride?: Firestore
): Promise<{
  result: {
    reopenedClosureId: string;
    officeId: string;
    newLatestClosingDate: string | null;
  };
  commit: (tx: Transaction) => void;
}> {
  const officeId = payload.officeId?.trim() || ctx.officeId;
  const closingDate = payload.closingDate?.trim() || "";

  const db = dbOverride ?? getFirebaseAdmin().db;
  const closureId = `${officeId}__${closingDate}`;
  const closureRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    closureId
  );
  const latestRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    `${officeId}__LATEST`
  );

  const [closureSnap, latestSnap] = await tx.getAll(closureRef, latestRef);
  if (!closureSnap.exists || !(closureSnap.data() as GlClosureDoc).active) {
    throw new BankingError(
      "GL_CLOSURE_NOT_FOUND",
      404,
      `Active GL closure ${closureId} not found.`
    );
  }
  if (!latestSnap.exists) {
    throw new BankingError(
      "GL_CLOSURE_NOT_FOUND",
      404,
      `Latest closure sentinel missing for ${officeId}.`
    );
  }

  const latestData = latestSnap.data() as GlClosureLatestSentinelDoc;
  if (latestData.latestClosingDate !== closingDate) {
    throw new BankingError(
      "GL_CLOSURE_NOT_LATEST",
      409,
      `Only the latest closure (${latestData.latestClosingDate}) for office ${officeId} can be deleted.`
    );
  }

  const remainingDates = latestData.activeClosureDates
    .filter((d) => d !== closingDate)
    .sort();
  const rolledBackDate =
    remainingDates.length > 0
      ? remainingDates[remainingDates.length - 1]
      : null;
  const rolledBackId = rolledBackDate ? `${officeId}__${rolledBackDate}` : null;
  const nowIso = new Date().toISOString();
  const existingClosure = closureSnap.data() as GlClosureDoc;

  return {
    result: {
      reopenedClosureId: closureId,
      officeId,
      newLatestClosingDate: rolledBackDate,
    },
    commit: (commitTx) => {
      commitTx.set(
        closureRef,
        {
          active: false,
          reopenedByActorId: ctx.actorId,
          reopenedAtIso: nowIso,
          version: existingClosure.version + 1,
        },
        { merge: true }
      );
      commitTx.set(latestRef, {
        officeId,
        latestClosingDate: rolledBackDate,
        latestClosureId: rolledBackId,
        activeClosureDates: remainingDates,
        version: latestData.version + 1,
        updatedAtIso: nowIso,
      });
    },
  };
}

/**
 * Lists GL closures and latest sentinel pointers for the active epoch (zero composite indexes).
 */
export async function listGlClosures(
  ctx: ExecutionContext,
  officeId?: string
): Promise<{
  closures: GlClosureDoc[];
  latestByOffice: Record<string, GlClosureLatestSentinelDoc>;
}> {
  const { db } = getFirebaseAdmin();
  const colRef = epochColFromCtx(db, ctx, "gl_closures");
  const snap = officeId
    ? await colRef.where("officeId", "==", officeId).get()
    : await colRef.get();

  const closures: GlClosureDoc[] = [];
  const latestByOffice: Record<string, GlClosureLatestSentinelDoc> = {};

  for (const doc of snap.docs) {
    if (doc.id.endsWith("__LATEST")) {
      const sentinel = doc.data() as GlClosureLatestSentinelDoc;
      latestByOffice[sentinel.officeId] = sentinel;
    } else {
      closures.push(doc.data() as GlClosureDoc);
    }
  }

  closures.sort((a, b) => {
    const dateCmp = b.closingDate.localeCompare(a.closingDate);
    if (dateCmp !== 0) return dateCmp;
    return a.officeId.localeCompare(b.officeId);
  });

  return { closures, latestByOffice };
}
