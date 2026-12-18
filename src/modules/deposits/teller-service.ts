import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { AssetCode } from "@/lib/money";
import {
  batchResolveProductGlsTx,
  loadProductGlMappingTx,
} from "@/modules/accounting/product-gl.service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc, JournalLegInput } from "@/modules/ledger/types";
import type {
  AllocateVaultToTellerInput,
  CloseTellerShiftInput,
  DepositAssetCode,
  FundVaultInput,
  GoldReserveCoverageSnapshot,
  OpenTellerShiftInput,
  PreparedSubLedgerMutation,
  TellerCashEventDoc,
  TellerSessionDoc,
} from "./types";

const TELLER_PRODUCT_CODE = "TELLER-OPS-01";
const GOLD_PRODUCT_CODE = "GLD-CUST-01";
const SHIFT_CLOCK_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

type PreparedJournal = Awaited<ReturnType<typeof prepareJournalEntryTx>>;

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

export function generateDeterministicDepositId(
  prefix: string,
  seed: string
): string {
  const hash = sha256Hex(`${prefix}:${seed}`).slice(0, 10).toUpperCase();
  return `${prefix.toUpperCase()}-${hash}`;
}

export function parseBigIntInput(
  raw: string | bigint,
  fieldName: string
): bigint {
  if (typeof raw === "bigint") return raw;
  const trimmed = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      `Field ${fieldName} must be an integer minor-unit string or bigint; received "${raw}".`
    );
  }
  return BigInt(trimmed);
}

/**
 * Pure helper validating 24h "HH:MM" clock time -> minutes from midnight [0..1439].
 */
