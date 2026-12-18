import "server-only";
import { randomUUID } from "node:crypto";
import type {
  DocumentReference,
  Firestore,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDoc,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { AssetCode } from "@/lib/money";
import type {
  AccountingRuleDoc,
  AllowedAssetSpec,
  GlAccountDoc,
  GlBalanceDoc,
  JournalEntryDoc,
  JournalIdempotencyDoc,
  JournalLegInput,
  JournalLegPersisted,
  NormalSide,
  PostJournalInput,
  PreparedJournalEntry,
  PreparedJournalReversal,
  ReverseJournalInput,
} from "./types";

export const SELINGER_BRIDGE_GL_CODE = "1910";

function isAssetAllowed(
  allowedAssets: readonly AllowedAssetSpec[],
  assetCode: AssetCode
): boolean {
  return allowedAssets.includes("*") || allowedAssets.includes(assetCode);
}

/**
 * Computes netBalanceMinor according to account.normalSide.
 */
export function computeNormalNetBalance(
  normalSide: NormalSide,
  debitTotal: bigint,
  creditTotal: bigint
): bigint {
  return normalSide === "DEBIT"
    ? debitTotal - creditTotal
    : creditTotal - debitTotal;
}

/**
 * Helper to construct a balanced 4-leg Selinger Multi-Asset Conversion entry via GL 1910.
 * Asset Out (e.g. USD paid) and Asset In (e.g. GOLD_G received) each balance independently to 0n.
 */
export function buildSelingerConversionLegs(params: {
  assetOut: AssetCode;
  amountOutMinor: bigint;
  sourceGlCode: string;
  assetIn: AssetCode;
  amountInMinor: bigint;
  targetGlCode: string;
  memo?: string;
}): JournalLegInput[] {
  if (params.assetOut === params.assetIn) {
    throw new BankingError(
      "SELINGER_SAME_ASSET_CONVERSION",
      400,
      `Selinger conversion bridge requires two distinct assets, got ${params.assetOut}.`
    );
  }
  const suffix = params.memo ? ` — ${params.memo}` : "";
  return [
    {
      glCode: SELINGER_BRIDGE_GL_CODE,
      assetCode: params.assetOut,
      side: "DEBIT",
      amountMinor: params.amountOutMinor,
      memo: `Bridge ${params.assetOut} leg${suffix}`,
    },
    {
      glCode: params.sourceGlCode,
      assetCode: params.assetOut,
      side: "CREDIT",
      amountMinor: params.amountOutMinor,
      memo: `Outflow ${params.assetOut}${suffix}`,
    },
    {
      glCode: params.targetGlCode,
      assetCode: params.assetIn,
      side: "DEBIT",
      amountMinor: params.amountInMinor,
      memo: `Inflow ${params.assetIn}${suffix}`,
    },
    {
      glCode: SELINGER_BRIDGE_GL_CODE,
      assetCode: params.assetIn,
      side: "CREDIT",
      amountMinor: params.amountInMinor,
      memo: `Bridge ${params.assetIn} leg${suffix}`,
    },
  ];
}

/**
 * PHASE 1 (Firestore Reads) + PHASE 2 (Pure BigInt Validation & Delta Consolidation)
 * Performs ZERO Firestore writes. Safe to compose inside approveCommand or domain transactions.
 */
export async function prepareJournalEntryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: PostJournalInput,
  dbOverride?: Firestore
): Promise<PreparedJournalEntry> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const officeId = input.officeId ?? ctx.officeId;
  const effectiveDate = input.effectiveDate ?? ctx.businessDate;
  const isManual = input.isManual ?? false;

  // --- Structural Pre-Validation (Pure, before any IO) ---
  if (!input.idempotencyKey || input.idempotencyKey.trim().length === 0) {
    throw new BankingError(
      "MISSING_IDEMPOTENCY_KEY",
      400,
      "Journal entry requires a non-empty idempotencyKey."
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    throw new BankingError(
      "INVALID_EFFECTIVE_DATE",
      400,
      `Invalid ISO date "${effectiveDate}".`
    );
  }
  if (effectiveDate > ctx.businessDate) {
    throw new BankingError(
      "FUTURE_DATE_FORBIDDEN",
      400,
      `Journal effectiveDate ${effectiveDate} cannot exceed current businessDate ${ctx.businessDate}.`
    );
  }
  if (!input.legs || input.legs.length < 2) {
    throw new BankingError(
      "EMPTY_OR_SINGLE_LEG",
      400,
      "Journal entry requires at least 2 legs."
    );
  }

  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i];
    if (leg.amountMinor <= 0n) {
      throw new BankingError(
        "NON_POSITIVE_LEG_AMOUNT",
        400,
        `Leg #${i + 1} (${leg.glCode}/${leg.assetCode}) amountMinor must be > 0n.`
      );
    }
  }

  // Canonical hash for idempotency payload verification
  const canonicalPayload = canonicalizeJson({
    officeId,
    effectiveDate,
    sourceModule: input.sourceModule,
    sourceEntityId: input.sourceEntityId ?? null,
    accountingRuleId: input.accountingRuleId ?? null,
    isManual,
    legs: input.legs.map((l) => ({
      glCode: l.glCode,
      assetCode: l.assetCode,
      side: l.side,
      amountMinor: l.amountMinor.toString(10),
    })),
  });
  const payloadSha256 = sha256Hex(canonicalPayload);
  const idemDocId = sha256Hex(`${officeId}::${input.idempotencyKey}`);

  // --- Deduplicate GL Account Keys and Balance Keys BEFORE tx.getAll(...) ---
  const uniqueGlCodes = Array.from(
    new Set(input.legs.map((l) => l.glCode))
  ).sort();
  const uniqueBalanceKeys = Array.from(
    new Set(input.legs.map((l) => `${officeId}__${l.glCode}__${l.assetCode}`))
  ).sort();

  // --- PHASE 1: ALL FIRESTORE READS (ZERO WRITES) ---
  const idemRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "journal_idempotency",
    idemDocId
  );
  const latestClosureRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    `${officeId}__LATEST`
  );
  const ruleRef = input.accountingRuleId
    ? epochDoc(
        db,
        ctx.tenantId,
        ctx.epochId,
        "accounting_rules",
        input.accountingRuleId
      )
    : null;

  const glRefs = uniqueGlCodes.map((code) =>
    epochDoc(db, ctx.tenantId, ctx.epochId, "gl_accounts", code)
  );
  const balanceRefs = uniqueBalanceKeys.map((key) =>
    epochDoc(db, ctx.tenantId, ctx.epochId, "gl_balances", key)
  );

  const staticRefs: DocumentReference[] = [idemRef, latestClosureRef];
  if (ruleRef) staticRefs.push(ruleRef);

  const allSnaps = await tx.getAll(...staticRefs, ...glRefs, ...balanceRefs);

  let cursor = 0;
  const idemSnap = allSnaps[cursor++];
  const latestClosureSnap = allSnaps[cursor++];
  const ruleSnap = ruleRef ? allSnaps[cursor++] : null;
  const glSnaps = allSnaps.slice(cursor, cursor + glRefs.length);
  cursor += glRefs.length;
  const balanceSnaps = allSnaps.slice(cursor, cursor + balanceRefs.length);

  // --- PHASE 2: IDEMPOTENCY REPLAY, CLOSURE GATE, RULE & BALANCE VALIDATION ---
  if (idemSnap.exists) {
    const existingIdem = idemSnap.data() as JournalIdempotencyDoc;
    if (existingIdem.payloadSha256 !== payloadSha256) {
      throw new BankingError(
        "IDEMPOTENCY_PAYLOAD_MISMATCH",
        409,
        `Idempotency key "${input.idempotencyKey}" already used with a different journal payload.`
      );
    }
    return {
      entryId: existingIdem.entryId,
      idempotentReplay: true,
      effectiveDate,
      officeId,
      legsCount: input.legs.length,
      commit: () => {
        // No-op on idempotent replay
      },
    };
  }

  // GL Closure Hard Gate: transactionDate MUST be strictly greater than latestClosureDate
  if (latestClosureSnap.exists) {
    const closureData = latestClosureSnap.data() as {
      latestClosingDate: string | null;
    };
    if (
      closureData.latestClosingDate &&
      effectiveDate <= closureData.latestClosingDate
    ) {
      throw new BankingError(
        "ACCOUNTING_CLOSED",
        409,
        `Accounting period is closed for office ${officeId} through ${closureData.latestClosingDate}; cannot post on ${effectiveDate}.`,
        {
          officeId,
          effectiveDate,
          latestClosingDate: closureData.latestClosingDate,
        }
      );
    }
  }

  // Validate every referenced GL Account
  const glByCode = new Map<string, GlAccountDoc>();
  for (let i = 0; i < uniqueGlCodes.length; i++) {
    const code = uniqueGlCodes[i];
    const snap = glSnaps[i];
    if (!snap.exists) {
      throw new BankingError(
        "GL_ACCOUNT_NOT_FOUND",
        404,
        `GL account ${code} does not exist.`
      );
    }
    const acc = snap.data() as GlAccountDoc;
    if (acc.usage !== "DETAIL") {
      throw new BankingError(
        "GL_ACCOUNT_NOT_DETAIL",
        400,
        `GL account ${code} is HEADER; only DETAIL accounts accept postings.`
      );
    }
    if (acc.disabled) {
      throw new BankingError(
        "GL_ACCOUNT_DISABLED",
        409,
        `GL account ${code} is disabled.`
      );
    }
    if (isManual && !acc.manualEntriesAllowed) {
      throw new BankingError(
        "GL_MANUAL_ENTRY_FORBIDDEN",
        403,
        `Manual journal entries are forbidden on control account ${code} (${acc.name}).`
      );
    }
    glByCode.set(code, acc);
  }

  // Validate optional Accounting Rule constraints
  if (ruleRef) {
    if (!ruleSnap || !ruleSnap.exists) {
      throw new BankingError(
        "ACCOUNTING_RULE_NOT_FOUND",
        404,
        `Accounting rule ${input.accountingRuleId} not found.`
      );
    }
    const rule = ruleSnap.data() as AccountingRuleDoc;
    if (rule.disabled) {
      throw new BankingError(
        "ACCOUNTING_RULE_DISABLED",
        409,
        `Accounting rule ${rule.ruleId} is disabled.`
      );
    }
    if (rule.officeId !== null && rule.officeId !== officeId) {
      throw new BankingError(
        "ACCOUNTING_RULE_OFFICE_MISMATCH",
        400,
        `Rule ${rule.ruleId} is scoped to office ${rule.officeId}.`
      );
    }
    const debitLegs = input.legs.filter((l) => l.side === "DEBIT");
    const creditLegs = input.legs.filter((l) => l.side === "CREDIT");
    if (!rule.allowMultipleDebits && debitLegs.length > 1) {
      throw new BankingError(
        "ACCOUNTING_RULE_VIOLATION",
        400,
        `Rule ${rule.ruleId} forbids multiple debit legs.`
      );
    }
    if (!rule.allowMultipleCredits && creditLegs.length > 1) {
      throw new BankingError(
        "ACCOUNTING_RULE_VIOLATION",
        400,
        `Rule ${rule.ruleId} forbids multiple credit legs.`
      );
    }
    for (const leg of debitLegs) {
      const acc = glByCode.get(leg.glCode)!;
      if (rule.debitGlCode && leg.glCode !== rule.debitGlCode) {
        throw new BankingError(
          "ACCOUNTING_RULE_VIOLATION",
          400,
          `Rule ${rule.ruleId} requires debit GL ${rule.debitGlCode}.`
        );
      }
      if (rule.debitTagCode && acc.tagCode !== rule.debitTagCode) {
        throw new BankingError(
          "ACCOUNTING_RULE_VIOLATION",
          400,
          `Rule ${rule.ruleId} requires debit tag ${rule.debitTagCode}.`
        );
      }
    }
    for (const leg of creditLegs) {
      const acc = glByCode.get(leg.glCode)!;
      if (rule.creditGlCode && leg.glCode !== rule.creditGlCode) {
        throw new BankingError(
          "ACCOUNTING_RULE_VIOLATION",
          400,
          `Rule ${rule.ruleId} requires credit GL ${rule.creditGlCode}.`
        );
      }
      if (rule.creditTagCode && acc.tagCode !== rule.creditTagCode) {
        throw new BankingError(
          "ACCOUNTING_RULE_VIOLATION",
          400,
          `Rule ${rule.ruleId} requires credit tag ${rule.creditTagCode}.`
        );
      }
    }
  }

  // Per-Asset Zero-Sum Balance Check + Duplicate-Leg Delta Consolidation
  const assetTotalsMap = new Map<AssetCode, { debit: bigint; credit: bigint }>();
  const consolidatedDeltas = new Map<
    string,
    {
      glCode: string;
      assetCode: AssetCode;
      debitDelta: bigint;
      creditDelta: bigint;
    }
  >();
  const persistedLegs: JournalLegPersisted[] = [];

  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i];
    const acc = glByCode.get(leg.glCode)!;

    if (!isAssetAllowed(acc.allowedAssets, leg.assetCode)) {
      throw new BankingError(
        "GL_ASSET_NOT_ALLOWED",
        400,
        `Asset ${leg.assetCode} is not permitted on GL account ${leg.glCode} (allowed: ${acc.allowedAssets.join(",")}).`
      );
    }

    const assetAgg = assetTotalsMap.get(leg.assetCode) ?? {
      debit: 0n,
      credit: 0n,
    };
    if (leg.side === "DEBIT") assetAgg.debit += leg.amountMinor;
    else assetAgg.credit += leg.amountMinor;
    assetTotalsMap.set(leg.assetCode, assetAgg);

    const balKey = `${officeId}__${leg.glCode}__${leg.assetCode}`;
    const delta = consolidatedDeltas.get(balKey) ?? {
      glCode: leg.glCode,
      assetCode: leg.assetCode,
      debitDelta: 0n,
      creditDelta: 0n,
    };
    if (leg.side === "DEBIT") delta.debitDelta += leg.amountMinor;
    else delta.creditDelta += leg.amountMinor;
    consolidatedDeltas.set(balKey, delta);

    persistedLegs.push({
      lineNo: i + 1,
      glCode: leg.glCode,
      glName: acc.name,
      assetCode: leg.assetCode,
      side: leg.side,
      amountMinor: leg.amountMinor.toString(10),
      memo: leg.memo ?? null,
    });
  }

  // Strict Selinger / Multi-Asset Invariant: EVERY asset present MUST balance to 0n independently
  const assetTotalsSerialized: Record<
    string,
    { debitMinor: string; creditMinor: string }
  > = {};
  for (const [assetCode, agg] of assetTotalsMap.entries()) {
    if (agg.debit !== agg.credit) {
      throw new BankingError(
        "UNBALANCED_JOURNAL_PER_ASSET",
        400,
        `Unbalanced journal for asset ${assetCode}: DR ${agg.debit} !== CR ${agg.credit}.`,
        {
          assetCode,
          debitMinor: agg.debit.toString(10),
          creditMinor: agg.credit.toString(10),
        }
      );
    }
    assetTotalsSerialized[assetCode] = {
      debitMinor: agg.debit.toString(10),
      creditMinor: agg.credit.toString(10),
    };
  }

  // Map existing balance snapshots by balanceKey
  const existingBalances = new Map<string, GlBalanceDoc | null>();
  for (let i = 0; i < uniqueBalanceKeys.length; i++) {
    existingBalances.set(
      uniqueBalanceKeys[i],
      balanceSnaps[i].exists ? (balanceSnaps[i].data() as GlBalanceDoc) : null
    );
  }

  const nowIso = new Date().toISOString();
  const entryId = `JE-${effectiveDate.replace(/-/g, "")}-${randomUUID()
    .slice(0, 8)
    .toUpperCase()}`;
  const entryRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "journal_entries",
    entryId
  );

  const entryDoc: JournalEntryDoc = {
    entryId,
    idempotencyKey: input.idempotencyKey,
    officeId,
    effectiveDate,
    postedAtIso: nowIso,
    postedByActorId: ctx.actorId,
    sourceModule: input.sourceModule,
    sourceEntityId: input.sourceEntityId ?? null,
    commandId: input.commandId ?? null,
    accountingRuleId: input.accountingRuleId ?? null,
    isManual,
    description: input.description,
    status: "POSTED",
    reversesTransactionId: input.reversesTransactionId ?? null,
    reversedByTransactionId: null,
    reversedAtIso: null,
    assetTotals: assetTotalsSerialized,
    legs: persistedLegs,
    version: 1,
  };

  const idemDoc: JournalIdempotencyDoc = {
    idempotencyKey: input.idempotencyKey,
    entryId,
    payloadSha256,
    createdAtIso: nowIso,
  };

  // Pre-compute final GlBalanceDoc payloads (AT MOST ONE write per unique balanceKey)
  const balanceWrites: Array<{ ref: DocumentReference; doc: GlBalanceDoc }> = [];
  for (const [balKey, delta] of consolidatedDeltas.entries()) {
    const prev = existingBalances.get(balKey);
    const acc = glByCode.get(delta.glCode)!;
    const prevDebit = prev ? BigInt(prev.debitTotalMinor) : 0n;
    const prevCredit = prev ? BigInt(prev.creditTotalMinor) : 0n;
    const nextDebit = prevDebit + delta.debitDelta;
    const nextCredit = prevCredit + delta.creditDelta;
    const nextNet = computeNormalNetBalance(
      acc.normalSide,
      nextDebit,
      nextCredit
    );

    balanceWrites.push({
      ref: epochDoc(db, ctx.tenantId, ctx.epochId, "gl_balances", balKey),
      doc: {
        balanceKey: balKey,
        officeId,
        glCode: delta.glCode,
        assetCode: delta.assetCode,
        debitTotalMinor: nextDebit.toString(10),
        creditTotalMinor: nextCredit.toString(10),
        netBalanceMinor: nextNet.toString(10),
        lastEntryId: entryId,
        lastEffectiveDate: effectiveDate,
        version: (prev?.version ?? 0) + 1,
        updatedAtIso: nowIso,
      },
    });
  }

  return {
    entryId,
    idempotentReplay: false,
    effectiveDate,
    officeId,
    legsCount: persistedLegs.length,
    // --- PHASE 3: WRITES ONLY ---
    commit: (commitTx: Transaction) => {
      commitTx.set(entryRef, entryDoc);
      commitTx.set(idemRef, idemDoc);
      for (const write of balanceWrites) {
        commitTx.set(write.ref, write.doc);
      }
    },
  };
}

