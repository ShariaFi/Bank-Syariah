import "server-only";
import { randomUUID } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import { computeUnifiedClientExposure } from "./exposure-service";
import {
  ALLOWED_PARTY_TRANSITIONS,
  ALLOWED_SUPPLIER_VERIFICATION_TRANSITIONS,
  type CreatePartyInput,
  type CreateSupplierInput,
  type OfficeDoc,
  type PartyDoc,
  type PartyKycStatus,
  type PartyType,
  type SolvencyStatus,
  type TransitionPartyStatusInput,
  type UnifiedClientExposureResult,
  type VerifySupplierInput,
} from "./types";

const PARTY_ID_REGEX = /^[A-Z0-9_-]{3,32}$/;
const ALL_PARTY_TYPES: readonly PartyType[] = [
  "CUSTOMER",
  "SUPPLIER",
  "INVESTOR",
  "STAFF",
];
const NON_SUPPLIER_TYPES: readonly Exclude<PartyType, "SUPPLIER">[] = [
  "CUSTOMER",
  "INVESTOR",
  "STAFF",
];
const VALID_SOLVENCY: readonly SolvencyStatus[] = [
  "SOLVENT",
  "INSOLVENT_DISTRESSED",
];

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function normalizePartyId(
  raw: string | undefined,
  prefix: string
): string {
  if (raw && raw.trim().length > 0) {
    const normalized = raw.trim().toUpperCase();
    if (!PARTY_ID_REGEX.test(normalized)) {
      throw new BankingError(
        "PARTY_ID_INVALID",
        400,
        `Invalid partyId "${raw}". Must match /^[A-Z0-9_-]{3,32}$/.`
      );
    }
    return normalized;
  }
  return `PTY-${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export async function assertActivePartyTx(
  tx: Transaction,
  ctx: ExecutionContext,
  partyId: string,
  allowedTypes: readonly PartyType[] = ALL_PARTY_TYPES,
  dbOverride?: Firestore
): Promise<PartyDoc> {
  const db = resolveDb(dbOverride);
  const normalizedId = partyId.trim();
  const snap = await tx.get(
    epochColFromCtx(db, ctx, "parties").doc(normalizedId)
  );
  if (!snap.exists) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      422,
      `Party ${normalizedId} does not exist.`
    );
  }
  const party = snap.data() as PartyDoc;
  if (!allowedTypes.includes(party.partyType)) {
    throw new BankingError(
      "PARTY_TYPE_MISMATCH",
      422,
      `Party ${normalizedId} has type ${party.partyType}; allowed: [${allowedTypes.join(", ")}].`
    );
  }
  if (party.kycStatus !== "ACTIVE") {
    throw new BankingError(
      "PARTY_NOT_ACTIVE",
      422,
      `Party ${normalizedId} is ${party.kycStatus}; must be ACTIVE.`
    );
  }
  return party;
}

export async function assertVerifiedSupplierTx(
  tx: Transaction,
  ctx: ExecutionContext,
  supplierPartyId: string,
  dbOverride?: Firestore
): Promise<PartyDoc> {
  const party = await assertActivePartyTx(
    tx,
    ctx,
    supplierPartyId,
    ["SUPPLIER"],
    dbOverride
  );
  if (
    !party.supplierProfile ||
    party.supplierProfile.verificationStatus !== "VERIFIED"
  ) {
    throw new BankingError(
      "SUPPLIER_NOT_VERIFIED",
      422,
      `Supplier ${supplierPartyId} verificationStatus is ${party.supplierProfile?.verificationStatus ?? "NONE"}; must be VERIFIED for procurement.`
    );
  }
  return party;
}

export async function createPartyTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CreatePartyInput,
  dbOverride?: Firestore
): Promise<{ party: PartyDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);

  // === PHASE 1: INPUT VALIDATION & READS ===
  if (!NON_SUPPLIER_TYPES.includes(input.partyType)) {
    throw new BankingError(
      "PARTY_TYPE_MISMATCH",
      400,
      `Invalid partyType "${String(input.partyType)}". Use SUPPLIER:CREATE for suppliers.`
    );
  }
  const legalName = input.legalName.trim();
  if (legalName.length < 2) {
    throw new BankingError(
      "PARTY_NAME_INVALID",
      400,
      "Party legalName must be at least 2 characters."
    );
  }
  const taxOrIdRef = input.taxOrIdRef.trim().toUpperCase();
  if (taxOrIdRef.length < 3) {
    throw new BankingError(
      "PARTY_TAX_ID_INVALID",
      400,
      "Party taxOrIdRef must be at least 3 characters."
    );
  }
  const solvencyStatus: SolvencyStatus = input.solvencyStatus ?? "SOLVENT";
  if (!VALID_SOLVENCY.includes(solvencyStatus)) {
    throw new BankingError(
      "PARTY_SOLVENCY_INVALID",
      400,
      `Invalid solvencyStatus "${String(solvencyStatus)}".`
    );
  }

  let overrideLimitStr: string | null = null;
  if (
    input.singleObligorOverrideLimitMinor !== undefined &&
    input.singleObligorOverrideLimitMinor !== null &&
    String(input.singleObligorOverrideLimitMinor).trim().length > 0
  ) {
    const rawLimit = String(input.singleObligorOverrideLimitMinor).trim();
    if (!/^\d+$/.test(rawLimit) || BigInt(rawLimit) <= 0n) {
      throw new BankingError(
        "INVALID_EXPOSURE_LIMIT",
        400,
        "singleObligorOverrideLimitMinor must be a positive minor-unit integer string."
      );
    }
    overrideLimitStr = BigInt(rawLimit).toString();
  }

  const officeId = input.officeId.trim().toUpperCase();
  const typePrefix =
    input.partyType === "CUSTOMER"
      ? "CUST"
      : input.partyType === "INVESTOR"
        ? "INV"
        : "STF";
  const partyId = normalizePartyId(input.partyId, typePrefix);

  const partyRef = epochColFromCtx(db, ctx, "parties").doc(partyId);
  const officeRef = epochColFromCtx(db, ctx, "offices").doc(officeId);
  const duplicateTaxQuery = epochColFromCtx(db, ctx, "parties").where(
    "taxOrIdRef",
    "==",
    taxOrIdRef
  );

  const [partySnap, officeSnap, duplicateTaxSnap] = await Promise.all([
    tx.get(partyRef),
    tx.get(officeRef),
    tx.get(duplicateTaxQuery),
  ]);

  // === PHASE 2: DOMAIN VALIDATION ===
  if (partySnap.exists) {
    throw new BankingError(
      "PARTY_ALREADY_EXISTS",
      409,
      `Party ${partyId} already exists.`
    );
  }
  if (!officeSnap.exists) {
    throw new BankingError(
      "OFFICE_NOT_ACTIVE",
      422,
      `Owning office ${officeId} does not exist.`
    );
  }
  const office = officeSnap.data() as OfficeDoc;
  if (office.status !== "ACTIVE") {
    throw new BankingError(
      "OFFICE_NOT_ACTIVE",
      422,
      `Owning office ${office.officeId} is ${office.status}; must be ACTIVE.`
    );
  }

  const hasDuplicateTax = duplicateTaxSnap.docs.some((d) => {
    const existing = d.data() as PartyDoc;
    return existing.partyType === input.partyType;
  });
  if (hasDuplicateTax) {
    throw new BankingError(
      "PARTY_DUPLICATE_TAX_ID",
      409,
      `A ${input.partyType} party with taxOrIdRef "${taxOrIdRef}" already exists.`
    );
  }

  const initialStatus: PartyKycStatus = input.activateImmediately
    ? "ACTIVE"
    : "PENDING";

  const partyDoc: PartyDoc = {
    partyId,
    officeId: office.officeId,
    officeHierarchy: office.hierarchy,
    partyType: input.partyType,
    legalName,
    taxOrIdRef,
    solvencyStatus,
    kycStatus: initialStatus,
    singleObligorOverrideLimitMinor: overrideLimitStr,
    supplierProfile: null,
    statusHistory: [
      {
        fromStatus: null,
        toStatus: initialStatus,
        reason: input.activateImmediately
          ? "Party onboarded and activated immediately"
          : "Party onboarded pending KYC verification",
        changedByUserId: ctx.actorId,
        changedAtUtc: ctx.nowIso,
      },
    ],
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    party: partyDoc,
    commit: (writeTx: Transaction) => {
      writeTx.set(partyRef, partyDoc);
    },
  };
}

export async function transitionPartyStatusTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: TransitionPartyStatusInput,
  dbOverride?: Firestore
): Promise<{ party: PartyDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);
  const normalizedPartyId = input.partyId.trim();

  // === PHASE 1: READS ===
  const partyRef = epochColFromCtx(db, ctx, "parties").doc(normalizedPartyId);
  const partySnap = await tx.get(partyRef);
  if (!partySnap.exists) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      404,
      `Party ${normalizedPartyId} not found.`
    );
  }
  const party = partySnap.data() as PartyDoc;

  const normalizedTransferOfficeId =
    input.transferToOfficeId && input.transferToOfficeId.trim().length > 0
      ? input.transferToOfficeId.trim().toUpperCase()
      : undefined;

  let targetOffice: OfficeDoc | null = null;
  if (
    normalizedTransferOfficeId &&
    normalizedTransferOfficeId !== party.officeId
  ) {
    const officeSnap = await tx.get(
      epochColFromCtx(db, ctx, "offices").doc(normalizedTransferOfficeId)
    );
    if (officeSnap.exists) {
      targetOffice = officeSnap.data() as OfficeDoc;
    }
  }

  let owningOffice: OfficeDoc | null = null;
  if (party.kycStatus === "CLOSED" && input.targetStatus === "ACTIVE") {
    const ownSnap = await tx.get(
      epochColFromCtx(db, ctx, "offices").doc(party.officeId)
    );
    if (ownSnap.exists) {
      owningOffice = ownSnap.data() as OfficeDoc;
    }
  }

  let exposureCheck: UnifiedClientExposureResult | null = null;
  if (input.targetStatus === "CLOSED") {
    exposureCheck = await computeUnifiedClientExposure(
      tx,
      ctx,
      party.partyId,
      { mode: "INSTITUTION_WIDE" },
      0n,
      false,
      db
    );
  }

  // === PHASE 2: VALIDATION ===
  if (!input.reason || input.reason.trim().length < 3) {
    throw new BankingError(
      "PARTY_REASON_REQUIRED",
      400,
      "Transition reason must be at least 3 characters."
    );
  }
  if (
    input.expectedVersion !== undefined &&
    party.version !== input.expectedVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected version ${input.expectedVersion}, found ${party.version}.`
    );
  }
  if (party.kycStatus === "BLACKLISTED") {
    throw new BankingError(
      "PARTY_BLACKLISTED_TERMINAL",
      422,
      `Party ${party.partyId} is BLACKLISTED and immutable.`
    );
  }

  const isStatusChange = input.targetStatus !== party.kycStatus;
  if (
    isStatusChange &&
    !ALLOWED_PARTY_TRANSITIONS[party.kycStatus].includes(input.targetStatus)
  ) {
    throw new BankingError(
      "PARTY_INVALID_STATE_TRANSITION",
      422,
      `Transition ${party.kycStatus} -> ${input.targetStatus} is forbidden.`
    );
  }

  if (
    input.solvencyStatus !== undefined &&
    !VALID_SOLVENCY.includes(input.solvencyStatus)
  ) {
    throw new BankingError(
      "PARTY_SOLVENCY_INVALID",
      400,
      `Invalid solvencyStatus "${String(input.solvencyStatus)}".`
    );
  }

  if (input.targetStatus === "CLOSED" && exposureCheck) {
    if (
      exposureCheck.totalActiveExposureMinor > 0n ||
      exposureCheck.activeMurabahaCount > 0 ||
      exposureCheck.activeSalamCount > 0 ||
      exposureCheck.activeDepositCount > 0
    ) {
      throw new BankingError(
        "PARTY_HAS_ACTIVE_EXPOSURE",
        422,
        `Cannot close party ${party.partyId}: active exposure=${exposureCheck.totalActiveExposureMinor} minor units, murabaha=${exposureCheck.activeMurabahaCount}, salam=${exposureCheck.activeSalamCount}, deposits=${exposureCheck.activeDepositCount}.`
      );
    }
  }

  if (party.kycStatus === "CLOSED" && input.targetStatus === "ACTIVE") {
    if (!owningOffice || owningOffice.status !== "ACTIVE") {
      throw new BankingError(
        "OFFICE_NOT_ACTIVE",
        422,
        `Cannot reactivate party in closed office ${party.officeId}.`
      );
    }
  }

  let nextOfficeId = party.officeId;
  let nextOfficeHierarchy = party.officeHierarchy;
  if (
    normalizedTransferOfficeId &&
    normalizedTransferOfficeId !== party.officeId
  ) {
    if (input.targetStatus !== "ACTIVE") {
      throw new BankingError(
        "BRANCH_TRANSFER_REQUIRES_ACTIVE",
        422,
        "Party must be ACTIVE to transfer branches."
      );
    }
    if (!targetOffice || targetOffice.status !== "ACTIVE") {
      throw new BankingError(
        "BRANCH_TRANSFER_INVALID_TARGET",
        422,
        `Target office ${normalizedTransferOfficeId} is missing or CLOSED.`
      );
    }
    nextOfficeId = targetOffice.officeId;
    nextOfficeHierarchy = targetOffice.hierarchy;
  }

  const nextParty: PartyDoc = {
    ...party,
    officeId: nextOfficeId,
    officeHierarchy: nextOfficeHierarchy,
    kycStatus: input.targetStatus,
    solvencyStatus: input.solvencyStatus ?? party.solvencyStatus,
    supplierProfile:
      input.targetStatus === "BLACKLISTED" && party.supplierProfile
        ? { ...party.supplierProfile, verificationStatus: "BLACKLISTED" }
        : party.supplierProfile,
    statusHistory: [
      ...party.statusHistory,
      {
        fromStatus: party.kycStatus,
        toStatus: input.targetStatus,
        reason: input.reason.trim(),
        changedByUserId: ctx.actorId,
        changedAtUtc: ctx.nowIso,
      },
    ],
    updatedAtUtc: ctx.nowIso,
    version: party.version + 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    party: nextParty,
    commit: (writeTx: Transaction) => {
      writeTx.set(partyRef, nextParty);
    },
  };
}