export function parseClockMinutes(hhmm: string): number {
  const match = SHIFT_CLOCK_REGEX.exec(hhmm.trim());
  if (!match) {
    throw new BankingError(
      "TELLER_INVALID_SHIFT_HOURS",
      400,
      `Unparseable shift clock time "${hhmm}". Expected 24h HH:MM.`
    );
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Phase-1 transactional read of a GL account's normal-side netBalanceMinor for an office + asset.
 */
export async function readGlBalanceMinorTx(
  tx: Transaction,
  ctx: ExecutionContext,
  officeId: string,
  glCode: string,
  assetCode: AssetCode,
  dbOverride?: Firestore
): Promise<bigint> {
  const db = resolveDb(dbOverride);
  const balKey = `${officeId}__${glCode}__${assetCode}`;
  const ref = epochDocFromCtx(db, ctx, "gl_balances", balKey);
  const snap = await tx.get(ref);
  if (!snap.exists) return 0n;
  const doc = snap.data() as GlBalanceDoc;
  return BigInt(doc.netBalanceMinor);
}

/**
 * Algorithm 7.1: Fund Main Vault with USD (DR VAULT_CASH / CR CAPITAL_FUNDING_CONTRA)
 * or GOLD_G proprietary bullion (DR VAULT_BULLION / CR OPENING_CONTRA).
 * Zero hardcoded GL codes: all accounts dynamically resolved from TELLER-OPS-01 / GLD-CUST-01.
 */
export async function fundVaultTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: FundVaultInput,
  dbOverride?: Firestore
): Promise<{
  event: TellerCashEventDoc;
  eventId: string;
  journalEntryId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const amountMinor = parseBigIntInput(input.amountMinor, "amountMinor");
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Vault funding amount must be strictly positive."
    );
  }
  if (input.assetCode !== "USD" && input.assetCode !== "GOLD_G") {
    throw new BankingError(
      "INVALID_ASSET_CODE",
      400,
      `Vault funding supports USD or GOLD_G; received "${String(input.assetCode)}".`
    );
  }

  const officeId = input.officeId?.trim() || ctx.officeId;
  const idemKey =
    input.idempotencyKey?.trim() || ctx.idempotencyKey || `${ctx.requestId}:fund`;
  const note = input.note?.trim() || `Main Vault ${input.assetCode} funding`;

  // === PHASE 1: ALL READS ===
  let debitGlCode: string;
  let creditGlCode: string;

  if (input.assetCode === "USD") {
    const resolved = await batchResolveProductGlsTx(
      tx,
      ctx,
      TELLER_PRODUCT_CODE,
      [
        { key: "vault", role: "VAULT_CASH", options: { assetCode: "USD" } },
        {
          key: "contra",
          role: "CAPITAL_FUNDING_CONTRA",
          options: { assetCode: "USD" },
        },
      ],
      db
    );
    debitGlCode = resolved.vault.glCode;
    creditGlCode = resolved.contra.glCode;
  } else {
    const resolved = await batchResolveProductGlsTx(
      tx,
      ctx,
      GOLD_PRODUCT_CODE,
      [
        {
          key: "vault",
          role: "VAULT_BULLION",
          options: { assetCode: "GOLD_G" },
        },
        {
          key: "contra",
          role: "OPENING_CONTRA",
          options: { assetCode: "GOLD_G" },
        },
      ],
      db
    );
    debitGlCode = resolved.vault.glCode;
    creditGlCode = resolved.contra.glCode;
  }

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Vault funding (${input.assetCode}): ${note}`,
      sourceModule: "teller",
      sourceEntityId: idemKey,
      legs: [
        {
          glCode: debitGlCode,
          assetCode: input.assetCode,
          side: "DEBIT",
          amountMinor,
          memo: `Main Vault ${input.assetCode} funding`,
        },
        {
          glCode: creditGlCode,
          assetCode: input.assetCode,
          side: "CREDIT",
          amountMinor,
          memo:
            input.assetCode === "USD"
              ? "Statutory capital vault liquidity"
              : "Proprietary gold bullion vault funding",
        },
      ],
    },
    db
  );

  // === PHASE 2: BUILD EVENT DOC ===
  const eventId = generateDeterministicDepositId("tce", idemKey);
  const eventRef = epochDocFromCtx(db, ctx, "teller_cash_events", eventId);
  const nowIso = ctx.nowIso || new Date().toISOString();

  const event: TellerCashEventDoc = {
    eventId,
    sessionId: null,
    officeId,
    actorUserId: ctx.actorId,
    eventType: "FUND_VAULT",
    assetCode: input.assetCode,
    amountMinor: amountMinor.toString(10),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe.entryId,
    referenceId: idemKey,
    note,
    createdAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    event,
    eventId,
    journalEntryId: preparedJe.entryId,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      writeTx.set(eventRef, event);
    },
  };
}

/**
 * Algorithm 7.2a: Open Teller Shift with Fineract M04 part-day hour validation,
 * overnight rejection, and inclusive boundary overlap detection (startA <= endB && startB <= endA).
 */
export async function openTellerShiftTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: OpenTellerShiftInput,
  dbOverride?: Firestore
): Promise<{
  session: TellerSessionDoc;
  sessionId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const tellerUserId = input.tellerUserId?.trim() ?? "";
  if (!tellerUserId) {
    throw new BankingError(
      "INVALID_TELLER_USER",
      400,
      "tellerUserId is required to open a teller shift."
    );
  }
  const officeId = input.officeId?.trim() || ctx.officeId;
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:open-shift`;

  // Phase 1a (Pre-Query Validation): Fineract M04 parity — validate hours BEFORE Firestore read
  let candStartMin = 0;
  let candEndMin = 1439;
  let normalizedStart: string | null = null;
  let normalizedEnd: string | null = null;

  if (!input.isFullDay) {
    if (!input.shiftStartTime || !input.shiftEndTime) {
      throw new BankingError(
        "TELLER_INVALID_SHIFT_HOURS",
        400,
        "Part-day shifts require both shiftStartTime and shiftEndTime (HH:MM)."
      );
    }
    normalizedStart = input.shiftStartTime.trim();
    normalizedEnd = input.shiftEndTime.trim();
    candStartMin = parseClockMinutes(normalizedStart);
    candEndMin = parseClockMinutes(normalizedEnd);
    if (candEndMin <= candStartMin) {
      throw new BankingError(
        "TELLER_INVALID_SHIFT_HOURS",
        400,
        `shiftEndTime (${normalizedEnd}) must be strictly after shiftStartTime (${normalizedStart}) on the same business date (overnight shifts forbidden).`
      );
    }
  }

  // Phase 1b: Single-field query on teller_sessions (zero composite indexes)
  const existingSnap = await tx.get(
    epochColFromCtx(db, ctx, "teller_sessions").where(
      "tellerUserId",
      "==",
      tellerUserId
    )
  );

  const sessionId =
    input.sessionId?.trim() || generateDeterministicDepositId("tsh", idemKey);
  const sessionRef = epochDocFromCtx(db, ctx, "teller_sessions", sessionId);
  const existingByIdSnap = await tx.get(sessionRef);

  // Phase 2: Pure validation
  if (existingByIdSnap.exists) {
    throw new BankingError(
      "TELLER_SESSION_DUPLICATE",
      409,
      `Teller session ${sessionId} already exists.`
    );
  }

  const relevantShifts = existingSnap.docs
    .map((d) => d.data() as TellerSessionDoc)
    .filter((s) => s.status === "OPEN" || s.businessDate === ctx.businessDate);

  for (const existing of relevantShifts) {
    if (existing.status === "OPEN") {
      throw new BankingError(
        "TELLER_SHIFT_OVERLAP",
        409,
        `Teller ${tellerUserId} already has an OPEN shift (${existing.sessionId}).`
      );
    }
    if (existing.businessDate !== ctx.businessDate) continue;
    if (input.isFullDay || existing.isFullDay) {
      throw new BankingError(
        "TELLER_SHIFT_OVERLAP",
        409,
        `Full-day shift overlaps with existing shift ${existing.sessionId} on ${ctx.businessDate}.`
      );
    }
    if (!existing.shiftStartTime || !existing.shiftEndTime) {
      throw new BankingError(
        "TELLER_SHIFT_OVERLAP",
        409,
        `Existing part-day shift ${existing.sessionId} has missing clock bounds; blocking conservatively.`
      );
    }
    const existStartMin = parseClockMinutes(existing.shiftStartTime);
    const existEndMin = parseClockMinutes(existing.shiftEndTime);
    // Inclusive boundary overlap check: 09:00-13:00 overlaps 13:00-17:00; 13:01-17:00 is allowed
    if (candStartMin <= existEndMin && existStartMin <= candEndMin) {
      throw new BankingError(
        "TELLER_SHIFT_OVERLAP",
        409,
        `Part-day shift ${normalizedStart}-${normalizedEnd} overlaps existing shift ${existing.shiftStartTime}-${existing.shiftEndTime}.`
      );
    }
  }

  const nowIso = ctx.nowIso || new Date().toISOString();
  const session: TellerSessionDoc = {
    sessionId,
    officeId,
    tellerUserId,
    assetCode: "USD",
    businessDate: ctx.businessDate,
    isFullDay: input.isFullDay,
    shiftStartTime: normalizedStart,
    shiftEndTime: normalizedEnd,
    status: "OPEN",
    allocatedMinor: "0",
    cashInMinor: "0",
    cashOutMinor: "0",
    settledMinor: "0",
    expectedCashMinor: "0",
    declaredCashMinor: null,
    varianceMinor: null,
    closeJournalEntryId: null,
    openedAt: nowIso,
    closedAt: null,
    version: 1,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    session,
    sessionId,
    commit(writeTx: Transaction) {
      writeTx.set(sessionRef, session);
    },
  };
}

