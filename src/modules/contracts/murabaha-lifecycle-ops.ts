import "server-only";
import type {
  DocumentReference,
  Firestore,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import {
  batchResolveProductGlsTx,
  loadProductGlMappingTx,
  resolveProductGl,
} from "@/modules/accounting/product-gl.service";
import { prepareDebitDepositTx } from "@/modules/deposits/deposit-service";
import { prepareTellerCashDeltaTx } from "@/modules/deposits/teller-service";
import type { EodCobHookResult } from "@/modules/governance/types";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type {
  GlAccountDoc,
  GlBalanceDoc,
  JournalLegInput,
} from "@/modules/ledger/types";
import type { PartyDoc } from "@/modules/parties/types";
import {
  makeMurabahaTxId,
  mapMurabahaPaymentTypeToChannel,
  parseMurabahaBigInt,
} from "./murabaha-repayment";
import {
  generateMurabahaSchedule,
  isValidIsoDate,
} from "./murabaha-schedule";
import {
  DEFAULT_PAR_PROVISION_POLICY,
  type AccrueMurabahaMarginInput,
  type ApplyMurabahaOverdueInput,
  type MurabahaContractDoc,
  type MurabahaContractStatus,
  type MurabahaInstallmentDoc,
  type MurabahaOverdueEventDoc,
  type MurabahaTransactionDoc,
  type OverduePolicyMode,
  type ParAgingBucket,
  type ParProvisionPolicy,
  type ProvisionMurabahaParInput,
  type RecoverWriteOffMurabahaInput,
  type RescheduleMurabahaInput,
  type WriteOffMurabahaInput,
} from "./murabaha-types";

const MAX_COB_CONTRACTS_PER_RUN = 200;

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

// ============================================================================
// PURE DETERMINISTIC HELPERS (ZERO FLOAT, TESTABLE DIRECTLY)
// ============================================================================

/**
 * Exact UTC calendar day difference: (laterIso - earlierIso) in whole days.
 * Returns 0 if laterIso <= earlierIso.
 */
export function diffCalendarDaysIso(
  earlierIso: string,
  laterIso: string
): number {
  if (!isValidIsoDate(earlierIso) || !isValidIsoDate(laterIso)) {
    throw new BankingError(
      "INVALID_DATE",
      400,
      `Invalid ISO calendar date pair (${earlierIso}, ${laterIso}).`
    );
  }
  const [y1, m1, d1] = earlierIso.split("-").map(Number);
  const [y2, m2, d2] = laterIso.split("-").map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  if (t2 <= t1) return 0;
  return Math.floor((t2 - t1) / 86_400_000);
}

/**
 * Deterministic PAR Aging Bucket classification per Spec 08 Algorithm 8C.2:
 *   0 DPD       -> CURRENT     (0%)
 *   1..30 DPD   -> PAR_1_30    (5%)
 *   31..60 DPD  -> PAR_31_60   (25%)
 *   61..90 DPD  -> PAR_61_90   (50%)
 *   > 90 DPD    -> PAR_90_PLUS (100%)
 */
export function classifyParBucket(daysPastDue: number): ParAgingBucket {
  if (daysPastDue <= 0) return "CURRENT";
  if (daysPastDue <= 30) return "PAR_1_30";
  if (daysPastDue <= 60) return "PAR_31_60";
  if (daysPastDue <= 90) return "PAR_61_90";
  return "PAR_90_PLUS";
}

/**
 * Exact BigInt target allowance and incremental provision delta (bps / 10000n).
 * Positive deltaMinor => DR PROVISION_EXPENSE / CR LOSS_ALLOWANCE.
 * Negative deltaMinor => DR LOSS_ALLOWANCE    / CR PROVISION_EXPENSE (release).
 */
export function computeParProvisionDelta(params: {
  outstandingPrincipalMinor: bigint;
  daysPastDue: number;
  currentAllowanceMinor: bigint;
  policy?: ParProvisionPolicy;
}): {
  parBucket: ParAgingBucket;
  rateBps: number;
  targetAllowanceMinor: bigint;
  deltaMinor: bigint;
} {
  const policy = params.policy ?? DEFAULT_PAR_PROVISION_POLICY;
  const parBucket = classifyParBucket(params.daysPastDue);
  const rateBps = policy[parBucket];
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) {
    throw new BankingError(
      "INVALID_PAR_POLICY_RATE",
      400,
      `PAR provision rate for ${parBucket} must be an integer between 0 and 10000 bps.`
    );
  }
  const targetAllowanceMinor =
    (params.outstandingPrincipalMinor * BigInt(rateBps)) / 10000n;
  const deltaMinor = targetAllowanceMinor - params.currentAllowanceMinor;
  return {
    parBucket,
    rateBps,
    targetAllowanceMinor,
    deltaMinor,
  };
}

function getNextSeqNo(txDocs: readonly MurabahaTransactionDoc[]): number {
  let maxSeq = 0;
  for (const t of txDocs) {
    if (t.seqNo > maxSeq) maxSeq = t.seqNo;
  }
  return maxSeq + 1;
}

// ============================================================================
// ALGORITHM 8C.1 — PERIODIC MARGIN ACCRUAL (2-PHASE COMPOSABLE)
// ============================================================================

export interface ExecuteAccrueMurabahaMarginResult {
  contract: MurabahaContractDoc;
  accruedDeltaMinor: bigint;
  installmentsAccrued: number;
  journalEntryId: string | null;
  txId: string | null;
  commit: (tx: Transaction) => void;
}

export async function executeAccrueMurabahaMarginTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: AccrueMurabahaMarginInput,
  dbOverride?: Firestore
): Promise<ExecuteAccrueMurabahaMarginResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for periodic margin accrual."
    );
  }

  // === PHASE 1: ALL FIRESTORE READS (ZERO COMPOSITE INDEXES) ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, instSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments").where(
        "contractId",
        "==",
        contractId
      )
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;

  if (contract.status !== "ACTIVE") {
    throw new BankingError(
      "CONTRACT_NOT_ACTIVE",
      422,
      `Cannot accrue margin on contract ${contract.contractNumber} with status ${contract.status}.`
    );
  }

  const product = await loadProductGlMappingTx(tx, ctx, contract.productCode, db);
  if (product.accountingRegime !== "ACCRUAL_PERIODIC") {
    return {
      contract,
      accruedDeltaMinor: 0n,
      installmentsAccrued: 0,
      journalEntryId: null,
      txId: null,
      commit: () => {},
    };
  }

  const contractUnaccrued = BigInt(contract.unaccruedMarginMinor);
  if (contractUnaccrued <= 0n) {
    return {
      contract,
      accruedDeltaMinor: 0n,
      installmentsAccrued: 0,
      journalEntryId: null,
      txId: null,
      commit: () => {},
    };
  }

  const activeInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .filter(
      (x) =>
        x.doc.status === "SCHEDULED" ||
        x.doc.status === "PARTIALLY_PAID" ||
        x.doc.status === "OVERDUE"
    )
    .sort((a, b) => a.doc.seq - b.doc.seq);

  const dueEligible = activeInsts.filter((x) => {
    const remUnaccrued =
      BigInt(x.doc.marginDueMinor) - BigInt(x.doc.accruedMarginMinor);
    return x.doc.dueDate <= ctx.businessDate && remUnaccrued > 0n;
  });

  let targets = dueEligible;
  if (targets.length === 0 && cmd.accrueNextUnaccrued === true) {
    const nextUnaccrued = activeInsts.find(
      (x) => BigInt(x.doc.marginDueMinor) - BigInt(x.doc.accruedMarginMinor) > 0n
    );
    if (nextUnaccrued) {
      targets = [nextUnaccrued];
    }
  }

  if (targets.length === 0) {
    return {
      contract,
      accruedDeltaMinor: 0n,
      installmentsAccrued: 0,
      journalEntryId: null,
      txId: null,
      commit: () => {},
    };
  }

  let remainingCap = contractUnaccrued;
  let totalAccrualMinor = 0n;
  const pendingInstAccruals: Array<{
    ref: DocumentReference;
    doc: MurabahaInstallmentDoc;
    delta: bigint;
  }> = [];

  for (const t of targets) {
    if (remainingCap <= 0n) break;
    const rawDelta =
      BigInt(t.doc.marginDueMinor) - BigInt(t.doc.accruedMarginMinor);
    if (rawDelta <= 0n) continue;
    const delta = rawDelta <= remainingCap ? rawDelta : remainingCap;
    totalAccrualMinor += delta;
    remainingCap -= delta;
    pendingInstAccruals.push({ ref: t.ref, doc: t.doc, delta });
  }

  if (totalAccrualMinor <= 0n) {
    return {
      contract,
      accruedDeltaMinor: 0n,
      installmentsAccrued: 0,
      journalEntryId: null,
      txId: null,
      commit: () => {},
    };
  }

  // Dynamic GL resolution (ZERO hardcoded GL codes)
  const resolvedGls = await batchResolveProductGlsTx(
    tx,
    ctx,
    contract.productCode,
    [
      { key: "unearned", role: "UNEARNED_MARGIN" },
      { key: "recognized", role: "RECOGNIZED_MARGIN_INCOME" },
    ],
    db
  );

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-accrue:${contractId}:${ctx.businessDate}:${pendingInstAccruals
      .map((x) => x.doc.seq)
      .join(",")}`;

  const legs: JournalLegInput[] = [
    {
      glCode: resolvedGls.unearned.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: totalAccrualMinor,
      memo: `Periodic margin accrual (${contract.contractNumber})`,
    },
    {
      glCode: resolvedGls.recognized.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: totalAccrualMinor,
      memo: `Recognized Murabaha margin income (${contract.contractNumber})`,
    },
  ];

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha periodic margin accrual on ${contract.contractNumber} (${pendingInstAccruals.length} installment(s))`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs,
    },
    db
  );

  const nextAccrued = BigInt(contract.accruedMarginMinor) + totalAccrualMinor;
  const nextUnaccrued = contractUnaccrued - totalAccrualMinor;

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    accruedMarginMinor: nextAccrued.toString(10),
    unaccruedMarginMinor: nextUnaccrued.toString(10),
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const updatedInstWrites = pendingInstAccruals.map((item) => ({
    ref: item.ref,
    doc: {
      ...item.doc,
      accruedMarginMinor: (
        BigInt(item.doc.accruedMarginMinor) + item.delta
      ).toString(10),
      accrualJournalEntryId: preparedJe.entryId,
      version: item.doc.version + 1,
    } satisfies MurabahaInstallmentDoc,
  }));

  const existingTxs = txsSnap.docs.map(
    (d) => d.data() as MurabahaTransactionDoc
  );
  const nextSeqNo = getNextSeqNo(existingTxs);
  const txId = makeMurabahaTxId("MTX", `accrue::${contractId}::${idemKey}`);
  const accrualTxDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "ACCRUAL_MARGIN",
    businessDate: ctx.businessDate,
    paymentType: null,
    sourceAccountId: null,
    tellerSessionId: null,
    totalAmountMinor: totalAccrualMinor.toString(10),
    principalPortionMinor: "0",
    marginPortionMinor: totalAccrualMinor.toString(10),
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: `Periodic margin accrual across ${pendingInstAccruals.length} installment(s) (seq: ${pendingInstAccruals
      .map((x) => `#${x.doc.seq}`)
      .join(", ")})`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };
  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY) ===
  return {
    contract: updatedContract,
    accruedDeltaMinor: totalAccrualMinor,
    installmentsAccrued: updatedInstWrites.length,
    journalEntryId: preparedJe.entryId,
    txId,
    commit: (writeTx: Transaction) => {
      if (preparedJe.idempotentReplay) return;
      preparedJe.commit(writeTx);
      for (const w of updatedInstWrites) {
        writeTx.set(w.ref, w.doc);
      }
      writeTx.set(contractRef, updatedContract);
      writeTx.set(txRef, accrualTxDoc);
    },
  };
}

// ============================================================================
// ALGORITHM 8C.2 — PAR AGING & INCREMENTAL LOSS PROVISIONING (2-PHASE)
// ============================================================================

export interface ExecuteProvisionMurabahaParResult {
  contract: MurabahaContractDoc;
  daysPastDue: number;
  parBucket: ParAgingBucket;
  rateBps: number;
  targetAllowanceMinor: bigint;
  previousAllowanceMinor: bigint;
  deltaMinor: bigint;
  journalEntryId: string | null;
  overdueInstallmentsMarked: number;
  commit: (tx: Transaction) => void;
}

export async function executeProvisionMurabahaParTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: ProvisionMurabahaParInput,
  dbOverride?: Firestore
): Promise<ExecuteProvisionMurabahaParResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for PAR aging and provisioning."
    );
  }

  // === PHASE 1: ALL FIRESTORE READS ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, instSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments").where(
        "contractId",
        "==",
        contractId
      )
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError(
      "CONTRACT_NOT_ACTIVE",
      422,
      `Cannot run PAR provisioning on contract ${contract.contractNumber} with status ${contract.status}.`
    );
  }

  const allInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .sort((a, b) => a.doc.seq - b.doc.seq);

  // Identify oldest unpaid installment with dueDate < businessDate and mark SCHEDULED -> OVERDUE
  let oldestOverdueDate: string | null = null;
  const overdueInstWrites: Array<{
    ref: DocumentReference;
    doc: MurabahaInstallmentDoc;
  }> = [];

  for (const item of allInsts) {
    const st = item.doc.status;
    if (
      st === "PAID" ||
      st === "WAIVED_IBRA" ||
      st === "WRITTEN_OFF" ||
      st === "SUPERSEDED_RESCHEDULE"
    ) {
      continue;
    }
    const remTotal =
      BigInt(item.doc.principalDueMinor) -
      BigInt(item.doc.paidPrincipalMinor) +
      (BigInt(item.doc.marginDueMinor) - BigInt(item.doc.paidMarginMinor));
    if (remTotal > 0n && item.doc.dueDate < ctx.businessDate) {
      if (oldestOverdueDate === null || item.doc.dueDate < oldestOverdueDate) {
        oldestOverdueDate = item.doc.dueDate;
      }
      if (st === "SCHEDULED") {
        overdueInstWrites.push({
          ref: item.ref,
          doc: {
            ...item.doc,
            status: "OVERDUE",
            version: item.doc.version + 1,
          },
        });
      }
    }
  }

  const daysPastDue = oldestOverdueDate
    ? diffCalendarDaysIso(oldestOverdueDate, ctx.businessDate)
    : 0;
  const outPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const currentAllowance = BigInt(contract.currentAllowanceMinor);
  const calc = computeParProvisionDelta({
    outstandingPrincipalMinor: outPrincipal,
    daysPastDue,
    currentAllowanceMinor: currentAllowance,
    policy: cmd.policy ?? DEFAULT_PAR_PROVISION_POLICY,
  });

  const contractChanged =
    contract.daysPastDue !== daysPastDue ||
    contract.parBucket !== calc.parBucket ||
    currentAllowance !== calc.targetAllowanceMinor;

  let preparedJe: Awaited<ReturnType<typeof prepareJournalEntryTx>> | null =
    null;
  let provTxDoc: MurabahaTransactionDoc | null = null;
  let provTxRef: DocumentReference | null = null;

  if (calc.deltaMinor !== 0n) {
    const resolvedGls = await batchResolveProductGlsTx(
      tx,
      ctx,
      contract.productCode,
      [
        { key: "provisionExp", role: "PROVISION_EXPENSE" },
        { key: "lossAllowance", role: "LOSS_ALLOWANCE" },
      ],
      db
    );

    const idemKey =
      cmd.idempotencyKey?.trim() ||
      ctx.idempotencyKey?.trim() ||
      `mrb-par:${contractId}:${ctx.businessDate}:${calc.parBucket}:${calc.targetAllowanceMinor.toString(10)}`;

    const absDelta = calc.deltaMinor > 0n ? calc.deltaMinor : -calc.deltaMinor;
    const isTopUp = calc.deltaMinor > 0n;
    const legs: JournalLegInput[] = isTopUp
      ? [
          {
            glCode: resolvedGls.provisionExp.glCode,
            assetCode: "USD",
            side: "DEBIT",
            amountMinor: absDelta,
            memo: `PAR ${calc.parBucket} (${daysPastDue} DPD) incremental provision (${contract.contractNumber})`,
          },
          {
            glCode: resolvedGls.lossAllowance.glCode,
            assetCode: "USD",
            side: "CREDIT",
            amountMinor: absDelta,
            memo: `PAR ${calc.parBucket} contra-asset loss allowance (${contract.contractNumber})`,
          },
        ]
      : [
          {
            glCode: resolvedGls.lossAllowance.glCode,
            assetCode: "USD",
            side: "DEBIT",
            amountMinor: absDelta,
            memo: `PAR ${calc.parBucket} allowance release (${contract.contractNumber})`,
          },
          {
            glCode: resolvedGls.provisionExp.glCode,
            assetCode: "USD",
            side: "CREDIT",
            amountMinor: absDelta,
            memo: `PAR ${calc.parBucket} provision expense reversal (${contract.contractNumber})`,
          },
        ];

    preparedJe = await prepareJournalEntryTx(
      tx,
      ctx,
      {
        officeId: contract.officeId,
        effectiveDate: ctx.businessDate,
        idempotencyKey: idemKey,
        description: `Murabaha PAR ${calc.parBucket} (${daysPastDue} DPD) ${isTopUp ? "provision top-up" : "provision release"} on ${contract.contractNumber}`,
        sourceModule: "murabaha",
        sourceEntityId: contract.contractId,
        legs,
      },
      db
    );

    const existingTxs = txsSnap.docs.map(
      (d) => d.data() as MurabahaTransactionDoc
    );
    const nextSeqNo = getNextSeqNo(existingTxs);
    const txId = makeMurabahaTxId("MTX", `par::${contractId}::${idemKey}`);
    provTxDoc = {
      txId,
      contractId: contract.contractId,
      officeId: contract.officeId,
      seqNo: nextSeqNo,
      txType: "PROVISION_DELTA",
      businessDate: ctx.businessDate,
      paymentType: null,
      sourceAccountId: null,
      tellerSessionId: null,
      totalAmountMinor: absDelta.toString(10),
      principalPortionMinor: "0",
      marginPortionMinor: "0",
      tawidhPortionMinor: "0",
      overpaymentSuspenseDeltaMinor: "0",
      ibraRebateMinor: "0",
      installmentDeltas: [],
      journalEntryId: preparedJe.entryId,
      reversed: false,
      reversedByTxId: null,
      reversesTxId: null,
      note: `PAR ${calc.parBucket} (${daysPastDue} DPD, ${calc.rateBps} bps): ${isTopUp ? "+" : "-"}${absDelta.toString(10)} minor (Target=${calc.targetAllowanceMinor.toString(10)})`,
      createdByUserId: ctx.actorId,
      createdAt: ctx.nowIso,
    };
    provTxRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);
  }

  const updatedContract: MurabahaContractDoc = contractChanged
    ? {
        ...contract,
        daysPastDue,
        parBucket: calc.parBucket,
        currentAllowanceMinor: calc.targetAllowanceMinor.toString(10),
        version: contract.version + 1,
        updatedAt: ctx.nowIso,
      }
    : contract;

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY) ===
  return {
    contract: updatedContract,
    daysPastDue,
    parBucket: calc.parBucket,
    rateBps: calc.rateBps,
    targetAllowanceMinor: calc.targetAllowanceMinor,
    previousAllowanceMinor: currentAllowance,
    deltaMinor: calc.deltaMinor,
    journalEntryId: preparedJe?.entryId ?? null,
    overdueInstallmentsMarked: overdueInstWrites.length,
    commit: (writeTx: Transaction) => {
      if (preparedJe && !preparedJe.idempotentReplay) {
        preparedJe.commit(writeTx);
        if (provTxRef && provTxDoc) {
          writeTx.set(provTxRef, provTxDoc);
        }
      }
      for (const w of overdueInstWrites) {
        writeTx.set(w.ref, w.doc);
      }
      if (contractChanged) {
        writeTx.set(contractRef, updatedContract);
      }
    },
  };
}

// ============================================================================
// ALGORITHM 8C.3 — ZERO-RIBA RESCHEDULING (2-PHASE COMPOSABLE, ZERO GL ENTRY)
// ============================================================================

/**
 * Extended reschedule command payload allowing explicit guard validation if a
 * caller attempts to attach additional margin or a higher proposed total.
 */
export interface RescheduleMurabahaCommandInput extends RescheduleMurabahaInput {
  additionalMarginMinor?: string;
  proposedTotalMinor?: string;
}

export interface ExecuteRescheduleMurabahaResult {
  contract: MurabahaContractDoc;
  supersededCount: number;
  newInstallments: MurabahaInstallmentDoc[];
  remainingPrincipalMinor: bigint;
  remainingMarginMinor: bigint;
  rescheduleCount: number;
  txId: string;
  commit: (tx: Transaction) => void;
}

export async function executeRescheduleMurabahaTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: RescheduleMurabahaCommandInput,
  dbOverride?: Firestore
): Promise<ExecuteRescheduleMurabahaResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";
  const reason = cmd.reason?.trim() ?? "";

  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for Murabaha rescheduling."
    );
  }
  if (!reason) {
    throw new BankingError(
      "VALIDATION_REASON_REQUIRED",
      400,
      "A non-empty reason is required for Zero-Riba Murabaha rescheduling."
    );
  }
  if (
    !Number.isInteger(cmd.newInstallmentCount) ||
    cmd.newInstallmentCount < 1 ||
    cmd.newInstallmentCount > 360
  ) {
    throw new BankingError(
      "INVALID_INSTALLMENT_COUNT",
      400,
      "newInstallmentCount must be an integer between 1 and 360."
    );
  }
  const newFirstDueDate = cmd.newFirstDueDate?.trim() ?? "";
  if (!isValidIsoDate(newFirstDueDate) || newFirstDueDate <= ctx.businessDate) {
    throw new BankingError(
      "INVALID_FIRST_DUE_DATE",
      400,
      `newFirstDueDate (${newFirstDueDate}) must be a valid YYYY-MM-DD date strictly after businessDate (${ctx.businessDate}).`
    );
  }

  // Zero-Riba upfront check if caller attempts to attach extra margin
  if (cmd.additionalMarginMinor !== undefined) {
    const extraMargin = parseMurabahaBigInt(
      cmd.additionalMarginMinor,
      "INVALID_MARGIN",
      "additionalMarginMinor"
    );
    if (extraMargin > 0n) {
      throw new BankingError(
        "RESCHEDULE_PRICE_INCREASE_FORBIDDEN",
        422,
        "Shariah AAOIFI FAS 28 forbids increasing Murabaha sale price or adding margin when rescheduling (Zero-Riba Extension)."
      );
    }
  }

  // === PHASE 1: ALL FIRESTORE READS ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, instSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments").where(
        "contractId",
        "==",
        contractId
      )
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError(
      "CONTRACT_NOT_ACTIVE",
      422,
      `Cannot reschedule contract ${contract.contractNumber} with status ${contract.status}.`
    );
  }

  const allInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .sort((a, b) => a.doc.seq - b.doc.seq);

  const openInsts = allInsts.filter(
    (x) =>
      x.doc.status === "SCHEDULED" ||
      x.doc.status === "PARTIALLY_PAID" ||
      x.doc.status === "OVERDUE"
  );

  let oldRemPrincipal = 0n;
  let oldRemMargin = 0n;
  for (const item of openInsts) {
    oldRemPrincipal +=
      BigInt(item.doc.principalDueMinor) - BigInt(item.doc.paidPrincipalMinor);
    oldRemMargin +=
      BigInt(item.doc.marginDueMinor) - BigInt(item.doc.paidMarginMinor);
  }

  if (oldRemPrincipal + oldRemMargin <= 0n) {
    throw new BankingError(
      "NOTHING_TO_RESCHEDULE",
      422,
      `Contract ${contract.contractNumber} has zero remaining unpaid principal or margin.`
    );
  }

  // Check explicit proposedTotalMinor against strict Zero-Riba cap
  if (cmd.proposedTotalMinor !== undefined) {
    const proposedTotal = parseMurabahaBigInt(
      cmd.proposedTotalMinor,
      "INVALID_MONETARY_AMOUNT",
      "proposedTotalMinor"
    );
    if (proposedTotal > oldRemPrincipal + oldRemMargin) {
      throw new BankingError(
        "RESCHEDULE_PRICE_INCREASE_FORBIDDEN",
        422,
        `Proposed reschedule total (${proposedTotal}) exceeds remaining unpaid principal + margin (${oldRemPrincipal + oldRemMargin}). Shariah prohibits adding profit on debt extension.`
      );
    }
  }

  const maxExistingSeq = allInsts.reduce((m, x) => Math.max(m, x.doc.seq), 0);
  const nextScheduleVersion = contract.rescheduleCount + 2;

  const generated = generateMurabahaSchedule({
    contractId: contract.contractId,
    officeId: contract.officeId,
    costPriceMinor: oldRemPrincipal,
    marginMinor: oldRemMargin,
    installmentCount: cmd.newInstallmentCount,
    firstDueDate: newFirstDueDate,
    startSeq: maxExistingSeq + 1,
    scheduleVersion: nextScheduleVersion,
  });

  // Strict Zero-Riba Conservation Check (assert exact sum equality)
  let sumNewP = 0n;
  let sumNewM = 0n;
  for (const inst of generated) {
    sumNewP += BigInt(inst.principalDueMinor);
    sumNewM += BigInt(inst.marginDueMinor);
  }
  if (sumNewP !== oldRemPrincipal || sumNewM !== oldRemMargin) {
    throw new BankingError(
      "RESCHEDULE_PRICE_INCREASE_FORBIDDEN",
      422,
      "Rescheduled installments failed exact Zero-Riba conservation invariant."
    );
  }

  // Carry forward already-accrued unpaid margin onto earliest new installments so
  // sum(marginDueMinor - accruedMarginMinor) === contract.unaccruedMarginMinor
  const contractUnaccrued = BigInt(contract.unaccruedMarginMinor);
  let accruedUnpaidToCarry =
    oldRemMargin > contractUnaccrued ? oldRemMargin - contractUnaccrued : 0n;
  const newInstallments: MurabahaInstallmentDoc[] = generated.map((inst) => {
    if (accruedUnpaidToCarry <= 0n) return inst;
    const cap = BigInt(inst.marginDueMinor);
    const carried = accruedUnpaidToCarry <= cap ? accruedUnpaidToCarry : cap;
    accruedUnpaidToCarry -= carried;
    return {
      ...inst,
      accruedMarginMinor: carried.toString(10),
    };
  });

  const supersededWrites = openInsts.map((item) => ({
    ref: item.ref,
    doc: {
      ...item.doc,
      status: "SUPERSEDED_RESCHEDULE" as const,
      version: item.doc.version + 1,
    },
  }));

  const paidInstCount = allInsts.filter((x) => x.doc.status === "PAID").length;
  const newMaturityDate = newInstallments[newInstallments.length - 1].dueDate;
  const nextRescheduleCount = contract.rescheduleCount + 1;

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    installmentCount: paidInstCount + newInstallments.length,
    maturityDate: newMaturityDate,
    rescheduleCount: nextRescheduleCount,
    daysPastDue: 0,
    parBucket: "CURRENT",
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const existingTxs = txsSnap.docs.map(
    (d) => d.data() as MurabahaTransactionDoc
  );
  const nextSeqNo = getNextSeqNo(existingTxs);
  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-resched:${contractId}:${nextRescheduleCount}:${newFirstDueDate}`;
  const txId = makeMurabahaTxId("MTX", `resched::${contractId}::${idemKey}`);

  const rescheduleTxDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "RESCHEDULE",
    businessDate: ctx.businessDate,
    paymentType: null,
    sourceAccountId: null,
    tellerSessionId: null,
    totalAmountMinor: (oldRemPrincipal + oldRemMargin).toString(10),
    principalPortionMinor: oldRemPrincipal.toString(10),
    marginPortionMinor: oldRemMargin.toString(10),
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: "", // Zero GL entry emitted per AAOIFI FAS 28 Zero-Riba Rescheduling
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: `Zero-Riba reschedule #${nextRescheduleCount} (${openInsts.length} superseded -> ${newInstallments.length} new starting ${newFirstDueDate}): ${reason}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const instCol = epochColFromCtx(db, ctx, "murabaha_installments");
  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY — ZERO GL ENTRY) ===
  return {
    contract: updatedContract,
    supersededCount: supersededWrites.length,
    newInstallments,
    remainingPrincipalMinor: oldRemPrincipal,
    remainingMarginMinor: oldRemMargin,
    rescheduleCount: nextRescheduleCount,
    txId,
    commit: (writeTx: Transaction) => {
      for (const s of supersededWrites) {
        writeTx.set(s.ref, s.doc);
      }
      for (const nInst of newInstallments) {
        writeTx.set(instCol.doc(nInst.installmentId), nInst);
      }
      writeTx.set(contractRef, updatedContract);
      writeTx.set(txRef, rescheduleTxDoc);
    },
  };
}

// ============================================================================
// ALGORITHM 8C.4A — MURABAHA WRITE-OFF (2-PHASE COMPOSABLE)
// ============================================================================

export interface ExecuteWriteOffMurabahaResult {
  contract: MurabahaContractDoc;
  writtenOffPrincipalMinor: bigint;
  writtenOffMarginMinor: bigint;
  allowanceUsedMinor: bigint;
  excessAllowanceReleasedMinor: bigint;
  shortfallExpenseMinor: bigint;
  unaccruedCancelledMinor: bigint;
  accruedUnpaidReversedMinor: bigint;
  journalEntryId: string;
  txId: string;
  commit: (tx: Transaction) => void;
}

export async function executeWriteOffMurabahaTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: WriteOffMurabahaInput,
  dbOverride?: Firestore
): Promise<ExecuteWriteOffMurabahaResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";
  const reason = cmd.reason?.trim() ?? "";

  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for Murabaha write-off."
    );
  }
  if (!reason) {
    throw new BankingError(
      "VALIDATION_REASON_REQUIRED",
      400,
      "A non-empty reason is required for Murabaha write-off."
    );
  }

  // === PHASE 1: ALL FIRESTORE READS ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, instSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments").where(
        "contractId",
        "==",
        contractId
      )
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError(
      "CONTRACT_NOT_ACTIVE",
      422,
      `Cannot write off contract ${contract.contractNumber} with status ${contract.status}.`
    );
  }

  const remPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const remMargin = BigInt(contract.outstandingDeferredMarginMinor);
  const unaccruedMargin = BigInt(contract.unaccruedMarginMinor);
  const unaccruedCancelled =
    unaccruedMargin <= remMargin ? unaccruedMargin : remMargin;
  const accruedUnpaidReversed = remMargin - unaccruedCancelled;

  const currentAllowance = BigInt(contract.currentAllowanceMinor);
  const allowanceUsed =
    currentAllowance <= remPrincipal ? currentAllowance : remPrincipal;
  const excessAllowanceReleased = currentAllowance - allowanceUsed;
  const shortfallExpense = remPrincipal - allowanceUsed;

  if (remPrincipal + remMargin <= 0n && currentAllowance <= 0n) {
    throw new BankingError(
      "NOTHING_TO_WRITEOFF",
      422,
      `Contract ${contract.contractNumber} has zero remaining principal, margin, or allowance to write off.`
    );
  }

  // Dynamic GL resolution (ZERO hardcoded GL codes)
  const resolvedGls = await batchResolveProductGlsTx(
    tx,
    ctx,
    contract.productCode,
    [
      { key: "unearned", role: "UNEARNED_MARGIN" },
      { key: "deferredMargin", role: "DEFERRED_MARGIN_RECV" },
      { key: "recognized", role: "RECOGNIZED_MARGIN_INCOME" },
      { key: "lossAllowance", role: "LOSS_ALLOWANCE" },
      { key: "writeOffExp", role: "WRITE_OFF_EXPENSE" },
      { key: "provisionExp", role: "PROVISION_EXPENSE" },
      { key: "receivable", role: "RECEIVABLE_CONTROL" },
    ],
    db
  );

  const legs: JournalLegInput[] = [];

  // 1. Cancel unaccrued deferred margin (DR UNEARNED_MARGIN / CR DEFERRED_MARGIN_RECV)
  if (unaccruedCancelled > 0n) {
    legs.push({
      glCode: resolvedGls.unearned.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: unaccruedCancelled,
      memo: `Write-off cancel unaccrued margin (${contract.contractNumber})`,
    });
    legs.push({
      glCode: resolvedGls.deferredMargin.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: unaccruedCancelled,
      memo: `Write-off clear unaccrued deferred margin recv (${contract.contractNumber})`,
    });
  }

  // 2. Reverse any accrued but unpaid margin (DR RECOGNIZED_MARGIN_INCOME / CR DEFERRED_MARGIN_RECV)
  if (accruedUnpaidReversed > 0n) {
    legs.push({
      glCode: resolvedGls.recognized.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: accruedUnpaidReversed,
      memo: `Write-off reverse accrued unpaid margin income (${contract.contractNumber})`,
    });
    legs.push({
      glCode: resolvedGls.deferredMargin.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: accruedUnpaidReversed,
      memo: `Write-off clear accrued unpaid deferred margin recv (${contract.contractNumber})`,
    });
  }

  // 3. Consume LOSS_ALLOWANCE first, then WRITE_OFF_EXPENSE shortfall against RECEIVABLE_CONTROL
  if (remPrincipal > 0n) {
    if (allowanceUsed > 0n) {
      legs.push({
        glCode: resolvedGls.lossAllowance.glCode,
        assetCode: "USD",
        side: "DEBIT",
        amountMinor: allowanceUsed,
        memo: `Write-off consume loss allowance (${contract.contractNumber})`,
      });
    }
    if (shortfallExpense > 0n) {
      legs.push({
        glCode: resolvedGls.writeOffExp.glCode,
        assetCode: "USD",
        side: "DEBIT",
        amountMinor: shortfallExpense,
        memo: `Write-off direct principal shortfall expense (${contract.contractNumber})`,
      });
    }
    legs.push({
      glCode: resolvedGls.receivable.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: remPrincipal,
      memo: `Write-off derecognize principal receivable (${contract.contractNumber})`,
    });
  }

  // 4. Release any excess allowance if currentAllowance > remPrincipal
  if (excessAllowanceReleased > 0n) {
    legs.push({
      glCode: resolvedGls.lossAllowance.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: excessAllowanceReleased,
      memo: `Write-off release excess loss allowance (${contract.contractNumber})`,
    });
    legs.push({
      glCode: resolvedGls.provisionExp.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: excessAllowanceReleased,
      memo: `Write-off credit excess provision expense (${contract.contractNumber})`,
    });
  }

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-writeoff:${contractId}:${ctx.businessDate}`;

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha write-off on ${contract.contractNumber} (Principal=${remPrincipal}, AllowanceUsed=${allowanceUsed}, Shortfall=${shortfallExpense}): ${reason}`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs,
    },
    db
  );

  // Mark remaining unpaid installments as WRITTEN_OFF
  const openInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .filter(
      (x) =>
        x.doc.status === "SCHEDULED" ||
        x.doc.status === "PARTIALLY_PAID" ||
        x.doc.status === "OVERDUE"
    );

  const instWrites = openInsts.map((item) => {
    const instRemP =
      BigInt(item.doc.principalDueMinor) - BigInt(item.doc.paidPrincipalMinor);
    const instRemM =
      BigInt(item.doc.marginDueMinor) - BigInt(item.doc.paidMarginMinor);
    return {
      ref: item.ref,
      doc: {
        ...item.doc,
        writtenOffPrincipalMinor: (
          BigInt(item.doc.writtenOffPrincipalMinor) + instRemP
        ).toString(10),
        writtenOffMarginMinor: (
          BigInt(item.doc.writtenOffMarginMinor) + instRemM
        ).toString(10),
        status: "WRITTEN_OFF" as const,
        version: item.doc.version + 1,
      },
    };
  });

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    status: "WRITTEN_OFF",
    outstandingPrincipalMinor: "0",
    outstandingDeferredMarginMinor: "0",
    unaccruedMarginMinor: "0",
    currentAllowanceMinor: "0",
    writtenOffPrincipalMinor: (
      BigInt(contract.writtenOffPrincipalMinor) + remPrincipal
    ).toString(10),
    writtenOffMarginMinor: (
      BigInt(contract.writtenOffMarginMinor) + remMargin
    ).toString(10),
    closedBusinessDate: ctx.businessDate,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const existingTxs = txsSnap.docs.map(
    (d) => d.data() as MurabahaTransactionDoc
  );
  const nextSeqNo = getNextSeqNo(existingTxs);
  const txId = makeMurabahaTxId("MTX", `wo::${contractId}::${idemKey}`);
  const writeOffTxDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "WRITE_OFF",
    businessDate: ctx.businessDate,
    paymentType: null,
    sourceAccountId: null,
    tellerSessionId: null,
    totalAmountMinor: (remPrincipal + remMargin).toString(10),
    principalPortionMinor: remPrincipal.toString(10),
    marginPortionMinor: remMargin.toString(10),
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: `Write-off (AllowanceUsed=${allowanceUsed}, ShortfallExp=${shortfallExpense}, UnaccruedCancelled=${unaccruedCancelled}, AccruedReversed=${accruedUnpaidReversed}): ${reason}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };
  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY) ===
  return {
    contract: updatedContract,
    writtenOffPrincipalMinor: remPrincipal,
    writtenOffMarginMinor: remMargin,
    allowanceUsedMinor: allowanceUsed,
    excessAllowanceReleasedMinor: excessAllowanceReleased,
    shortfallExpenseMinor: shortfallExpense,
    unaccruedCancelledMinor: unaccruedCancelled,
    accruedUnpaidReversedMinor: accruedUnpaidReversed,
    journalEntryId: preparedJe.entryId,
    txId,
    commit: (writeTx: Transaction) => {
      if (preparedJe.idempotentReplay) return;
      preparedJe.commit(writeTx);
      for (const w of instWrites) {
        writeTx.set(w.ref, w.doc);
      }
      writeTx.set(contractRef, updatedContract);
      writeTx.set(txRef, writeOffTxDoc);
    },
  };
}