export async function createSupplierTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CreateSupplierInput,
  dbOverride?: Firestore
): Promise<{ party: PartyDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);

  // === PHASE 1: INPUT VALIDATION & READS ===
  const legalName = input.legalName.trim();
  const taxOrIdRef = input.taxOrIdRef.trim().toUpperCase();
  const tradeLicenseRef = input.tradeLicenseRef.trim().toUpperCase();
  const settlementBankRef = input.settlementBankRef.trim().toUpperCase();
  const categories = Array.from(
    new Set(
      (input.allowedCommodityCategories ?? [])
        .map((c) => c.trim().toUpperCase())
        .filter((c) => c.length > 0)
    )
  );

  if (
    legalName.length < 2 ||
    taxOrIdRef.length < 3 ||
    tradeLicenseRef.length < 3 ||
    settlementBankRef.length < 3 ||
    categories.length === 0
  ) {
    throw new BankingError(
      "SUPPLIER_FIELDS_INCOMPLETE",
      400,
      "Supplier requires legalName, taxOrIdRef, tradeLicenseRef, settlementBankRef, and at least one commodity category."
    );
  }

  const officeId = input.officeId.trim().toUpperCase();
  const partyId = normalizePartyId(input.partyId, "SUP");

  const partyRef = epochColFromCtx(db, ctx, "parties").doc(partyId);
  const officeRef = epochColFromCtx(db, ctx, "offices").doc(officeId);
  const duplicateTaxQuery = epochColFromCtx(db, ctx, "parties").where(
    "taxOrIdRef",
    "==",
    taxOrIdRef
  );

  const [partySnap, officeSnap, duplicateTaxSnap] = await Promise.all([
    tx.get(partyRef),
    tx.get(officeRef),
    tx.get(duplicateTaxQuery),
  ]);

  // === PHASE 2: DOMAIN VALIDATION ===
  if (partySnap.exists) {
    throw new BankingError(
      "PARTY_ALREADY_EXISTS",
      409,
      `Supplier ${partyId} already exists.`
    );
  }
  if (!officeSnap.exists) {
    throw new BankingError(
      "OFFICE_NOT_ACTIVE",
      422,
      `Owning office ${officeId} does not exist.`
    );
  }
  const office = officeSnap.data() as OfficeDoc;
  if (office.status !== "ACTIVE") {
    throw new BankingError(
      "OFFICE_NOT_ACTIVE",
      422,
      `Owning office ${office.officeId} is ${office.status}; must be ACTIVE.`
    );
  }

  const hasDuplicateTax = duplicateTaxSnap.docs.some((d) => {
    const existing = d.data() as PartyDoc;
    return existing.partyType === "SUPPLIER";
  });
  if (hasDuplicateTax) {
    throw new BankingError(
      "PARTY_DUPLICATE_TAX_ID",
      409,
      `A SUPPLIER party with taxOrIdRef "${taxOrIdRef}" already exists.`
    );
  }

  const partyDoc: PartyDoc = {
    partyId,
    officeId: office.officeId,
    officeHierarchy: office.hierarchy,
    partyType: "SUPPLIER",
    legalName,
    taxOrIdRef,
    solvencyStatus: "SOLVENT",
    kycStatus: "PENDING",
    singleObligorOverrideLimitMinor: null,
    supplierProfile: {
      verificationStatus: "UNVERIFIED",
      tradeLicenseRef,
      settlementBankRef,
      allowedCommodityCategories: categories,
      verifiedByUserId: null,
      verifiedAtUtc: null,
      verificationNotes: null,
    },
    statusHistory: [
      {
        fromStatus: null,
        toStatus: "PENDING",
        reason: "Supplier onboarded as UNVERIFIED pending 4-eyes verification",
        changedByUserId: ctx.actorId,
        changedAtUtc: ctx.nowIso,
      },
    ],
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    party: partyDoc,
    commit: (writeTx: Transaction) => {
      writeTx.set(partyRef, partyDoc);
    },
  };
}