/**
 * Algorithm 7.2b: Allocate USD cash from Main Vault to an OPEN Teller drawer.
 * Posts DR TELLER_CASH / CR VAULT_CASH resolved via TELLER-OPS-01.
 */
export async function allocateVaultToTellerTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: AllocateVaultToTellerInput,
  dbOverride?: Firestore
): Promise<{
  session: TellerSessionDoc;
  journalEntryId: string;
  expectedCashMinor: bigint;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const amountMinor = parseBigIntInput(input.amountMinor, "amountMinor");
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Allocation amount must be strictly positive."
    );
  }
  const sessionId = input.sessionId?.trim() ?? "";
  if (!sessionId) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      "sessionId is required for vault allocation."
    );
  }
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:allocate`;
  const note = input.note?.trim() || "Vault-to-Teller float allocation";

  // === PHASE 1: ALL READS ===
  const sessionRef = epochDocFromCtx(db, ctx, "teller_sessions", sessionId);
  const [sessionSnap, resolved] = await Promise.all([
    tx.get(sessionRef),
    batchResolveProductGlsTx(
      tx,
      ctx,
      TELLER_PRODUCT_CODE,
      [
        { key: "vault", role: "VAULT_CASH", options: { assetCode: "USD" } },
        { key: "teller", role: "TELLER_CASH", options: { assetCode: "USD" } },
      ],
      db
    ),
  ]);

  if (!sessionSnap.exists) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      `Teller session ${sessionId} not found.`
    );
  }
  const session = sessionSnap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError(
      "TELLER_SHIFT_ALREADY_CLOSED",
      409,
      `Cannot allocate cash to closed teller shift ${session.sessionId}.`
    );
  }

  const vaultBalanceMinor = await readGlBalanceMinorTx(
    tx,
    ctx,
    session.officeId,
    resolved.vault.glCode,
    "USD",
    db
  );
  if (vaultBalanceMinor < amountMinor) {
    throw new BankingError(
      "VAULT_INSUFFICIENT_CASH",
      422,
      `Main vault USD balance (${vaultBalanceMinor}) is below allocation (${amountMinor}).`
    );
  }

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: session.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Vault-to-Teller allocation for shift ${session.sessionId}: ${note}`,
      sourceModule: "teller",
      sourceEntityId: session.sessionId,
      legs: [
        {
          glCode: resolved.teller.glCode,
          assetCode: "USD",
          side: "DEBIT",
          amountMinor,
          memo: `Teller drawer float ${session.tellerUserId}`,
        },
        {
          glCode: resolved.vault.glCode,
          assetCode: "USD",
          side: "CREDIT",
          amountMinor,
          memo: `Main vault cash dispatch`,
        },
      ],
    },
    db
  );

  // === PHASE 2: STATE TRANSITION ===
  const nextAllocated = BigInt(session.allocatedMinor) + amountMinor;
  const nextExpected = BigInt(session.expectedCashMinor) + amountMinor;
  const updatedSession: TellerSessionDoc = {
    ...session,
    allocatedMinor: nextAllocated.toString(10),
    expectedCashMinor: nextExpected.toString(10),
    version: session.version + 1,
  };

  const eventId = generateDeterministicDepositId("tce", idemKey);
  const eventRef = epochDocFromCtx(db, ctx, "teller_cash_events", eventId);
  const nowIso = ctx.nowIso || new Date().toISOString();
  const event: TellerCashEventDoc = {
    eventId,
    sessionId: session.sessionId,
    officeId: session.officeId,
    actorUserId: ctx.actorId,
    eventType: "ALLOCATE_TO_TELLER",
    assetCode: "USD",
    amountMinor: amountMinor.toString(10),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe.entryId,
    referenceId: session.sessionId,
    note,
    createdAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    session: updatedSession,
    journalEntryId: preparedJe.entryId,
    expectedCashMinor: nextExpected,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      writeTx.update(sessionRef, {
        allocatedMinor: updatedSession.allocatedMinor,
        expectedCashMinor: updatedSession.expectedCashMinor,
        version: updatedSession.version,
      });
      writeTx.set(eventRef, event);
    },
  };
}

