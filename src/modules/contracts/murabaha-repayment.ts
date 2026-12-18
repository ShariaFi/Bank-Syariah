import "server-only";
import type {
  DocumentReference,
  Firestore,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import {
  batchResolveProductGlsTx,
  loadProductGlMappingTx,
} from "@/modules/accounting/product-gl.service";
import { prepareDebitDepositTx } from "@/modules/deposits/deposit-service";
import { prepareTellerCashDeltaTx } from "@/modules/deposits/teller-service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc, JournalLegInput } from "@/modules/ledger/types";
import type { PaymentChannelCode } from "@/modules/products/types";
import {
  DEFAULT_ALLOCATION_WATERFALL,
  type MurabahaAllocationSlot,
  type MurabahaContractDoc,
  type MurabahaContractStatus,
  type MurabahaInstallmentDelta,
  type MurabahaInstallmentDoc,
  type MurabahaInstallmentStatus,
  type MurabahaPaymentType,
  type MurabahaTransactionDoc,
  type RepayMurabahaInput,
} from "./murabaha-types";

const ALLOWED_PAYMENT_TYPES = new Set<MurabahaPaymentType>([
  "VAULT",
  "WIRE",
  "TELLER",
  "DEPOSIT_AUTO",
]);

const ALLOWED_WATERFALL_SLOTS = new Set<string>(DEFAULT_ALLOCATION_WATERFALL);

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

export function parseMurabahaBigInt(
  raw: string | bigint,
  errorCode: string,
  label: string
): bigint {
  if (typeof raw === "bigint") return raw;
  const trimmed = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new BankingError(
      errorCode,
      400,
      `${label} must be a valid base-10 integer string.`
    );
  }
  return BigInt(trimmed);
}

export function makeMurabahaTxId(prefix: string, seed: string): string {
  return `${prefix}-${sha256Hex(seed).slice(0, 10).toUpperCase()}`;
}

export function mapMurabahaPaymentTypeToChannel(
  paymentType: MurabahaPaymentType
): PaymentChannelCode {
  if (!ALLOWED_PAYMENT_TYPES.has(paymentType)) {
    throw new BankingError(
      "INVALID_PAYMENT_TYPE",
      400,
      `Unsupported Murabaha paymentType "${String(paymentType)}". Expected VAULT, WIRE, TELLER, or DEPOSIT_AUTO.`
    );
  }
  if (paymentType === "VAULT") return "CASH_VAULT";
  return paymentType;
}

export interface WaterfallInstallmentInput {
  installment: MurabahaInstallmentDoc;
}

export interface WaterfallInstallmentResult {
  installmentId: string;
  seq: number;
  previousStatus: MurabahaInstallmentStatus;
  newStatus: MurabahaInstallmentStatus;
  deltaPrincipalMinor: bigint;
  deltaMarginMinor: bigint;
  nextPaidPrincipalMinor: bigint;
  nextPaidMarginMinor: bigint;
  remPrincipalAfterMinor: bigint;
  remMarginAfterMinor: bigint;
}

export interface WaterfallAllocationResult {
  allocatedTawidhMinor: bigint;
  allocatedPrincipalMinor: bigint;
  allocatedMarginMinor: bigint;
  overpaymentSuspenseDeltaMinor: bigint;
  remainingTawidhMinor: bigint;
  updatedInstallments: WaterfallInstallmentResult[];
  installmentDeltas: MurabahaInstallmentDelta[];
}

/**
 * Pure, deterministic BigInt repayment allocation waterfall (Spec 08 Algorithm 8B.1).
 * Default priority: TAWIDH_RECOVERY -> OVERDUE_PRINCIPAL -> OVERDUE_MARGIN ->
 * CURRENT_PRINCIPAL -> CURRENT_MARGIN -> OVERPAYMENT_SUSPENSE (never negative receivables,
 * never auto-allocating Ta'zir charity into Bank Income).
 */
