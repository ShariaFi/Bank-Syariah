import "server-only";
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Query,
  QuerySnapshot,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import { isDescendantOffice } from "./office-service";
import type {
  ExposureOfficeScope,
  OfficeDoc,
  PartyDoc,
  UnifiedClientExposureResult,
} from "./types";

export type { ExposureOfficeScope };

export const GLOBAL_DEFAULT_SINGLE_OBLIGOR_LIMIT_MINOR = 50_000_000n; // $500,000.00 USD

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function getDoc(
  tx: Transaction | null,
  ref: DocumentReference
): Promise<DocumentSnapshot> {
  return tx ? tx.get(ref) : ref.get();
}

function getQuery(
  tx: Transaction | null,
  query: Query
): Promise<QuerySnapshot> {
  return tx ? tx.get(query) : query.get();
}

function toBigIntSafe(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return 0n;
}

function matchesOfficeScope(
  docOfficeId: string | undefined,
  docOfficeHierarchy: string | undefined,
  scope: ExposureOfficeScope,
  scopeHierarchy: string | null
): boolean {
  if (scope.mode === "INSTITUTION_WIDE") return true;
  if (scope.mode === "EXACT_OFFICE") {
    return Boolean(docOfficeId && scope.officeId && docOfficeId === scope.officeId);
  }
  if (scope.mode === "OFFICE_SUBTREE" && scopeHierarchy && docOfficeHierarchy) {
    return isDescendantOffice(scopeHierarchy, docOfficeHierarchy);
  }
  return false;
}

/**
 * Computes exact BigInt unified single-obligor exposure across:
 *   - Murabaha principal (GL 1210 / 1230)
 *   - Murabaha deferred margin (GL 1215 / 1230)
 *   - Ta'widh recovery receivable (GL 1240)
 *   - Salam capital advance (GL 1220)
 *   - Active deposit account count (used for closure guard)
 *
 * Works both inside a Firestore Transaction (`tx !== null`) and standalone (`tx === null`).
 * Gracefully returns `0n` for downstream collections not yet populated.
 */
