import "server-only";
import type { Firestore, Query, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import type { CreateOfficeInput, OfficeDoc, PartyDoc } from "./types";

const OFFICE_ID_REGEX = /^[A-Z0-9_-]{3,16}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function parsePositiveMinor(raw: string, code: string, label: string): bigint {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new BankingError(code, 400, `${label} must be a positive integer minor-unit string.`);
  }
  const value = BigInt(trimmed);
  if (value <= 0n) {
    throw new BankingError(code, 400, `${label} must be > 0.`);
  }
  return value;
}

/**
 * Exact dot-encoded subtree membership test.
 * Because every hierarchy begins and ends with ".", ".1.2." matches ".1.2." and ".1.2.5.",
 * and NEVER matches ".1.20." (next char after ".1.2" is "0", not ".").
 */
export function isDescendantOffice(
  ancestorHierarchy: string,
  candidateHierarchy: string
): boolean {
  if (!ancestorHierarchy || !candidateHierarchy) return false;
  if (!ancestorHierarchy.startsWith(".") || !ancestorHierarchy.endsWith(".")) {
    return false;
  }
  return candidateHierarchy.startsWith(ancestorHierarchy);
}

/**
 * Firestore lexicographic range query for all documents in an ancestor subtree.
 * Uses UTF-8 sentinel "\uf8ff" after the trailing dot so ".1.2." .. ".1.2.\uf8ff"
 * strictly captures ".1.2." and ".1.2.<any>." while excluding ".1.20.".
 */
export function buildOfficeSubtreeQuery(
  ctx: ExecutionContext,
  collectionName: "offices" | "parties",
  hierarchyField: "hierarchy" | "officeHierarchy",
  ancestorHierarchy: string,
  dbOverride?: Firestore
): Query {
  const db = resolveDb(dbOverride);
  return epochColFromCtx(db, ctx, collectionName)
    .where(hierarchyField, ">=", ancestorHierarchy)
    .where(hierarchyField, "<=", `${ancestorHierarchy}\uf8ff`);
}

export async function createOfficeTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CreateOfficeInput,
  dbOverride?: Firestore
): Promise<{ office: OfficeDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);

  // === PHASE 1: INPUT VALIDATION & READS ===
  const normalizedOfficeId = input.officeId.trim().toUpperCase();
  if (!OFFICE_ID_REGEX.test(normalizedOfficeId)) {
    throw new BankingError(
      "OFFICE_CODE_INVALID",
      400,
      `Invalid officeId "${input.officeId}". Must match /^[A-Z0-9_-]{3,16}$/.`
    );
  }
  const trimmedName = input.name.trim();
  if (trimmedName.length < 2) {
    throw new BankingError(
      "OFFICE_NAME_INVALID",
      400,
      "Office name must be at least 2 characters."
    );
  }
  if (!ISO_DATE_REGEX.test(input.openingDate)) {
    throw new BankingError(
      "INVALID_OPENING_DATE",
      400,
      `Invalid openingDate "${input.openingDate}". Expected YYYY-MM-DD.`
    );
  }
  const limitMinor = parsePositiveMinor(
    input.singleObligorLimitMinor,
    "INVALID_EXPOSURE_LIMIT",
    "singleObligorLimitMinor"
  );

  const normalizedParentId =
    input.parentOfficeId && input.parentOfficeId.trim().length > 0
      ? input.parentOfficeId.trim().toUpperCase()
      : null;

  const officeRef = epochColFromCtx(db, ctx, "offices").doc(normalizedOfficeId);
  const seqRef = epochColFromCtx(db, ctx, "system_counters").doc("office_numeric_seq");

  const readRefs = [officeRef, seqRef];
  if (normalizedParentId !== null) {
    readRefs.push(epochColFromCtx(db, ctx, "offices").doc(normalizedParentId));
  }

  const snaps = await tx.getAll(...readRefs);
  const existingOfficeSnap = snaps[0];
  const seqSnap = snaps[1];
  const parentSnap = normalizedParentId !== null ? snaps[2] : null;

  let existingRootSnap: FirebaseFirestore.QuerySnapshot | null = null;
  if (normalizedParentId === null) {
    existingRootSnap = await tx.get(
      epochColFromCtx(db, ctx, "offices").where("parentOfficeId", "==", null).limit(1)
    );
  }

  // === PHASE 2: DOMAIN VALIDATION ===
  if (existingOfficeSnap.exists) {
    throw new BankingError(
      "OFFICE_ALREADY_EXISTS",
      409,
      `Office ${normalizedOfficeId} already exists.`
    );
  }

  const currentSeq = seqSnap.exists ? Number(seqSnap.data()?.value ?? 0) : 0;
  const nextNumericId = currentSeq + 1;

  let hierarchy: string;
  let depth: number;

  if (normalizedParentId === null) {
    if (existingRootSnap && !existingRootSnap.empty) {
      throw new BankingError(
        "ROOT_OFFICE_ALREADY_EXISTS",
        422,
        "A root head office already exists in this epoch."
      );
    }
    hierarchy = `.${nextNumericId}.`;
    depth = 0;
  } else {
    if (!parentSnap || !parentSnap.exists) {
      throw new BankingError(
        "PARENT_OFFICE_NOT_FOUND",
        422,
        `Parent office ${normalizedParentId} not found.`
      );
    }
    const parent = parentSnap.data() as OfficeDoc;
    if (parent.status !== "ACTIVE") {
      throw new BankingError(
        "PARENT_OFFICE_NOT_ACTIVE",
        422,
        `Parent office ${parent.officeId} is ${parent.status}.`
      );
    }
    if (input.openingDate < parent.openingDate) {
      throw new BankingError(
        "OFFICE_OPENING_DATE_BEFORE_PARENT",
        422,
        `Opening date ${input.openingDate} precedes parent opening date ${parent.openingDate}.`
      );
    }
    hierarchy = `${parent.hierarchy}${nextNumericId}.`;
    depth = parent.depth + 1;
  }

  const officeDoc: OfficeDoc = {
    officeId: normalizedOfficeId,
    numericId: nextNumericId,
    code: normalizedOfficeId,
    name: trimmedName,
    parentOfficeId: normalizedParentId,
    hierarchy,
    depth,
    openingDate: input.openingDate,
    status: "ACTIVE",
    singleObligorLimitMinor: limitMinor.toString(),
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    office: officeDoc,
    commit: (writeTx: Transaction) => {
      writeTx.set(
        seqRef,
        { value: nextNumericId, updatedAtUtc: ctx.nowIso },
        { merge: true }
      );
      writeTx.set(officeRef, officeDoc);
    },
  };
}