/**
 * Standalone convenience wrapper opening ONE Firestore transaction.
 */
export async function postJournalEntry(
  ctx: ExecutionContext,
  input: PostJournalInput
): Promise<{ entryId: string; idempotentReplay: boolean }> {
  const { db } = getFirebaseAdmin();
  return db.runTransaction(async (tx) => {
    const prepared = await prepareJournalEntryTx(tx, ctx, input, db);
    prepared.commit(tx);
    return {
      entryId: prepared.entryId,
      idempotentReplay: prepared.idempotentReplay,
    };
  });
}

/**
 * Linked Mirror Reversal Engine (2-Phase Composable):
 * Flips every leg DEBIT <-> CREDIT verbatim, links reversesTransactionId / reversedByTransactionId,
 * and rejects double-reversals (ALREADY_REVERSED) and reversing a reversal (CANNOT_REVERSE_REVERSAL).
 */
export async function prepareReverseJournalEntryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ReverseJournalInput,
  dbOverride?: Firestore
): Promise<PreparedJournalReversal> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const originalRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "journal_entries",
    input.originalEntryId
  );
  const originalSnap = await tx.get(originalRef);

  if (!originalSnap.exists) {
    throw new BankingError(
      "JOURNAL_NOT_FOUND",
      404,
      `Journal entry ${input.originalEntryId} does not exist.`
    );
  }
  const original = originalSnap.data() as JournalEntryDoc;

  if (
    original.status === "REVERSED" ||
    original.reversedByTransactionId !== null
  ) {
    throw new BankingError(
      "ALREADY_REVERSED",
      409,
      `Journal entry ${original.entryId} was already reversed by ${original.reversedByTransactionId}.`
    );
  }
  if (original.reversesTransactionId !== null) {
    throw new BankingError(
      "CANNOT_REVERSE_REVERSAL",
      409,
      `Journal entry ${original.entryId} is itself a reversal of ${original.reversesTransactionId} and cannot be reversed.`
    );
  }

  const reversalDate = input.reversalDate ?? ctx.businessDate;
  const latestClosureRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "gl_closures",
    `${original.officeId}__LATEST`
  );
  const latestClosureSnap = await tx.get(latestClosureRef);
  if (latestClosureSnap.exists) {
    const closure = latestClosureSnap.data() as {
      latestClosingDate: string | null;
    };
    if (
      closure.latestClosingDate &&
      original.effectiveDate <= closure.latestClosingDate
    ) {
      throw new BankingError(
        "ACCOUNTING_CLOSED",
        409,
        `Cannot reverse journal ${original.entryId} dated ${original.effectiveDate} inside closed period <= ${closure.latestClosingDate}.`
      );
    }
  }

  const mirrorLegs: JournalLegInput[] = original.legs.map((leg) => ({
    glCode: leg.glCode,
    assetCode: leg.assetCode,
    side: leg.side === "DEBIT" ? "CREDIT" : "DEBIT",
    amountMinor: BigInt(leg.amountMinor),
    memo: `Mirror reversal of ${original.entryId} line ${leg.lineNo}: ${input.reason}`,
  }));

  const preparedMirror = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      idempotencyKey: input.idempotencyKey,
      officeId: original.officeId,
      effectiveDate: reversalDate,
      sourceModule: "REVERSAL",
      sourceEntityId: original.entryId,
      commandId: input.commandId,
      isManual: false, // Mirror reversals bypass manualEntriesAllowed so system journals can be reversed
      description: `Mirror Reversal of ${original.entryId}: ${input.reason}`,
      legs: mirrorLegs,
      reversesTransactionId: original.entryId,
    },
    db
  );

  const nowIso = new Date().toISOString();
  return {
    reversalEntryId: preparedMirror.entryId,
    originalEntryId: original.entryId,
    idempotentReplay: preparedMirror.idempotentReplay,
    commit: (commitTx: Transaction) => {
      if (preparedMirror.idempotentReplay) return;
      preparedMirror.commit(commitTx);
      commitTx.set(
        originalRef,
        {
          status: "REVERSED",
          reversedByTransactionId: preparedMirror.entryId,
          reversedAtIso: nowIso,
          version: original.version + 1,
        },
        { merge: true }
      );
    },
  };
}