export async function verifySupplierTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: VerifySupplierInput,
  dbOverride?: Firestore
): Promise<{ party: PartyDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);
  const normalizedPartyId = input.partyId.trim();

  // === PHASE 1: READS ===
  const partyRef = epochColFromCtx(db, ctx, "parties").doc(normalizedPartyId);
  const snap = await tx.get(partyRef);
  if (!snap.exists) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      404,
      `Supplier ${normalizedPartyId} not found.`
    );
  }
  const party = snap.data() as PartyDoc;

  // === PHASE 2: VALIDATION ===
  if (party.partyType !== "SUPPLIER" || !party.supplierProfile) {
    throw new BankingError(
      "PARTY_TYPE_MISMATCH",
      422,
      `Party ${normalizedPartyId} is not a SUPPLIER.`
    );
  }
  if (!input.verificationNotes || input.verificationNotes.trim().length < 3) {
    throw new BankingError(
      "SUPPLIER_NOTES_REQUIRED",
      400,
      "verificationNotes must be at least 3 characters."
    );
  }
  if (
    input.expectedVersion !== undefined &&
    party.version !== input.expectedVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected version ${input.expectedVersion}, found ${party.version}.`
    );
  }

  const currentVerif = party.supplierProfile.verificationStatus;
  if (currentVerif === "BLACKLISTED") {
    throw new BankingError(
      "SUPPLIER_BLACKLISTED_TERMINAL",
      422,
      `Supplier ${party.partyId} is permanently BLACKLISTED.`
    );
  }
  if (
    !ALLOWED_SUPPLIER_VERIFICATION_TRANSITIONS[currentVerif].includes(
      input.targetVerificationStatus
    )
  ) {
    throw new BankingError(
      "SUPPLIER_INVALID_VERIFICATION_TRANSITION",
      422,
      `Supplier verification transition ${currentVerif} -> ${input.targetVerificationStatus} is forbidden.`
    );
  }
  if (
    input.targetVerificationStatus === "VERIFIED" &&
    (input.requireFourEyes ?? true) &&
    party.createdByUserId === ctx.actorId
  ) {
    throw new BankingError(
      "SELF_APPROVAL_FORBIDDEN",
      422,
      "Supplier creator cannot self-verify when 4-eyes separation is required."
    );
  }
  if (
    currentVerif === "SUSPENDED" &&
    input.targetVerificationStatus === "VERIFIED" &&
    party.kycStatus !== "ACTIVE"
  ) {
    throw new BankingError(
      "PARTY_NOT_ACTIVE",
      422,
      `Cannot re-verify suspended supplier ${party.partyId}: kycStatus is ${party.kycStatus} (must be ACTIVE).`
    );
  }

  const trimmedNotes = input.verificationNotes.trim();
  const nextKycStatus: PartyKycStatus =
    input.targetVerificationStatus === "BLACKLISTED"
      ? "BLACKLISTED"
      : input.targetVerificationStatus === "VERIFIED" &&
          party.kycStatus === "PENDING"
        ? "ACTIVE"
        : party.kycStatus;

  const nextParty: PartyDoc = {
    ...party,
    kycStatus: nextKycStatus,
    supplierProfile: {
      ...party.supplierProfile,
      verificationStatus: input.targetVerificationStatus,
      verifiedByUserId:
        input.targetVerificationStatus === "VERIFIED"
          ? ctx.actorId
          : party.supplierProfile.verifiedByUserId,
      verifiedAtUtc:
        input.targetVerificationStatus === "VERIFIED"
          ? ctx.nowIso
          : party.supplierProfile.verifiedAtUtc,
      verificationNotes: trimmedNotes,
    },
    statusHistory:
      nextKycStatus !== party.kycStatus
        ? [
            ...party.statusHistory,
            {
              fromStatus: party.kycStatus,
              toStatus: nextKycStatus,
              reason: `Supplier verification -> ${input.targetVerificationStatus}: ${trimmedNotes}`,
              changedByUserId: ctx.actorId,
              changedAtUtc: ctx.nowIso,
            },
          ]
        : party.statusHistory,
    updatedAtUtc: ctx.nowIso,
    version: party.version + 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    party: nextParty,
    commit: (writeTx: Transaction) => {
      writeTx.set(partyRef, nextParty);
    },
  };
}

export async function listParties(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<PartyDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "parties").get();
  const docs = snap.docs.map((d) => d.data() as PartyDoc);
  return docs.sort((a, b) => {
    const timeDiff = b.createdAtUtc.localeCompare(a.createdAtUtc);
    if (timeDiff !== 0) return timeDiff;
    return a.partyId.localeCompare(b.partyId);
  });
}