// ============================================================================
// ALGORITHM 8C.4B — POST-WRITE-OFF RECOVERY (2-PHASE COMPOSABLE)
// ============================================================================

export interface ExecuteRecoverWriteOffResult {
  contract: MurabahaContractDoc;
  recoveryAmountMinor: bigint;
  totalRecoveredPrincipalMinor: bigint;
  contractStatus: MurabahaContractStatus;
  journalEntryId: string;
  txId: string;
  commit: (tx: Transaction) => void;
}

export async function executeRecoverWriteOffTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: RecoverWriteOffMurabahaInput,
  dbOverride?: Firestore
): Promise<ExecuteRecoverWriteOffResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for post-write-off recovery."
    );
  }

  const recoveryAmountMinor = parseMurabahaBigInt(
    cmd.recoveryAmountMinor,
    "INVALID_RECOVERY_AMOUNT",
    "recoveryAmountMinor"
  );
  if (recoveryAmountMinor <= 0n) {
    throw new BankingError(
      "INVALID_RECOVERY_AMOUNT",
      400,
      "recoveryAmountMinor must be > 0."
    );
  }

  const paymentChannel = mapMurabahaPaymentTypeToChannel(cmd.paymentType);
  const sourceAccountId = cmd.sourceAccountId?.trim() || null;
  const tellerSessionId = cmd.tellerSessionId?.trim() || null;

  if (cmd.paymentType === "DEPOSIT_AUTO" && !sourceAccountId) {
    throw new BankingError(
      "MISSING_SOURCE_ACCOUNT",
      400,
      "sourceAccountId is required when paymentType is DEPOSIT_AUTO."
    );
  }
  if (cmd.paymentType === "TELLER" && !tellerSessionId) {
    throw new BankingError(
      "MISSING_TELLER_SESSION",
      400,
      "tellerSessionId is required when paymentType is TELLER."
    );
  }

  // === PHASE 1: ALL FIRESTORE READS ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "WRITTEN_OFF") {
    throw new BankingError(
      "CONTRACT_NOT_WRITTEN_OFF",
      422,
      `Post-write-off recovery requires status WRITTEN_OFF; contract ${contract.contractNumber} is ${contract.status}.`
    );
  }

  const writtenOffPrincipal = BigInt(contract.writtenOffPrincipalMinor);
  const alreadyRecovered = BigInt(contract.recoveredPrincipalMinor);
  const nextRecovered = alreadyRecovered + recoveryAmountMinor;

  if (nextRecovered > writtenOffPrincipal) {
    throw new BankingError(
      "RECOVERY_EXCEEDS_WRITTEN_OFF_PRINCIPAL",
      422,
      `Cumulative recovery (${nextRecovered}) would exceed written-off principal (${writtenOffPrincipal}) on ${contract.contractNumber}.`
    );
  }

  const resolvedGls = await batchResolveProductGlsTx(
    tx,
    ctx,
    contract.productCode,
    [
      {
        key: "fundSource",
        role: "FUND_SOURCE",
        options: { paymentType: paymentChannel },
      },
      { key: "badDebtRecovery", role: "BAD_DEBT_RECOVERY" },
    ],
    db
  );

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-recover:${contractId}:${ctx.nowIso}`;
  const txId = makeMurabahaTxId("MTX", `rec::${contractId}::${idemKey}`);

  const legs: JournalLegInput[] = [
    {
      glCode: resolvedGls.fundSource.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: recoveryAmountMinor,
      memo: `Post-write-off cash recovery (${contract.contractNumber})`,
    },
    {
      glCode: resolvedGls.badDebtRecovery.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: recoveryAmountMinor,
      memo: `Bad debt recovery income (${contract.contractNumber})`,
    },
  ];

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha post-write-off recovery on ${contract.contractNumber} (${cmd.paymentType})`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs,
    },
    db
  );

  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null =
    null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null =
    null;

  if (cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(
      tx,
      ctx,
      {
        accountId: sourceAccountId!,
        amountMinor: recoveryAmountMinor,
        expectedAssetCode: "USD",
        referenceId: txId,
        note: `Write-off recovery ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (depositOp.account.officeId !== contract.officeId) {
      throw new BankingError(
        "DEPOSIT_OFFICE_MISMATCH",
        422,
        `Deposit account ${depositOp.account.accountId} belongs to office ${depositOp.account.officeId}, cannot recover contract in ${contract.officeId}.`
      );
    }
  } else if (cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: tellerSessionId!,
        deltaMinor: recoveryAmountMinor,
        referenceId: txId,
        note: `Write-off recovery ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (tellerOp.session.officeId !== contract.officeId) {
      throw new BankingError(
        "TELLER_OFFICE_MISMATCH",
        422,
        `Teller session ${tellerOp.session.sessionId} belongs to office ${tellerOp.session.officeId}, cannot recover contract in ${contract.officeId}.`
      );
    }
  }

  const nextStatus: MurabahaContractStatus =
    nextRecovered === writtenOffPrincipal
      ? "WRITTEN_OFF_RECOVERED"
      : "WRITTEN_OFF";

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    status: nextStatus,
    recoveredPrincipalMinor: nextRecovered.toString(10),
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const existingTxs = txsSnap.docs.map(
    (d) => d.data() as MurabahaTransactionDoc
  );
  const nextSeqNo = getNextSeqNo(existingTxs);
  const recTxDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "WRITEOFF_RECOVERY",
    businessDate: ctx.businessDate,
    paymentType: cmd.paymentType,
    sourceAccountId,
    tellerSessionId,
    totalAmountMinor: recoveryAmountMinor.toString(10),
    principalPortionMinor: recoveryAmountMinor.toString(10),
    marginPortionMinor: "0",
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note:
      cmd.note?.trim() ||
      `Post-write-off recovery (${nextRecovered}/${writtenOffPrincipal})`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };
  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY) ===
  return {
    contract: updatedContract,
    recoveryAmountMinor,
    totalRecoveredPrincipalMinor: nextRecovered,
    contractStatus: nextStatus,
    journalEntryId: preparedJe.entryId,
    txId,
    commit: (writeTx: Transaction) => {
      if (preparedJe.idempotentReplay) return;
      preparedJe.commit(writeTx);
      if (depositOp) depositOp.commit(writeTx);
      if (tellerOp) tellerOp.commit(writeTx);
      writeTx.set(contractRef, updatedContract);
      writeTx.set(txRef, recTxDoc);
    },
  };
}