export async function computeUnifiedClientExposure(
  tx: Transaction | null,
  ctx: ExecutionContext,
  partyId: string,
  officeScope: ExposureOfficeScope,
  proposedAdditionalMinor: bigint = 0n,
  enforceLimit: boolean = false,
  dbOverride?: Firestore
): Promise<UnifiedClientExposureResult> {
  if (proposedAdditionalMinor < 0n) {
    throw new BankingError(
      "INVALID_MONETARY_AMOUNT",
      400,
      "proposedAdditionalMinor cannot be negative."
    );
  }

  const db = resolveDb(dbOverride);
  const normalizedPartyId = partyId.trim();

  // === PHASE 1: READS ===
  const partySnap = await getDoc(
    tx,
    epochColFromCtx(db, ctx, "parties").doc(normalizedPartyId)
  );
  if (!partySnap.exists) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      422,
      `Party ${normalizedPartyId} not found.`
    );
  }
  const party = partySnap.data() as PartyDoc;

  const owningOfficeSnap = await getDoc(
    tx,
    epochColFromCtx(db, ctx, "offices").doc(party.officeId)
  );
  const owningOffice = owningOfficeSnap.exists
    ? (owningOfficeSnap.data() as OfficeDoc)
    : null;

  const effectiveScopeOfficeId =
    officeScope.mode === "INSTITUTION_WIDE"
      ? null
      : (officeScope.officeId?.trim().toUpperCase() || party.officeId);

  let scopeHierarchy: string | null = null;
  if (officeScope.mode === "OFFICE_SUBTREE") {
    const scopeOfficeId = effectiveScopeOfficeId ?? party.officeId;
    const scopeSnap =
      scopeOfficeId === party.officeId
        ? owningOfficeSnap
        : await getDoc(tx, epochColFromCtx(db, ctx, "offices").doc(scopeOfficeId));
    if (!scopeSnap.exists) {
      throw new BankingError(
        "OFFICE_NOT_FOUND",
        422,
        `Scope office ${scopeOfficeId} not found.`
      );
    }
    scopeHierarchy = (scopeSnap.data() as OfficeDoc).hierarchy;
  }

  // Zero-composite-index single-field queries; active statuses & office scope filtered in memory.
  const murabahaQuery = epochColFromCtx(db, ctx, "murabaha_contracts").where(
    "partyId",
    "==",
    normalizedPartyId
  );
  const salamQuery = epochColFromCtx(db, ctx, "salam_contracts").where(
    "sellerPartyId",
    "==",
    normalizedPartyId
  );
  const depositQuery = epochColFromCtx(db, ctx, "deposit_accounts").where(
    "partyId",
    "==",
    normalizedPartyId
  );

  const [murabahaSnap, salamSnap, depositSnap] = await Promise.all([
    getQuery(tx, murabahaQuery),
    getQuery(tx, salamQuery),
    getQuery(tx, depositQuery),
  ]);

  const normalizedScope: ExposureOfficeScope = {
    mode: officeScope.mode,
    officeId: effectiveScopeOfficeId ?? undefined,
  };

  // === PHASE 2: EXACT BIGINT AGGREGATION ===
  let murabahaPrincipalMinor = 0n;
  let murabahaDeferredMarginMinor = 0n;
  let tawidhReceivableMinor = 0n;
  let activeMurabahaCount = 0;

  for (const doc of murabahaSnap.docs) {
    const c = doc.data() as Record<string, unknown>;
    const status = String(c.status ?? "");
    if (!["ACTIVE", "OVERDUE", "RESCHEDULED"].includes(status)) continue;
    if (
      !matchesOfficeScope(
        typeof c.officeId === "string" ? c.officeId : undefined,
        typeof c.officeHierarchy === "string" ? c.officeHierarchy : undefined,
        normalizedScope,
        scopeHierarchy
      )
    ) {
      continue;
    }
    activeMurabahaCount += 1;
    murabahaPrincipalMinor += toBigIntSafe(c.outstandingPrincipalMinor);
    murabahaDeferredMarginMinor += toBigIntSafe(c.outstandingDeferredMarginMinor);
    tawidhReceivableMinor += toBigIntSafe(c.outstandingTawidhMinor);
  }

  let salamAdvanceMinor = 0n;
  let activeSalamCount = 0;

  for (const doc of salamSnap.docs) {
    const s = doc.data() as Record<string, unknown>;
    const status = String(s.status ?? "");
    if (!["ACTIVE", "EXTENDED", "DEFAULTED"].includes(status)) continue;
    if (
      !matchesOfficeScope(
        typeof s.officeId === "string" ? s.officeId : undefined,
        typeof s.officeHierarchy === "string" ? s.officeHierarchy : undefined,
        normalizedScope,
        scopeHierarchy
      )
    ) {
      continue;
    }
    activeSalamCount += 1;
    salamAdvanceMinor += toBigIntSafe(s.outstandingAdvanceMinor);
  }

  let activeDepositCount = 0;
  for (const doc of depositSnap.docs) {
    const d = doc.data() as Record<string, unknown>;
    const status = String(d.status ?? "");
    if (!["ACTIVE", "DORMANT", "FROZEN"].includes(status)) continue;
    if (
      !matchesOfficeScope(
        typeof d.officeId === "string" ? d.officeId : undefined,
        typeof d.officeHierarchy === "string" ? d.officeHierarchy : undefined,
        normalizedScope,
        scopeHierarchy
      )
    ) {
      continue;
    }
    activeDepositCount += 1;
  }

  const totalActiveExposureMinor =
    murabahaPrincipalMinor +
    murabahaDeferredMarginMinor +
    tawidhReceivableMinor +
    salamAdvanceMinor;

  const projectedTotalExposureMinor =
    totalActiveExposureMinor + proposedAdditionalMinor;

  const effectiveLimitMinor =
    party.singleObligorOverrideLimitMinor !== null &&
    party.singleObligorOverrideLimitMinor !== undefined
      ? BigInt(party.singleObligorOverrideLimitMinor)
      : owningOffice !== null
        ? BigInt(owningOffice.singleObligorLimitMinor)
        : GLOBAL_DEFAULT_SINGLE_OBLIGOR_LIMIT_MINOR;

  const remainingHeadroomMinor =
    effectiveLimitMinor - projectedTotalExposureMinor;
  const isLimitExceeded = projectedTotalExposureMinor > effectiveLimitMinor;

  if (enforceLimit && isLimitExceeded) {
    throw new BankingError(
      "EXPOSURE_LIMIT_EXCEEDED",
      422,
      `Party ${normalizedPartyId} projected exposure ${projectedTotalExposureMinor} exceeds single-obligor limit ${effectiveLimitMinor} (current=${totalActiveExposureMinor}, proposed=${proposedAdditionalMinor}).`
    );
  }

  return {
    partyId: normalizedPartyId,
    officeScopeMode: officeScope.mode,
    scopeOfficeId: effectiveScopeOfficeId,
    scopeHierarchy,
    murabahaPrincipalMinor,
    murabahaDeferredMarginMinor,
    tawidhReceivableMinor,
    salamAdvanceMinor,
    totalActiveExposureMinor,
    proposedAdditionalMinor,
    projectedTotalExposureMinor,
    effectiveLimitMinor,
    remainingHeadroomMinor,
    isLimitExceeded,
    activeMurabahaCount,
    activeSalamCount,
    activeDepositCount,
  };
}