export async function closeOfficeTx(
  tx: Transaction,
  ctx: ExecutionContext,
  officeId: string,
  dbOverride?: Firestore
): Promise<{ office: OfficeDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);
  const normalizedOfficeId = officeId.trim().toUpperCase();
  const officeRef = epochColFromCtx(db, ctx, "offices").doc(normalizedOfficeId);
  const officeSnap = await tx.get(officeRef);

  if (!officeSnap.exists) {
    throw new BankingError(
      "OFFICE_NOT_FOUND",
      404,
      `Office ${normalizedOfficeId} not found.`
    );
  }
  const office = officeSnap.data() as OfficeDoc;

  if (office.parentOfficeId === null || office.hierarchy === ".1.") {
    throw new BankingError(
      "ROOT_OFFICE_IMMUTABLE",
      422,
      `Root office ${office.officeId} (${office.hierarchy}) can never be closed.`
    );
  }
  if (office.status === "CLOSED") {
    throw new BankingError(
      "OFFICE_ALREADY_CLOSED",
      409,
      `Office ${office.officeId} is already CLOSED.`
    );
  }

  // Zero-composite-index reads: single-field range on hierarchy + single-field equality on officeId
  const [subtreeSnap, partiesSnap] = await Promise.all([
    tx.get(buildOfficeSubtreeQuery(ctx, "offices", "hierarchy", office.hierarchy, db)),
    tx.get(
      epochColFromCtx(db, ctx, "parties").where("officeId", "==", office.officeId)
    ),
  ]);

  const activeChildren = subtreeSnap.docs
    .map((d) => d.data() as OfficeDoc)
    .filter((o) => o.officeId !== office.officeId && o.status === "ACTIVE");

  if (activeChildren.length > 0) {
    throw new BankingError(
      "OFFICE_HAS_ACTIVE_CHILDREN",
      422,
      `Cannot close office ${office.officeId}: ${activeChildren.length} active child office(s) exist.`
    );
  }

  const activeParties = partiesSnap.docs
    .map((d) => d.data() as PartyDoc)
    .filter((p) => p.kycStatus === "ACTIVE" || p.kycStatus === "ON_HOLD");

  if (activeParties.length > 0) {
    throw new BankingError(
      "OFFICE_HAS_ACTIVE_PARTIES",
      422,
      `Cannot close office ${office.officeId}: ${activeParties.length} active/on-hold party record(s) belong to this branch.`
    );
  }

  const updated: OfficeDoc = {
    ...office,
    status: "CLOSED",
    updatedAtUtc: ctx.nowIso,
    version: office.version + 1,
  };

  return {
    office: updated,
    commit: (writeTx: Transaction) => {
      writeTx.set(officeRef, updated);
    },
  };
}