// ============================================================================
// ALGORITHM 8C.5 — SOLVENCY-GATED OVERDUE POLICIES: TA'ZIR & TA'WIDH (2-PHASE)
// ============================================================================

const ALLOWED_OVERDUE_MODES = new Set<OverduePolicyMode>([
  "TAZIR_CHARITY",
  "TAWIDH_RECOVERY",
  "NEUTRAL_COMPARISON",
]);

export interface ExecuteApplyOverduePolicyResult {
  contract: MurabahaContractDoc;
  event: MurabahaOverdueEventDoc;
  eventId: string;
  txId: string;
  journalEntryId: string;
  policyMode: OverduePolicyMode;
  amountMinor: bigint;
  creditGlCode: string;
  commit: (tx: Transaction) => void;
}

export async function executeApplyOverduePolicyTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: ApplyMurabahaOverdueInput,
  dbOverride?: Firestore
): Promise<ExecuteApplyOverduePolicyResult> {
  const db = resolveDb(dbOverride);
  const contractId = cmd.contractId?.trim() ?? "";

  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for overdue policy enforcement."
    );
  }
  if (!ALLOWED_OVERDUE_MODES.has(cmd.policyMode)) {
    throw new BankingError(
      "INVALID_OVERDUE_POLICY_MODE",
      400,
      `Unsupported overdue policyMode "${String(cmd.policyMode)}".`
    );
  }

  const amountMinor = parseMurabahaBigInt(
    cmd.amountMinor,
    "INVALID_OVERDUE_AMOUNT",
    "amountMinor"
  );
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_OVERDUE_AMOUNT",
      400,
      "Overdue policy amountMinor must be > 0."
    );
  }

  const paymentChannel = mapMurabahaPaymentTypeToChannel(cmd.paymentType);
  const sourceAccountId = cmd.sourceAccountId?.trim() || null;
  const tellerSessionId = cmd.tellerSessionId?.trim() || null;

  // Determine whether cash/deposit/teller sub-ledger collection happens now
  const needsSubLedgerCollection =
    cmd.policyMode !== "TAWIDH_RECOVERY" || cmd.collectImmediately === true;

  if (needsSubLedgerCollection && cmd.paymentType === "DEPOSIT_AUTO" && !sourceAccountId) {
    throw new BankingError(
      "MISSING_SOURCE_ACCOUNT",
      400,
      "sourceAccountId is required when collecting overdue policy via DEPOSIT_AUTO."
    );
  }
  if (needsSubLedgerCollection && cmd.paymentType === "TELLER" && !tellerSessionId) {
    throw new BankingError(
      "MISSING_TELLER_SESSION",
      400,
      "tellerSessionId is required when collecting overdue policy via TELLER."
    );
  }

  // === PHASE 1: ALL FIRESTORE READS ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const [contractSnap, txsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions").where(
        "contractId",
        "==",
        contractId
      )
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      `Murabaha contract ${contractId} not found.`
    );
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError(
      "CONTRACT_NOT_ACTIVE",
      422,
      `Cannot apply overdue policy on contract ${contract.contractNumber} with status ${contract.status}.`
    );
  }

  const partyRef = epochColFromCtx(db, ctx, "parties").doc(contract.partyId);
  const partySnap = await tx.get(partyRef);
  if (!partySnap.exists) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      404,
      `Customer party ${contract.partyId} not found.`
    );
  }
  const party = partySnap.data() as PartyDoc;

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-overdue:${contractId}:${cmd.policyMode}:${ctx.nowIso}`;
  const eventId = makeMurabahaTxId("OVD", `ovd::${contractId}::${idemKey}`);
  const txId = makeMurabahaTxId("MTX", `ovdtx::${contractId}::${idemKey}`);

  let debitGlCode = "";
  let creditGlCode = "";
  let debitMemo = "";
  let creditMemo = "";
  let simulationTag: "NON_SHARIAH_COMPARISON" | null = null;
  let actualCostEvidenceRef: string | null = null;
  let verifiedDirectCostMinorStr: string | null = null;
  let nextOutstandingTawidh = BigInt(contract.outstandingTawidhMinor);

  if (cmd.policyMode === "TAZIR_CHARITY") {
    // HARD SHARIAH SOLVENCY GATE (Quran 2:280 / AAOIFI Shariah Standard 8):
    // Insolvent/distressed debtors MUST be granted respite; Ta'zir requires explicit solvency verification.
    if (
      cmd.solvencyVerified !== true ||
      party.solvencyStatus === "INSOLVENT_DISTRESSED"
    ) {
      throw new BankingError(
        "SOLVENCY_VERIFICATION_REQUIRED",
        422,
        `Ta'zir charity penalty rejected (TAZIR_SOLVENCY_GATE_FAILED): requires solvencyVerified === true and party.solvencyStatus !== "INSOLVENT_DISTRESSED" (got solvencyVerified=${String(cmd.solvencyVerified)}, party.solvencyStatus=${party.solvencyStatus}).`
      );
    }

    const resolvedGls = await batchResolveProductGlsTx(
      tx,
      ctx,
      contract.productCode,
      [
        {
          key: "fundSource",
          role: "FUND_SOURCE",
          options: { paymentType: paymentChannel },
        },
        { key: "charityPool", role: "CHARITY_TAZIR_POOL" },
      ],
      db
    );

    // Double-lock Shariah Income Segregation Guard: Ta'zir MUST NEVER hit any INCOME GL account!
    const charityGlRef = epochDocFromCtx(
      db,
      ctx,
      "gl_accounts",
      resolvedGls.charityPool.glCode
    );
    const charityGlSnap = await tx.get(charityGlRef);
    if (!charityGlSnap.exists) {
      throw new BankingError(
        "GL_ACCOUNT_NOT_FOUND",
        404,
        `Resolved CHARITY_TAZIR_POOL GL ${resolvedGls.charityPool.glCode} does not exist.`
      );
    }
    const charityGlDoc = charityGlSnap.data() as GlAccountDoc;
    if (charityGlDoc.classification === "INCOME") {
      throw new BankingError(
        "TAZIR_INCOME_CONTAMINATION_FORBIDDEN",
        422,
        `Shariah Violation: CHARITY_TAZIR_POOL (${charityGlDoc.glCode}) cannot be an INCOME account.`
      );
    }

    debitGlCode = resolvedGls.fundSource.glCode;
    creditGlCode = resolvedGls.charityPool.glCode;
    debitMemo = `Ta'zir charity collection (${contract.contractNumber})`;
    creditMemo = `Shariah Charity / Ta'zir Pool liability (${contract.contractNumber}) — strictly non-income`;
  } else if (cmd.policyMode === "TAWIDH_RECOVERY") {
    const evidence = cmd.actualCostEvidenceRef?.trim() ?? "";
    if (!evidence || cmd.verifiedDirectCostMinor === undefined) {
      throw new BankingError(
        "TAWIDH_EVIDENCE_OR_CAP_FAILED",
        422,
        "Ta'widh actual-cost recovery requires both a non-empty actualCostEvidenceRef and verifiedDirectCostMinor."
      );
    }
    const verifiedDirectCost = parseMurabahaBigInt(
      cmd.verifiedDirectCostMinor,
      "TAWIDH_EVIDENCE_OR_CAP_FAILED",
      "verifiedDirectCostMinor"
    );
    if (verifiedDirectCost <= 0n || amountMinor > verifiedDirectCost) {
      throw new BankingError(
        "TAWIDH_EVIDENCE_OR_CAP_FAILED",
        422,
        `Ta'widh amount (${amountMinor}) exceeds verified direct actual cost (${verifiedDirectCost}).`
      );
    }

    actualCostEvidenceRef = evidence;
    verifiedDirectCostMinorStr = verifiedDirectCost.toString(10);

    const resolvedGls = await batchResolveProductGlsTx(
      tx,
      ctx,
      contract.productCode,
      [
        {
          key: "fundSource",
          role: "FUND_SOURCE",
          options: { paymentType: paymentChannel },
        },
        { key: "tawidhRecv", role: "TAWIDH_RECEIVABLE" },
        { key: "tawidhIncome", role: "TAWIDH_RECOVERY_INCOME" },
      ],
      db
    );

    if (cmd.collectImmediately === true) {
      debitGlCode = resolvedGls.fundSource.glCode;
      debitMemo = `Immediate Ta'widh direct-cost recovery (${contract.contractNumber}, ref=${evidence})`;
    } else {
      debitGlCode = resolvedGls.tawidhRecv.glCode;
      debitMemo = `Accrued Ta'widh receivable (${contract.contractNumber}, ref=${evidence})`;
      nextOutstandingTawidh += amountMinor;
    }
    creditGlCode = resolvedGls.tawidhIncome.glCode;
    creditMemo = `Ta'widh actual-cost recovery (${contract.contractNumber}, ref=${evidence})`;
  } else {
    // NEUTRAL_COMPARISON — strictly gated behind opt-in sandbox flag
    if (ctx.allowNeutralComparisonMode !== true) {
      throw new BankingError(
        "NEUTRAL_MODE_DISABLED",
        422,
        "NEUTRAL_COMPARISON benchmark mode is disabled unless ctx.allowNeutralComparisonMode === true."
      );
    }

    const fundResolved = await resolveProductGl(
      tx,
      ctx,
      contract.productCode,
      "FUND_SOURCE",
      { paymentType: paymentChannel },
      db
    );
    const feeResolved = await resolveProductGl(
      tx,
      ctx,
      contract.productCode,
      "FEE_INCOME",
      undefined,
      db
    );
    debitGlCode = fundResolved.glCode;
    creditGlCode = feeResolved.glCode;
    debitMemo = `NON_SHARIAH_COMPARISON late fee collection (${contract.contractNumber})`;
    creditMemo = `NON_SHARIAH_COMPARISON fee income (${contract.contractNumber})`;
    simulationTag = "NON_SHARIAH_COMPARISON";
  }

  const legs: JournalLegInput[] = [
    {
      glCode: debitGlCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor,
      memo: debitMemo,
    },
    {
      glCode: creditGlCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor,
      memo: creditMemo,
    },
  ];

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha overdue ${cmd.policyMode} on ${contract.contractNumber}${simulationTag ? ` [${simulationTag}]` : ""}`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs,
    },
    db
  );

  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null =
    null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null =
    null;

  if (needsSubLedgerCollection && cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(
      tx,
      ctx,
      {
        accountId: sourceAccountId!,
        amountMinor,
        expectedAssetCode: "USD",
        referenceId: eventId,
        note: `Overdue ${cmd.policyMode} on ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (depositOp.account.officeId !== contract.officeId) {
      throw new BankingError(
        "DEPOSIT_OFFICE_MISMATCH",
        422,
        `Deposit account ${depositOp.account.accountId} belongs to office ${depositOp.account.officeId}, cannot collect overdue charge for ${contract.officeId}.`
      );
    }
  } else if (needsSubLedgerCollection && cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: tellerSessionId!,
        deltaMinor: amountMinor,
        referenceId: eventId,
        note: `Overdue ${cmd.policyMode} on ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (tellerOp.session.officeId !== contract.officeId) {
      throw new BankingError(
        "TELLER_OFFICE_MISMATCH",
        422,
        `Teller session ${tellerOp.session.sessionId} belongs to office ${tellerOp.session.officeId}, cannot collect overdue charge for ${contract.officeId}.`
      );
    }
  }

  const updatedContract: MurabahaContractDoc =
    nextOutstandingTawidh !== BigInt(contract.outstandingTawidhMinor)
      ? {
          ...contract,
          outstandingTawidhMinor: nextOutstandingTawidh.toString(10),
          version: contract.version + 1,
          updatedAt: ctx.nowIso,
        }
      : contract;

  const eventDoc: MurabahaOverdueEventDoc = {
    eventId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    partyId: contract.partyId,
    policyMode: cmd.policyMode,
    amountMinor: amountMinor.toString(10),
    solvencyVerified: cmd.solvencyVerified === true,
    partySolvencyStatusSnapshot: party.solvencyStatus,
    actualCostEvidenceRef,
    verifiedDirectCostMinor: verifiedDirectCostMinorStr,
    simulationTag,
    journalEntryId: preparedJe.entryId,
    businessDate: ctx.businessDate,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const existingTxs = txsSnap.docs.map(
    (d) => d.data() as MurabahaTransactionDoc
  );
  const nextSeqNo = getNextSeqNo(existingTxs);
  const txDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType:
      cmd.policyMode === "TAWIDH_RECOVERY"
        ? "OVERDUE_TAWIDH"
        : "OVERDUE_TAZIR",
    businessDate: ctx.businessDate,
    paymentType: needsSubLedgerCollection ? cmd.paymentType : null,
    sourceAccountId: needsSubLedgerCollection ? sourceAccountId : null,
    tellerSessionId: needsSubLedgerCollection ? tellerSessionId : null,
    totalAmountMinor: amountMinor.toString(10),
    principalPortionMinor: "0",
    marginPortionMinor: "0",
    tawidhPortionMinor:
      cmd.policyMode === "TAWIDH_RECOVERY" ? amountMinor.toString(10) : "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note:
      cmd.policyMode === "TAZIR_CHARITY"
        ? `Ta'zir charity assessment -> GL ${creditGlCode} (Solvency verified=${String(cmd.solvencyVerified)})`
        : cmd.policyMode === "TAWIDH_RECOVERY"
          ? `Ta'widh direct-cost recovery (ref=${actualCostEvidenceRef}, immediate=${String(cmd.collectImmediately === true)})`
          : `NON_SHARIAH_COMPARISON late fee -> GL ${creditGlCode}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const eventRef = epochColFromCtx(db, ctx, "murabaha_overdue_events").doc(
    eventId
  );
  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT (WRITES ONLY) ===
  return {
    contract: updatedContract,
    event: eventDoc,
    eventId,
    txId,
    journalEntryId: preparedJe.entryId,
    policyMode: cmd.policyMode,
    amountMinor,
    creditGlCode,
    commit: (writeTx: Transaction) => {
      if (preparedJe.idempotentReplay) return;
      preparedJe.commit(writeTx);
      if (depositOp) depositOp.commit(writeTx);
      if (tellerOp) tellerOp.commit(writeTx);
      if (updatedContract !== contract) {
        writeTx.set(contractRef, updatedContract);
      }
      writeTx.set(eventRef, eventDoc);
      writeTx.set(txRef, txDoc);
    },
  };
}

// ============================================================================
// BOUNDED EOD COB HOOK (STEP 03 @SLOT:EOD_COB_HOOKS)
// ============================================================================

/**
 * Bounded per-contract Murabaha EOD COB Hook.
 * Runs OUTSIDE any outer Firestore transaction during `advanceBusinessDay`:
 *   - Queries all `ACTIVE` Murabaha contracts (single-field query, capped at 200).
 *   - For each contract independently, executes:
 *     1. Periodic Margin Accrual (`accrueNextUnaccrued: false`, idempotent)
 *     2. PAR Aging & Incremental Provisioning (idempotent)
 *   - Strict isolation: each contract runs in its own small Firestore transaction.
 */
export async function runMurabahaCobHook(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<EodCobHookResult> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "murabaha_contracts")
    .where("status", "==", "ACTIVE")
    .get();

  const contracts = snap.docs
    .map((d) => d.data() as MurabahaContractDoc)
    .sort((a, b) => a.contractId.localeCompare(b.contractId))
    .slice(0, MAX_COB_CONTRACTS_PER_RUN);

  let processedCount = 0;
  let skippedCount = 0;
  let journalsPosted = 0;

  for (const contract of contracts) {
    const contractCtx: ExecutionContext = {
      ...ctx,
      officeId: contract.officeId,
    };

    // 1. Periodic Margin Accrual (independent bounded transaction)
    const accrualRes = await db.runTransaction(async (tx) => {
      const prepared = await executeAccrueMurabahaMarginTx(
        tx,
        contractCtx,
        {
          contractId: contract.contractId,
          accrueNextUnaccrued: false,
          idempotencyKey: `cob-mrb-accrual:${contract.contractId}:${ctx.businessDate}`,
        },
        db
      );
      prepared.commit(tx);
      return prepared;
    });
    if (accrualRes.journalEntryId) {
      journalsPosted += 1;
    }

    // 2. PAR Aging & Incremental Provisioning (independent bounded transaction)
    const parRes = await db.runTransaction(async (tx) => {
      const prepared = await executeProvisionMurabahaParTx(
        tx,
        contractCtx,
        {
          contractId: contract.contractId,
          idempotencyKey: `cob-mrb-par:${contract.contractId}:${ctx.businessDate}`,
        },
        db
      );
      prepared.commit(tx);
      return prepared;
    });
    if (parRes.journalEntryId) {
      journalsPosted += 1;
    }

    if (
      accrualRes.journalEntryId ||
      parRes.journalEntryId ||
      parRes.overdueInstallmentsMarked > 0
    ) {
      processedCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  return {
    hookName: "murabaha_accrual_and_par_cob",
    processedCount,
    skippedCount,
    journalsPosted,
  };
}

// ============================================================================
// ZERO-COMPOSITE-INDEX READ HELPERS FOR STEP 08C WORKBENCH
// ============================================================================

export async function listMurabahaOverdueEvents(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<MurabahaOverdueEventDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "murabaha_overdue_events")
    .where("officeId", "==", ctx.officeId)
    .get();
  return snap.docs
    .map((d) => d.data() as MurabahaOverdueEventDoc)
    .sort((a, b) => {
      const t = b.createdAt.localeCompare(a.createdAt);
      if (t !== 0) return t;
      return a.eventId.localeCompare(b.eventId);
    });
}

export interface MurabahaLifecycleGlBalancesSnapshot {
  provisionExpenseGlCode: string;
  provisionExpenseMinor: bigint;
  writeOffExpenseGlCode: string;
  writeOffExpenseMinor: bigint;
  tawidhReceivableGlCode: string;
  tawidhReceivableMinor: bigint;
  tawidhRecoveryIncomeGlCode: string;
  tawidhRecoveryIncomeMinor: bigint;
  badDebtRecoveryGlCode: string;
  badDebtRecoveryMinor: bigint;
}

export async function getMurabahaLifecycleGlBalances(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<MurabahaLifecycleGlBalancesSnapshot> {
  const db = resolveDb(dbOverride);
  const product = await loadProductGlMappingTx(null, ctx, "MRB-RETAIL-01", db);
  const roles = product.roleBindings;

  const provCode = roles["PROVISION_EXPENSE"] ?? "";
  const woCode = roles["WRITE_OFF_EXPENSE"] ?? "";
  const tawidhRecvCode = roles["TAWIDH_RECEIVABLE"] ?? "";
  const tawidhIncCode = roles["TAWIDH_RECOVERY_INCOME"] ?? "";
  const badDebtCode = roles["BAD_DEBT_RECOVERY"] ?? "";

  const codes = [
    provCode,
    woCode,
    tawidhRecvCode,
    tawidhIncCode,
    badDebtCode,
  ];
  const snaps = await Promise.all(
    codes.map((code) =>
      code
        ? epochDocFromCtx(
            db,
            ctx,
            "gl_balances",
            `${ctx.officeId}__${code}__USD`
          ).get()
        : Promise.resolve(null)
    )
  );

  const readBal = (idx: number): bigint => {
    const s = snaps[idx];
    if (!s || !s.exists) return 0n;
    const data = s.data() as GlBalanceDoc;
    return BigInt(data.netBalanceMinor);
  };

  return {
    provisionExpenseGlCode: provCode,
    provisionExpenseMinor: readBal(0),
    writeOffExpenseGlCode: woCode,
    writeOffExpenseMinor: readBal(1),
    tawidhReceivableGlCode: tawidhRecvCode,
    tawidhReceivableMinor: readBal(2),
    tawidhRecoveryIncomeGlCode: tawidhIncCode,
    tawidhRecoveryIncomeMinor: readBal(3),
    badDebtRecoveryGlCode: badDebtCode,
    badDebtRecoveryMinor: readBal(4),
  };
}