export function allocateMurabahaRepaymentWaterfall(params: {
  amountMinor: bigint;
  businessDate: string;
  outstandingTawidhMinor: bigint;
  allocationWaterfall: readonly MurabahaAllocationSlot[];
  installments: readonly MurabahaInstallmentDoc[];
}): WaterfallAllocationResult {
  if (params.amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Repayment amountMinor must be strictly positive."
    );
  }

  const waterfall =
    params.allocationWaterfall.length > 0
      ? params.allocationWaterfall
      : DEFAULT_ALLOCATION_WATERFALL;

  for (const slot of waterfall) {
    if (!ALLOWED_WATERFALL_SLOTS.has(slot)) {
      throw new BankingError(
        "INVALID_WATERFALL_SLOT",
        400,
        `Unsupported or forbidden allocation slot: ${slot}`
      );
    }
  }

  const sortedInsts = [...params.installments].sort((a, b) => a.seq - b.seq);

  interface WorkingInst {
    doc: MurabahaInstallmentDoc;
    remPrincipal: bigint;
    remMargin: bigint;
    deltaPrincipal: bigint;
    deltaMargin: bigint;
    isOverdue: boolean;
  }

  const working: WorkingInst[] = [];
  for (const inst of sortedInsts) {
    if (
      inst.status === "SUPERSEDED_RESCHEDULE" ||
      inst.status === "PAID" ||
      inst.status === "WAIVED_IBRA" ||
      inst.status === "WRITTEN_OFF"
    ) {
      continue;
    }
    const remP =
      BigInt(inst.principalDueMinor) -
      BigInt(inst.paidPrincipalMinor) -
      BigInt(inst.writtenOffPrincipalMinor);
    const remM =
      BigInt(inst.marginDueMinor) -
      BigInt(inst.paidMarginMinor) -
      BigInt(inst.waivedIbraMarginMinor) -
      BigInt(inst.writtenOffMarginMinor);
    if (remP <= 0n && remM <= 0n) continue;
    working.push({
      doc: inst,
      remPrincipal: remP > 0n ? remP : 0n,
      remMargin: remM > 0n ? remM : 0n,
      deltaPrincipal: 0n,
      deltaMargin: 0n,
      isOverdue: inst.dueDate < params.businessDate,
    });
  }

  let remaining = params.amountMinor;
  let allocTawidh = 0n;
  let allocPrincipal = 0n;
  let allocMargin = 0n;
  let remTawidhBalance = params.outstandingTawidhMinor;

  for (const slot of waterfall) {
    if (remaining === 0n) break;

    if (slot === "TAWIDH_RECOVERY" && remTawidhBalance > 0n) {
      const take = remaining < remTawidhBalance ? remaining : remTawidhBalance;
      allocTawidh += take;
      remTawidhBalance -= take;
      remaining -= take;
    } else if (slot === "OVERDUE_PRINCIPAL") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (!w.isOverdue || w.remPrincipal === 0n) continue;
        const take = remaining < w.remPrincipal ? remaining : w.remPrincipal;
        w.deltaPrincipal += take;
        w.remPrincipal -= take;
        allocPrincipal += take;
        remaining -= take;
      }
    } else if (slot === "OVERDUE_MARGIN") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (!w.isOverdue || w.remMargin === 0n) continue;
        const take = remaining < w.remMargin ? remaining : w.remMargin;
        w.deltaMargin += take;
        w.remMargin -= take;
        allocMargin += take;
        remaining -= take;
      }
    } else if (slot === "CURRENT_PRINCIPAL") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (w.isOverdue || w.remPrincipal === 0n) continue;
        const take = remaining < w.remPrincipal ? remaining : w.remPrincipal;
        w.deltaPrincipal += take;
        w.remPrincipal -= take;
        allocPrincipal += take;
        remaining -= take;
      }
    } else if (slot === "CURRENT_MARGIN") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (w.isOverdue || w.remMargin === 0n) continue;
        const take = remaining < w.remMargin ? remaining : w.remMargin;
        w.deltaMargin += take;
        w.remMargin -= take;
        allocMargin += take;
        remaining -= take;
      }
    }
  }

  // Leftover strictly routes to OVERPAYMENT_SUSPENSE (never negative receivables)
  const overpaymentDelta = remaining;

  if (
    allocTawidh + allocPrincipal + allocMargin + overpaymentDelta !==
    params.amountMinor
  ) {
    throw new BankingError(
      "WATERFALL_CONSERVATION_ERROR",
      500,
      "Allocated portions do not sum to repayment amount."
    );
  }

  const updatedInstallments: WaterfallInstallmentResult[] = [];
  const installmentDeltas: MurabahaInstallmentDelta[] = [];

  for (const w of working) {
    if (w.deltaPrincipal === 0n && w.deltaMargin === 0n) continue;
    const newInstStatus: MurabahaInstallmentStatus =
      w.remPrincipal === 0n && w.remMargin === 0n ? "PAID" : "PARTIALLY_PAID";
    const nextPaidP = BigInt(w.doc.paidPrincipalMinor) + w.deltaPrincipal;
    const nextPaidM = BigInt(w.doc.paidMarginMinor) + w.deltaMargin;

    updatedInstallments.push({
      installmentId: w.doc.installmentId,
      seq: w.doc.seq,
      previousStatus: w.doc.status,
      newStatus: newInstStatus,
      deltaPrincipalMinor: w.deltaPrincipal,
      deltaMarginMinor: w.deltaMargin,
      nextPaidPrincipalMinor: nextPaidP,
      nextPaidMarginMinor: nextPaidM,
      remPrincipalAfterMinor: w.remPrincipal,
      remMarginAfterMinor: w.remMargin,
    });

    installmentDeltas.push({
      installmentId: w.doc.installmentId,
      seq: w.doc.seq,
      principalDeltaMinor: w.deltaPrincipal.toString(10),
      marginDeltaMinor: w.deltaMargin.toString(10),
      previousStatus: w.doc.status,
      newStatus: newInstStatus,
    });
  }

  return {
    allocatedTawidhMinor: allocTawidh,
    allocatedPrincipalMinor: allocPrincipal,
    allocatedMarginMinor: allocMargin,
    overpaymentSuspenseDeltaMinor: overpaymentDelta,
    remainingTawidhMinor: remTawidhBalance,
    updatedInstallments,
    installmentDeltas,
  };
}