/**
 * Standalone convenience wrapper to mirror-reverse a posted journal entry in ONE Firestore transaction.
 */
export async function reverseJournalEntry(
  ctx: ExecutionContext,
  input: ReverseJournalInput
): Promise<{
  reversalEntryId: string;
  originalEntryId: string;
  idempotentReplay: boolean;
}> {
  const { db } = getFirebaseAdmin();
  return db.runTransaction(async (tx) => {
    const prepared = await prepareReverseJournalEntryTx(tx, ctx, input, db);
    prepared.commit(tx);
    return {
      reversalEntryId: prepared.reversalEntryId,
      originalEntryId: prepared.originalEntryId,
      idempotentReplay: prepared.idempotentReplay,
    };
  });
}

/**
 * Lists journal entries in the active epoch (sorted newest-first in TS; zero composite indexes).
 */
export async function listJournalEntries(
  ctx: ExecutionContext,
  options?: { officeId?: string; limit?: number }
): Promise<JournalEntryDoc[]> {
  const { db } = getFirebaseAdmin();
  const colRef = epochColFromCtx(db, ctx, "journal_entries");
  const snap = options?.officeId
    ? await colRef.where("officeId", "==", options.officeId).get()
    : await colRef.get();

  const entries = snap.docs.map((d) => d.data() as JournalEntryDoc);
  entries.sort((a, b) => {
    const timeCmp = b.postedAtIso.localeCompare(a.postedAtIso);
    if (timeCmp !== 0) return timeCmp;
    return b.entryId.localeCompare(a.entryId);
  });

  if (options?.limit && options.limit > 0) {
    return entries.slice(0, options.limit);
  }
  return entries;
}