/**
 * Algorithm 7.3: Close Teller Shift with exact BigInt Over/Short variance posting
 * and strict zero-leg omission when declaredCashMinor === 0n or expectedCashMinor === 0n.
 */
export async function closeTellerShiftTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CloseTellerShiftInput,
  dbOverride?: Firestore
): Promise<{
  session: TellerSessionDoc;
  sessionId: string;
  expectedCashMinor: bigint;
  declaredCashMinor: bigint;
  varianceMinor: bigint;
  journalEntryId: string | null;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const actual = parseBigIntInput(input.declaredCashMinor, "declaredCashMinor");
  if (actual < 0n) {
    throw new BankingError(
      "INVALID_DECLARED_CASH",
      400,
      "Declared physical cash cannot be negative."
    );
  }
  const sessionId = input.sessionId?.trim() ?? "";
  if (!sessionId) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      "sessionId is required to close a teller shift."
    );
  }
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:close-shift`;
  const note = input.note?.trim() || "End-of-shift physical drawer count";

  // === PHASE 1: ALL READS ===
  const sessionRef = epochDocFromCtx(db, ctx, "teller_sessions", sessionId);
  const [sessionSnap, resolved] = await Promise.all([
    tx.get(sessionRef),
    batchResolveProductGlsTx(
      tx,
      ctx,
      TELLER_PRODUCT_CODE,
      [
        { key: "vault", role: "VAULT_CASH", options: { assetCode: "USD" } },
        { key: "teller", role: "TELLER_CASH", options: { assetCode: "USD" } },
        {
          key: "variance",
          role: "CASH_VARIANCE",
          options: { assetCode: "USD" },
        },
      ],
      db
    ),
  ]);

  if (!sessionSnap.exists) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      `Teller session ${sessionId} not found.`
    );
  }
  const session = sessionSnap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError(
      "TELLER_SHIFT_ALREADY_CLOSED",
      409,
      `Shift ${session.sessionId} is already CLOSED.`
    );
  }

  // Recompute expected cash from canonical Fineract M04 identity
  const expected =
    BigInt(session.allocatedMinor) +
    BigInt(session.cashInMinor) -
    BigInt(session.cashOutMinor);
  if (expected !== BigInt(session.expectedCashMinor)) {
    throw new BankingError(
      "TELLER_INVARIANT_CORRUPTION",
      500,
      `Stored expectedCashMinor (${session.expectedCashMinor}) diverged from drawer identity (${expected}).`
    );
  }

  const variance = actual - expected; // negative = shortage, positive = overage

  // Build balanced legs with strict zero-leg omission
  const legs: JournalLegInput[] = [];
  if (expected === 0n && actual === 0n) {
    // Drawer is already zero and declared zero: no GL movement needed
  } else if (actual === expected) {
    legs.push({
      glCode: resolved.vault.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: actual,
      memo: `Return teller drawer cash to vault`,
    });
    legs.push({
      glCode: resolved.teller.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: expected,
      memo: `Zero out teller drawer ${session.sessionId}`,
    });
  } else if (actual < expected) {
    // Cash Shortage: shortage = expected - actual > 0n
    const shortage = expected - actual;
    if (actual > 0n) {
      // Zero-leg safety: ONLY emit DR VAULT_CASH when actual > 0n
      legs.push({
        glCode: resolved.vault.glCode,
        assetCode: "USD",
        side: "DEBIT",
        amountMinor: actual,
        memo: `Physical cash returned to vault`,
      });
    }
    legs.push({
      glCode: resolved.variance.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: shortage,
      memo: `Teller cash shortage variance`,
    });
    legs.push({
      glCode: resolved.teller.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: expected,
      memo: `Zero out teller drawer ${session.sessionId}`,
    });
  } else {
    // Cash Overage: overage = actual - expected > 0n
    const overage = actual - expected;
    legs.push({
      glCode: resolved.vault.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: actual,
      memo: `Physical cash returned to vault (incl. overage)`,
    });
    if (expected > 0n) {
      legs.push({
        glCode: resolved.teller.glCode,
        assetCode: "USD",
        side: "CREDIT",
        amountMinor: expected,
        memo: `Zero out teller drawer ${session.sessionId}`,
      });
    }
    legs.push({
      glCode: resolved.variance.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: overage,
      memo: `Teller cash overage variance`,
    });
  }

  let preparedJe: PreparedJournal | null = null;
  if (legs.length > 0) {
    preparedJe = await prepareJournalEntryTx(
      tx,
      ctx,
      {
        officeId: session.officeId,
        effectiveDate: ctx.businessDate,
        idempotencyKey: idemKey,
        description: `Teller shift close ${session.sessionId} (expected=${expected}, actual=${actual}, variance=${variance}): ${note}`,
        sourceModule: "teller",
        sourceEntityId: session.sessionId,
        legs,
      },
      db
    );
  }

  const nowIso = ctx.nowIso || new Date().toISOString();
  const updatedSession: TellerSessionDoc = {
    ...session,
    status: "CLOSED",
    settledMinor: actual.toString(10),
    expectedCashMinor: "0",
    declaredCashMinor: actual.toString(10),
    varianceMinor: variance.toString(10),
    closeJournalEntryId: preparedJe ? preparedJe.entryId : null,
    closedAt: nowIso,
    version: session.version + 1,
  };

  const eventId = generateDeterministicDepositId("tce", idemKey);
  const eventRef = epochDocFromCtx(db, ctx, "teller_cash_events", eventId);
  const event: TellerCashEventDoc = {
    eventId,
    sessionId: session.sessionId,
    officeId: session.officeId,
    actorUserId: ctx.actorId,
    eventType: "SHIFT_CLOSE_SETTLEMENT",
    assetCode: "USD",
    amountMinor: actual.toString(10),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe ? preparedJe.entryId : "NONE_ZERO_BALANCE",
    referenceId: session.sessionId,
    note,
    createdAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    session: updatedSession,
    sessionId: session.sessionId,
    expectedCashMinor: expected,
    declaredCashMinor: actual,
    varianceMinor: variance,
    journalEntryId: preparedJe ? preparedJe.entryId : null,
    commit(writeTx: Transaction) {
      if (preparedJe) {
        preparedJe.commit(writeTx);
      }
      writeTx.update(sessionRef, {
        status: updatedSession.status,
        settledMinor: updatedSession.settledMinor,
        expectedCashMinor: updatedSession.expectedCashMinor,
        declaredCashMinor: updatedSession.declaredCashMinor,
        varianceMinor: updatedSession.varianceMinor,
        closeJournalEntryId: updatedSession.closeJournalEntryId,
        closedAt: updatedSession.closedAt,
        version: updatedSession.version,
      });
      writeTx.set(eventRef, event);
    },
  };
}

/**
 * Algorithm 7.6 (LOCKED Cross-Module Hook for Steps 07–10):
 * Composable 2-phase teller cash drawer mutation.
 * Phase 1: Reads teller_sessions/{sessionId}.
 * Phase 2: Enforces OPEN status and drawer netCash >= 0n.
 * Phase 3: Returns synchronous commit(tx) closure updating session + inserting teller_cash_events.
 */
export async function prepareTellerCashDeltaTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: {
    sessionId: string;
    deltaMinor: bigint;
    referenceId: string;
    note: string;
    journalEntryId: string;
  },
  dbOverride?: Firestore
): Promise<
  PreparedSubLedgerMutation & {
    session: TellerSessionDoc;
    nextExpectedCashMinor: bigint;
  }
> {
  if (input.deltaMinor === 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Teller cash delta cannot be zero."
    );
  }
  const db = resolveDb(dbOverride);
  const sessionRef = epochDocFromCtx(
    db,
    ctx,
    "teller_sessions",
    input.sessionId
  );
  const snap = await tx.get(sessionRef);
  if (!snap.exists) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      `Teller session ${input.sessionId} not found.`
    );
  }
  const session = snap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError(
      "TELLER_SHIFT_ALREADY_CLOSED",
      409,
      `Teller session ${session.sessionId} is CLOSED.`
    );
  }

  const curExpected = BigInt(session.expectedCashMinor);
  const nextExpectedCashMinor = curExpected + input.deltaMinor;
  if (nextExpectedCashMinor < 0n) {
    throw new BankingError(
      "TELLER_INSUFFICIENT_DRAWER_CASH",
      422,
      `Drawer netCash (${curExpected}) is insufficient for cash-out (${-input.deltaMinor}).`
    );
  }

  const isCashIn = input.deltaMinor > 0n;
  const absDelta = isCashIn ? input.deltaMinor : -input.deltaMinor;
  const nextCashIn = isCashIn
    ? BigInt(session.cashInMinor) + absDelta
    : BigInt(session.cashInMinor);
  const nextCashOut = isCashIn
    ? BigInt(session.cashOutMinor)
    : BigInt(session.cashOutMinor) + absDelta;

  const eventId = generateDeterministicDepositId(
    "tce",
    `${input.journalEntryId}:${session.sessionId}`
  );
  const eventRef = epochDocFromCtx(db, ctx, "teller_cash_events", eventId);
  const nowIso = ctx.nowIso || new Date().toISOString();

  return {
    session,
    nextExpectedCashMinor,
    summary: {
      sessionId: session.sessionId,
      nextExpectedCashMinor: nextExpectedCashMinor.toString(10),
    },
    commit(writeTx: Transaction) {
      writeTx.update(sessionRef, {
        cashInMinor: nextCashIn.toString(10),
        cashOutMinor: nextCashOut.toString(10),
        expectedCashMinor: nextExpectedCashMinor.toString(10),
        version: session.version + 1,
      });
      writeTx.set(eventRef, {
        eventId,
        sessionId: session.sessionId,
        officeId: session.officeId,
        actorUserId: ctx.actorId,
        eventType: isCashIn ? "CASH_IN" : "CASH_OUT",
        assetCode: "USD",
        amountMinor: absDelta.toString(10),
        businessDate: ctx.businessDate,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        createdAt: nowIso,
      } satisfies TellerCashEventDoc);
    },
  };
}

/**
 * Helper used before dispatching TELLER_SHIFT:CLOSE to determine signed varianceMinor
 * for Maker-Checker threshold gating (|varianceMinor| >= 5000n).
 */
export async function computeShiftCloseVariance(
  ctx: ExecutionContext,
  sessionId: string,
  declaredCashMinor: bigint,
  dbOverride?: Firestore
): Promise<{ expectedCashMinor: bigint; varianceMinor: bigint }> {
  const db = resolveDb(dbOverride);
  const snap = await epochDocFromCtx(
    db,
    ctx,
    "teller_sessions",
    sessionId.trim()
  ).get();
  if (!snap.exists) {
    throw new BankingError(
      "TELLER_SESSION_NOT_FOUND",
      404,
      `Teller session ${sessionId} not found.`
    );
  }
  const session = snap.data() as TellerSessionDoc;
  const expected =
    BigInt(session.allocatedMinor) +
    BigInt(session.cashInMinor) -
    BigInt(session.cashOutMinor);
  return {
    expectedCashMinor: expected,
    varianceMinor: declaredCashMinor - expected,
  };
}

/**
 * Verifies the exact Gold Reserve Coverage Identity dynamically via GLD-CUST-01:
 *   1. GL(VAULT_BULLION, GOLD_G) >= GL(CUSTODY_LIABILITY, GOLD_G) + GL(HOLD_ESCROW, GOLD_G)
 *   2. GL(VAULT_BULLION, GOLD_G) === GL(CUSTODY_LIABILITY, GOLD_G) + GL(HOLD_ESCROW, GOLD_G) + CR_Balance(OPENING_CONTRA, GOLD_G)
 */
export async function computeGoldReserveCoverage(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<GoldReserveCoverageSnapshot> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const [goldMap, goldBalancesSnap] = await Promise.all([
    loadProductGlMappingTx(null, ctx, GOLD_PRODUCT_CODE, db),
    epochColFromCtx(db, ctx, "gl_balances")
      .where("assetCode", "==", "GOLD_G")
      .get(),
  ]);

  const vaultGl = goldMap.roleBindings.VAULT_BULLION!;
  const custodyGl = goldMap.roleBindings.CUSTODY_LIABILITY!;
  const holdGl = goldMap.roleBindings.HOLD_ESCROW!;
  const contraGl = goldMap.roleBindings.OPENING_CONTRA!;

  let vaultGoldMinor = 0n;
  let custodyLiabilityMinor = 0n;
  let holdEscrowGoldMinor = 0n;
  let proprietaryContraCreditMinor = 0n;

  for (const doc of goldBalancesSnap.docs) {
    const bal = doc.data() as GlBalanceDoc;
    if (bal.officeId !== targetOffice) continue;
    if (bal.glCode === vaultGl) {
      vaultGoldMinor += BigInt(bal.netBalanceMinor);
    } else if (bal.glCode === custodyGl) {
      custodyLiabilityMinor += BigInt(bal.netBalanceMinor);
    } else if (bal.glCode === holdGl) {
      holdEscrowGoldMinor += BigInt(bal.netBalanceMinor);
    } else if (bal.glCode === contraGl) {
      // OPENING_CONTRA (1930) is DEBIT-normal, so its credit balance is creditTotal - debitTotal
      proprietaryContraCreditMinor +=
        BigInt(bal.creditTotalMinor) - BigInt(bal.debitTotalMinor);
    }
  }

  const totalCustomerGoldMinor = custodyLiabilityMinor + holdEscrowGoldMinor;
  const coverageHealthy = vaultGoldMinor >= totalCustomerGoldMinor;
  const exactIdentityBalanced =
    vaultGoldMinor === totalCustomerGoldMinor + proprietaryContraCreditMinor;

  return {
    officeId: targetOffice,
    vaultBullionGlCode: vaultGl,
    custodyLiabilityGlCode: custodyGl,
    holdEscrowGlCode: holdGl,
    openingContraGlCode: contraGl,
    vaultGoldMinor,
    custodyLiabilityMinor,
    holdEscrowGoldMinor,
    totalCustomerGoldMinor,
    proprietaryContraCreditMinor,
    coverageHealthy,
    exactIdentityBalanced,
  };
}

export async function listTellerSessions(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<TellerSessionDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "teller_sessions")
    .where("officeId", "==", targetOffice)
    .get();
  return snap.docs
    .map((d) => d.data() as TellerSessionDoc)
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt));
}

export async function listTellerCashEvents(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<TellerCashEventDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "teller_cash_events")
    .where("officeId", "==", targetOffice)
    .get();
  return snap.docs
    .map((d) => d.data() as TellerCashEventDoc)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getDepositsTellerControlBalances(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<{
  vaultUsdGlCode: string;
  vaultUsdMinor: bigint;
  tellerUsdGlCode: string;
  tellerUsdMinor: bigint;
  wadiahDepositGlCode: string;
  wadiahDepositMinor: bigint;
  holdEscrowUsdGlCode: string;
  holdEscrowUsdMinor: bigint;
  cashVarianceGlCode: string;
  cashVarianceMinor: bigint;
  feeIncomeGlCode: string;
  feeIncomeMinor: bigint;
  goldReserve: GoldReserveCoverageSnapshot;
}> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;

  const [tellerMap, wadiahMap, usdBalancesSnap, goldReserve] =
    await Promise.all([
      loadProductGlMappingTx(null, ctx, TELLER_PRODUCT_CODE, db),
      loadProductGlMappingTx(null, ctx, "WAD-USD-01", db),
      epochColFromCtx(db, ctx, "gl_balances")
        .where("assetCode", "==", "USD")
        .get(),
      computeGoldReserveCoverage(ctx, targetOffice, db),
    ]);

  const vaultUsdGlCode = tellerMap.roleBindings.VAULT_CASH!;
  const tellerUsdGlCode = tellerMap.roleBindings.TELLER_CASH!;
  const cashVarianceGlCode = tellerMap.roleBindings.CASH_VARIANCE!;
  const wadiahDepositGlCode = wadiahMap.roleBindings.DEPOSIT_CONTROL!;
  const holdEscrowUsdGlCode = wadiahMap.roleBindings.HOLD_ESCROW!;
  const feeIncomeGlCode = wadiahMap.roleBindings.FEE_INCOME!;

  const balByGl = new Map<string, bigint>();
  for (const doc of usdBalancesSnap.docs) {
    const b = doc.data() as GlBalanceDoc;
    if (b.officeId !== targetOffice) continue;
    balByGl.set(b.glCode, BigInt(b.netBalanceMinor));
  }

  return {
    vaultUsdGlCode,
    vaultUsdMinor: balByGl.get(vaultUsdGlCode) ?? 0n,
    tellerUsdGlCode,
    tellerUsdMinor: balByGl.get(tellerUsdGlCode) ?? 0n,
    wadiahDepositGlCode,
    wadiahDepositMinor: balByGl.get(wadiahDepositGlCode) ?? 0n,
    holdEscrowUsdGlCode,
    holdEscrowUsdMinor: balByGl.get(holdEscrowUsdGlCode) ?? 0n,
    cashVarianceGlCode,
    cashVarianceMinor: balByGl.get(cashVarianceGlCode) ?? 0n,
    feeIncomeGlCode,
    feeIncomeMinor: balByGl.get(feeIncomeGlCode) ?? 0n,
    goldReserve,
  };
}

export type { DepositAssetCode };