export interface ExecuteMurabahaRepaymentResult {
  contract: MurabahaContractDoc;
  transaction: MurabahaTransactionDoc;
  txId: string;
  journalEntryId: string;
  allocatedPrincipalMinor: bigint;
  allocatedMarginMinor: bigint;
  allocatedTawidhMinor: bigint;
  overpaymentSuspenseMinor: bigint;
  contractStatus: MurabahaContractStatus;
  commit: (writeTx: Transaction) => void;
}

/**
 * Composable 2-Phase Transaction Handler for MURABAHA_CONTRACT:REPAY (Step 08B).
 *
 * - Zero composite indexes: single-field .where("contractId", "==", ...) + in-memory sort.
 * - Zero hardcoded GL codes: dynamically resolves FUND_SOURCE (with paymentType override),
 *   RECEIVABLE_CONTROL, DEFERRED_MARGIN_RECV, TAWIDH_RECEIVABLE, OVERPAYMENT_SUSPENSE,
 *   UNEARNED_MARGIN, and RECOGNIZED_MARGIN_INCOME via MRB-RETAIL-01.
 * - Atomically composes prepareDebitDepositTx (DEPOSIT_AUTO) or prepareTellerCashDeltaTx
 *   (TELLER) in Phase 1/2 before committing any Firestore writes.
 */
export async function executeMurabahaRepaymentTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: RepayMurabahaInput,
  dbOverride?: Firestore
): Promise<ExecuteMurabahaRepaymentResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const contractId = cmd.contractId?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for Murabaha repayment."
    );
  }
  const amountMinor = parseMurabahaBigInt(
    cmd.amountMinor,
    "INVALID_AMOUNT",
    "amountMinor"
  );
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Repayment amountMinor must be strictly positive."
    );
  }

  const channel = mapMurabahaPaymentTypeToChannel(cmd.paymentType);
  const sourceAccountId = cmd.sourceAccountId?.trim() || null;
  const tellerSessionId = cmd.tellerSessionId?.trim() || null;

  if (cmd.paymentType === "DEPOSIT_AUTO" && !sourceAccountId) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_REQUIRED",
      400,
      "DEPOSIT_AUTO repayment requires sourceAccountId."
    );
  }
  if (cmd.paymentType === "TELLER" && !tellerSessionId) {
    throw new BankingError(
      "TELLER_SESSION_REQUIRED",
      400,
      "TELLER repayment requires tellerSessionId."
    );
  }

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-repay:${contractId}:${amountMinor.toString(10)}:${ctx.nowIso}`;

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO COMPOSITE INDEXES, ZERO WRITES) ===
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
      409,
      `Cannot repay contract ${contract.contractNumber} in status ${contract.status}.`
    );
  }

  const [productMap, resolvedGls] = await Promise.all([
    loadProductGlMappingTx(tx, ctx, contract.productCode, db),
    batchResolveProductGlsTx(
      tx,
      ctx,
      contract.productCode,
      [
        {
          key: "fundSource",
          role: "FUND_SOURCE",
          options: { paymentType: channel, assetCode: "USD" },
        },
        {
          key: "receivable",
          role: "RECEIVABLE_CONTROL",
          options: { assetCode: "USD" },
        },
        {
          key: "deferredMargin",
          role: "DEFERRED_MARGIN_RECV",
          options: { assetCode: "USD" },
        },
        {
          key: "tawidhRecv",
          role: "TAWIDH_RECEIVABLE",
          options: { assetCode: "USD" },
        },
        {
          key: "overpaymentSuspense",
          role: "OVERPAYMENT_SUSPENSE",
          options: { assetCode: "USD" },
        },
        {
          key: "unearnedMargin",
          role: "UNEARNED_MARGIN",
          options: { assetCode: "USD" },
        },
        {
          key: "recognizedMargin",
          role: "RECOGNIZED_MARGIN_INCOME",
          options: { assetCode: "USD" },
        },
      ],
      db
    ),
  ]);

  // === PHASE 2: WATERFALL COMPUTATION, SUB-LEDGER VALIDATION & JOURNAL PREPARE ===
  const sortedTxs = txsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const nextSeqNo = sortedTxs.length === 0 ? 1 : sortedTxs[0].seqNo + 1;

  const instRefById = new Map<string, DocumentReference>();
  const instDocById = new Map<string, MurabahaInstallmentDoc>();
  const allInstallments: MurabahaInstallmentDoc[] = [];
  for (const d of instSnap.docs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    instRefById.set(inst.installmentId, d.ref);
    instDocById.set(inst.installmentId, inst);
    allInstallments.push(inst);
  }

  const wf = allocateMurabahaRepaymentWaterfall({
    amountMinor,
    businessDate: ctx.businessDate,
    outstandingTawidhMinor: BigInt(contract.outstandingTawidhMinor),
    allocationWaterfall: contract.allocationWaterfall,
    installments: allInstallments,
  });

  // Guard against any impossible negative receivable invariant
  const nextOutPrincipal =
    BigInt(contract.outstandingPrincipalMinor) - wf.allocatedPrincipalMinor;
  const nextOutMargin =
    BigInt(contract.outstandingDeferredMarginMinor) - wf.allocatedMarginMinor;
  if (nextOutPrincipal < 0n || nextOutMargin < 0n) {
    throw new BankingError(
      "RECEIVABLE_NEGATIVE_INVARIANT",
      500,
      `Waterfall allocation would drive contract ${contract.contractId} receivable negative.`
    );
  }

  // Construct balanced GL legs (strictly omitting 0n legs)
  const legs: JournalLegInput[] = [
    {
      glCode: resolvedGls.fundSource.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor,
      memo: `Murabaha repayment collection (${contract.contractNumber}, ${cmd.paymentType})`,
    },
  ];
  if (wf.allocatedPrincipalMinor > 0n) {
    legs.push({
      glCode: resolvedGls.receivable.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: wf.allocatedPrincipalMinor,
      memo: `Murabaha principal repayment (${contract.contractNumber})`,
    });
  }
  if (wf.allocatedMarginMinor > 0n) {
    legs.push({
      glCode: resolvedGls.deferredMargin.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: wf.allocatedMarginMinor,
      memo: `Murabaha deferred margin collection (${contract.contractNumber})`,
    });
  }
  if (wf.allocatedTawidhMinor > 0n) {
    legs.push({
      glCode: resolvedGls.tawidhRecv.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: wf.allocatedTawidhMinor,
      memo: `Ta'widh actual-cost receivable recovery (${contract.contractNumber})`,
    });
  }
  if (wf.overpaymentSuspenseDeltaMinor > 0n) {
    legs.push({
      glCode: resolvedGls.overpaymentSuspense.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: wf.overpaymentSuspenseDeltaMinor,
      memo: `Customer overpayment suspense liability (${contract.contractNumber})`,
    });
  }

  // If product accounting regime is CASH_BASED, recognize collected margin immediately
  let cashBasedAccrualDelta = 0n;
  if (
    productMap.accountingRegime === "CASH_BASED" &&
    wf.allocatedMarginMinor > 0n
  ) {
    const unaccruedAvail = BigInt(contract.unaccruedMarginMinor);
    cashBasedAccrualDelta =
      wf.allocatedMarginMinor < unaccruedAvail
        ? wf.allocatedMarginMinor
        : unaccruedAvail;
    if (cashBasedAccrualDelta > 0n) {
      legs.push({
        glCode: resolvedGls.unearnedMargin.glCode,
        assetCode: "USD",
        side: "DEBIT",
        amountMinor: cashBasedAccrualDelta,
        memo: `Cash-basis margin recognition release (${contract.contractNumber})`,
      });
      legs.push({
        glCode: resolvedGls.recognizedMargin.glCode,
        assetCode: "USD",
        side: "CREDIT",
        amountMinor: cashBasedAccrualDelta,
        memo: `Cash-basis recognized Murabaha margin (${contract.contractNumber})`,
      });
    }
  }

  const txId = makeMurabahaTxId("MTX", `repay::${contractId}::${idemKey}`);

  // Phase 1/2 sub-ledger pre-checks + prepareJournalEntryTx (all reads, zero writes until Phase 3)
  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha repayment ${contract.contractNumber} (P=${wf.allocatedPrincipalMinor}, M=${wf.allocatedMarginMinor}, W=${wf.allocatedTawidhMinor}, Susp=${wf.overpaymentSuspenseDeltaMinor})`,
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
        amountMinor,
        expectedAssetCode: "USD",
        referenceId: txId,
        note: `Murabaha repayment ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (depositOp.account.officeId !== contract.officeId) {
      throw new BankingError(
        "DEPOSIT_OFFICE_MISMATCH",
        422,
        `Deposit account ${depositOp.account.accountId} belongs to office ${depositOp.account.officeId}, cannot repay contract in ${contract.officeId}.`
      );
    }
  } else if (cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: tellerSessionId!,
        deltaMinor: amountMinor,
        referenceId: txId,
        note: `Murabaha repayment ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (tellerOp.session.officeId !== contract.officeId) {
      throw new BankingError(
        "TELLER_OFFICE_MISMATCH",
        422,
        `Teller session ${tellerOp.session.sessionId} belongs to office ${tellerOp.session.officeId}, cannot repay contract in ${contract.officeId}.`
      );
    }
  }

  const nextOutTawidh = wf.remainingTawidhMinor;
  const nextSuspense =
    BigInt(contract.overpaymentSuspenseMinor) +
    wf.overpaymentSuspenseDeltaMinor;
  const isFullyPaid =
    nextOutPrincipal === 0n && nextOutMargin === 0n && nextOutTawidh === 0n;
  const nextStatus: MurabahaContractStatus = isFullyPaid
    ? "CLOSED_PAID"
    : "ACTIVE";

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    status: nextStatus,
    paidPrincipalMinor: (
      BigInt(contract.paidPrincipalMinor) + wf.allocatedPrincipalMinor
    ).toString(10),
    paidMarginMinor: (
      BigInt(contract.paidMarginMinor) + wf.allocatedMarginMinor
    ).toString(10),
    outstandingPrincipalMinor: nextOutPrincipal.toString(10),
    outstandingDeferredMarginMinor: nextOutMargin.toString(10),
    accruedMarginMinor: (
      BigInt(contract.accruedMarginMinor) + cashBasedAccrualDelta
    ).toString(10),
    unaccruedMarginMinor: (
      BigInt(contract.unaccruedMarginMinor) - cashBasedAccrualDelta
    ).toString(10),
    outstandingTawidhMinor: nextOutTawidh.toString(10),
    overpaymentSuspenseMinor: nextSuspense.toString(10),
    closedBusinessDate: isFullyPaid ? ctx.businessDate : null,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const txDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "REPAYMENT",
    businessDate: ctx.businessDate,
    paymentType: cmd.paymentType,
    sourceAccountId,
    tellerSessionId,
    totalAmountMinor: amountMinor.toString(10),
    principalPortionMinor: wf.allocatedPrincipalMinor.toString(10),
    marginPortionMinor: wf.allocatedMarginMinor.toString(10),
    tawidhPortionMinor: wf.allocatedTawidhMinor.toString(10),
    overpaymentSuspenseDeltaMinor: wf.overpaymentSuspenseDeltaMinor.toString(10),
    ibraRebateMinor: "0",
    installmentDeltas: wf.installmentDeltas,
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note:
      cmd.note?.trim() ||
      `Murabaha repayment (${cmd.paymentType}) on ${contract.contractNumber}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const txRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId);

  // === PHASE 3: ATOMIC COMMIT CLOSURE (WRITES ONLY) ===
  return {
    contract: updatedContract,
    transaction: txDoc,
    txId,
    journalEntryId: preparedJe.entryId,
    allocatedPrincipalMinor: wf.allocatedPrincipalMinor,
    allocatedMarginMinor: wf.allocatedMarginMinor,
    allocatedTawidhMinor: wf.allocatedTawidhMinor,
    overpaymentSuspenseMinor: wf.overpaymentSuspenseDeltaMinor,
    contractStatus: nextStatus,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      if (depositOp) depositOp.commit(writeTx);
      if (tellerOp) tellerOp.commit(writeTx);

      for (const u of wf.updatedInstallments) {
        const ref = instRefById.get(u.installmentId)!;
        const orig = instDocById.get(u.installmentId)!;
        writeTx.update(ref, {
          paidPrincipalMinor: u.nextPaidPrincipalMinor.toString(10),
          paidMarginMinor: u.nextPaidMarginMinor.toString(10),
          status: u.newStatus,
          paidBusinessDate:
            u.newStatus === "PAID" ? ctx.businessDate : orig.paidBusinessDate,
          version: orig.version + 1,
        });
      }

      writeTx.update(contractRef, {
        status: updatedContract.status,
        paidPrincipalMinor: updatedContract.paidPrincipalMinor,
        paidMarginMinor: updatedContract.paidMarginMinor,
        outstandingPrincipalMinor: updatedContract.outstandingPrincipalMinor,
        outstandingDeferredMarginMinor:
          updatedContract.outstandingDeferredMarginMinor,
        accruedMarginMinor: updatedContract.accruedMarginMinor,
        unaccruedMarginMinor: updatedContract.unaccruedMarginMinor,
        outstandingTawidhMinor: updatedContract.outstandingTawidhMinor,
        overpaymentSuspenseMinor: updatedContract.overpaymentSuspenseMinor,
        closedBusinessDate: updatedContract.closedBusinessDate,
        version: updatedContract.version,
        updatedAt: updatedContract.updatedAt,
      });

      writeTx.set(txRef, txDoc);
    },
  };
}

/**
 * Dynamically reads the live OVERPAYMENT_SUSPENSE control GL balance for the active office
 * via MRB-RETAIL-01 (zero hardcoded GL codes).
 */
export async function getMurabahaOverpaymentSuspenseBalance(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<{ glCode: string; balanceMinor: bigint }> {
  const db = resolveDb(dbOverride);
  const productMap = await loadProductGlMappingTx(
    null,
    ctx,
    "MRB-RETAIL-01",
    db
  );
  const glCode = productMap.roleBindings.OVERPAYMENT_SUSPENSE ?? "";
  if (!glCode) return { glCode: "", balanceMinor: 0n };
  const snap = await epochDocFromCtx(
    db,
    ctx,
    "gl_balances",
    `${ctx.officeId}__${glCode}__USD`
  ).get();
  if (!snap.exists) return { glCode, balanceMinor: 0n };
  const bal = snap.data() as GlBalanceDoc;
  return { glCode, balanceMinor: BigInt(bal.netBalanceMinor) };
}