export interface SeedDefaultOfficesResult {
  seededCount: number;
  existingCount: number;
  totalCount: number;
  offices: OfficeDoc[];
}

/**
 * Idempotently seeds canonical root Head Office HO-001 (".1.") and child branch BR_02 (".1.2.").
 * Ensures system_counters/office_numeric_seq >= 2 so subsequent branch creations never collide.
 */
export async function seedDefaultOffices(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<SeedDefaultOfficesResult> {
  const db = resolveDb(dbOverride);
  const officesCol = epochColFromCtx(db, ctx, "offices");
  const seqRef = epochColFromCtx(db, ctx, "system_counters").doc("office_numeric_seq");

  const defaultSeeds: OfficeDoc[] = [
    {
      officeId: "HO-001",
      numericId: 1,
      code: "HO-001",
      name: "Head Office",
      parentOfficeId: null,
      hierarchy: ".1.",
      depth: 0,
      openingDate: "2025-01-01",
      status: "ACTIVE",
      singleObligorLimitMinor: "50000000", // $500,000.00
      createdByUserId: ctx.actorId,
      createdAtUtc: ctx.nowIso,
      updatedAtUtc: ctx.nowIso,
      version: 1,
    },
    {
      officeId: "BR_02",
      numericId: 2,
      code: "BR_02",
      name: "East Branch",
      parentOfficeId: "HO-001",
      hierarchy: ".1.2.",
      depth: 1,
      openingDate: "2025-01-01",
      status: "ACTIVE",
      singleObligorLimitMinor: "15000000", // $150,000.00
      createdByUserId: ctx.actorId,
      createdAtUtc: ctx.nowIso,
      updatedAtUtc: ctx.nowIso,
      version: 1,
    },
  ];

  const txResult = await db.runTransaction(async (tx) => {
    const hoRef = officesCol.doc("HO-001");
    const brRef = officesCol.doc("BR_02");
    const [hoSnap, brSnap, seqSnap] = await tx.getAll(hoRef, brRef, seqRef);

    let seededCount = 0;
    let existingCount = 0;
    const activeDocs: OfficeDoc[] = [];

    if (!hoSnap.exists) {
      tx.set(hoRef, defaultSeeds[0]);
      seededCount += 1;
      activeDocs.push(defaultSeeds[0]);
    } else {
      existingCount += 1;
      activeDocs.push(hoSnap.data() as OfficeDoc);
    }

    if (!brSnap.exists) {
      tx.set(brRef, defaultSeeds[1]);
      seededCount += 1;
      activeDocs.push(defaultSeeds[1]);
    } else {
      existingCount += 1;
      activeDocs.push(brSnap.data() as OfficeDoc);
    }

    const currentSeq = seqSnap.exists ? Number(seqSnap.data()?.value ?? 0) : 0;
    const nextSeq = Math.max(currentSeq, 2);
    if (!seqSnap.exists || nextSeq > currentSeq) {
      tx.set(
        seqRef,
        { value: nextSeq, updatedAtUtc: ctx.nowIso },
        { merge: true }
      );
    }

    return { seededCount, existingCount, activeDocs };
  });

  const allOffices = await listOffices(ctx, db);
  return {
    seededCount: txResult.seededCount,
    existingCount: txResult.existingCount,
    totalCount: allOffices.length,
    offices: allOffices,
  };
}

/**
 * Lists all offices in the active epoch sorted in hierarchical depth-first tree order
 * (comparing numeric path segments so ".1.2." precedes ".1.10.").
 */
export async function listOffices(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<OfficeDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "offices").get();
  const docs = snap.docs.map((d) => d.data() as OfficeDoc);

  return docs.sort((a, b) => {
    const segsA = a.hierarchy
      .split(".")
      .filter(Boolean)
      .map((s) => Number(s));
    const segsB = b.hierarchy
      .split(".")
      .filter(Boolean)
      .map((s) => Number(s));
    const minLen = Math.min(segsA.length, segsB.length);
    for (let i = 0; i < minLen; i++) {
      if (segsA[i] !== segsB[i]) {
        return segsA[i] - segsB[i];
      }
    }
    if (segsA.length !== segsB.length) {
      return segsA.length - segsB.length;
    }
    return a.officeId.localeCompare(b.officeId);
  });
}
