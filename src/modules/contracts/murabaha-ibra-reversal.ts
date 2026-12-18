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
} from "@/modules/accounting/product-gl.service";
import {
  prepareCreditDepositTx,
  prepareDebitDepositTx,
} from "@/modules/deposits/deposit-service";
import { prepareTellerCashDeltaTx } from "@/modules/deposits/teller-service";
import {
  prepareJournalEntryTx,
  prepareReverseJournalEntryTx,
} from "@/modules/ledger/ledger-engine";
import type { JournalEntryDoc, JournalLegInput } from "@/modules/ledger/types";
import {
  makeMurabahaTxId,
  mapMurabahaPaymentTypeToChannel,
  parseMurabahaBigInt,
} from "./murabaha-repayment";
import type {
  EarlySettleMurabahaInput,
  MurabahaContractDoc,
  MurabahaContractStatus,
  MurabahaInstallmentDelta,
  MurabahaInstallmentDoc,
  MurabahaInstallmentStatus,
  MurabahaTransactionDoc,
  ReverseMurabahaTxInput,
} from "./murabaha-types";

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

export interface ExecuteEarlySettlementIbraResult {
  contract: MurabahaContractDoc;
  transaction: MurabahaTransactionDoc;
  txId: string;
  journalEntryId: string;
  netPayoffMinor: bigint;
  ibraRebateMinor: bigint;
  recognizedFinalMarginMinor: bigint;
  commit: (writeTx: Transaction) => void;
}

/**
 * Composable 2-Phase Transaction Handler for MURABAHA_CONTRACT:EARLY_SETTLE (Step 08B).
 *
 * Under AAOIFI Shariah Standard No. 8 (Murabaha):
 * - Voluntary discretionary Ibra rebate bounded strictly by 0n <= ibraRebateMinor <= unaccruedMarginMinor.
 * - Cancels rebated unearned margin (DR UNEARNED_MARGIN / CR DEFERRED_MARGIN_RECV).
 * - Recognizes remaining non-rebated unaccrued margin upon full settlement
 *   (DR UNEARNED_MARGIN / CR RECOGNIZED_MARGIN_INCOME).
 * - Collects net payoff (remPrincipal + netMarginPayable + remTawidh) from FUND_SOURCE,
 *   atomically invoking prepareDebitDepositTx (DEPOSIT_AUTO) or prepareTellerCashDeltaTx (TELLER).
 * - Distributes Ibra rebate backward from final installment to earliest unaccrued installment.
 */
export async function executeEarlySettlementIbraTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: EarlySettleMurabahaInput,
  dbOverride?: Firestore
): Promise<ExecuteEarlySettlementIbraResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const contractId = cmd.contractId?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for early settlement."
    );
  }
  const ibraRebateMinor = parseMurabahaBigInt(
    cmd.ibraRebateMinor,
    "INVALID_IBRA_REBATE",
    "ibraRebateMinor"
  );
  if (ibraRebateMinor < 0n) {
    throw new BankingError(
      "INVALID_IBRA_REBATE",
      400,
      "ibraRebateMinor cannot be negative."
    );
  }

  const channel = mapMurabahaPaymentTypeToChannel(cmd.paymentType);
  const sourceAccountId = cmd.sourceAccountId?.trim() || null;
  const tellerSessionId = cmd.tellerSessionId?.trim() || null;

  if (cmd.paymentType === "DEPOSIT_AUTO" && !sourceAccountId) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_REQUIRED",
      400,
      "DEPOSIT_AUTO early settlement requires sourceAccountId."
    );
  }
  if (cmd.paymentType === "TELLER" && !tellerSessionId) {
    throw new BankingError(
      "TELLER_SESSION_REQUIRED",
      400,
      "TELLER early settlement requires tellerSessionId."
    );
  }

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-ibra:${contractId}:${ibraRebateMinor.toString(10)}:${ctx.nowIso}`;

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO COMPOSITE INDEXES) ===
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
      `Cannot early-settle contract ${contract.contractNumber} in status ${contract.status}.`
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
        key: "unearnedMargin",
        role: "UNEARNED_MARGIN",
        options: { assetCode: "USD" },
      },
      {
        key: "recognizedMargin",
        role: "RECOGNIZED_MARGIN_INCOME",
        options: { assetCode: "USD" },
      },
      {
        key: "tawidhRecv",
        role: "TAWIDH_RECEIVABLE",
        options: { assetCode: "USD" },
      },
    ],
    db
  );

  // === PHASE 2: IBRA BOUNDS, MULTI-LEG JOURNAL & SUB-LEDGER PREPARE ===
  const remPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const remDeferredMargin = BigInt(contract.outstandingDeferredMarginMinor);
  const unaccruedMargin = BigInt(contract.unaccruedMarginMinor);
  const remTawidh = BigInt(contract.outstandingTawidhMinor);

  if (ibraRebateMinor > unaccruedMargin) {
    throw new BankingError(
      "IBRA_EXCEEDS_UNACCRUED_MARGIN",
      422,
      `Voluntary Ibra rebate (${ibraRebateMinor}) exceeds remaining unaccrued margin (${unaccruedMargin}).`
    );
  }
  if (ibraRebateMinor > remDeferredMargin) {
    throw new BankingError(
      "IBRA_EXCEEDS_UNACCRUED_MARGIN",
      422,
      `Voluntary Ibra rebate (${ibraRebateMinor}) exceeds remaining deferred margin receivable (${remDeferredMargin}).`
    );
  }

  const netMarginPayable = remDeferredMargin - ibraRebateMinor;
  const nonRebatedUnaccruedMargin = unaccruedMargin - ibraRebateMinor;
  const netPayoffMinor = remPrincipal + netMarginPayable + remTawidh;

  const legs: JournalLegInput[] = [];
  if (ibraRebateMinor > 0n) {
    // Cancel rebated unearned margin against deferred margin receivable (DR 2310 / CR 1215)
    legs.push({
      glCode: resolvedGls.unearnedMargin.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: ibraRebateMinor,
      memo: `Voluntary Ibra rebate cancellation (${contract.contractNumber})`,
    });
    legs.push({
      glCode: resolvedGls.deferredMargin.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: ibraRebateMinor,
      memo: `Deferred margin reduced by voluntary Ibra (${contract.contractNumber})`,
    });
  }
  if (nonRebatedUnaccruedMargin > 0n) {
    // Recognize remaining non-rebated unearned margin upon full settlement (DR 2310 / CR 4110)
    legs.push({
      glCode: resolvedGls.unearnedMargin.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: nonRebatedUnaccruedMargin,
      memo: `Final unearned margin release on early settlement (${contract.contractNumber})`,
    });
    legs.push({
      glCode: resolvedGls.recognizedMargin.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: nonRebatedUnaccruedMargin,
      memo: `Recognized Murabaha margin on early settlement (${contract.contractNumber})`,
    });
  }
  if (netPayoffMinor > 0n) {
    legs.push({
      glCode: resolvedGls.fundSource.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: netPayoffMinor,
      memo: `Early settlement net payoff (${contract.contractNumber}, ${cmd.paymentType})`,
    });
    if (remPrincipal > 0n) {
      legs.push({
        glCode: resolvedGls.receivable.glCode,
        assetCode: "USD",
        side: "CREDIT",
        amountMinor: remPrincipal,
        memo: `Early settlement principal payoff (${contract.contractNumber})`,
      });
    }
    if (netMarginPayable > 0n) {
      legs.push({
        glCode: resolvedGls.deferredMargin.glCode,
        assetCode: "USD",
        side: "CREDIT",
        amountMinor: netMarginPayable,
        memo: `Early settlement net margin payoff (${contract.contractNumber})`,
      });
    }
    if (remTawidh > 0n) {
      legs.push({
        glCode: resolvedGls.tawidhRecv.glCode,
        assetCode: "USD",
        side: "CREDIT",
        amountMinor: remTawidh,
        memo: `Early settlement Ta'widh recovery (${contract.contractNumber})`,
      });
    }
  }

  if (legs.length < 2) {
    throw new BankingError(
      "NOTHING_TO_SETTLE",
      422,
      `Contract ${contract.contractNumber} has zero remaining balance to early-settle.`
    );
  }

  const sortedTxs = txsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const nextSeqNo = sortedTxs.length === 0 ? 1 : sortedTxs[0].seqNo + 1;

  const txId = makeMurabahaTxId("MTX", `ibra::${contractId}::${idemKey}`);

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Early settlement (Ibra=${ibraRebateMinor}, NetPayoff=${netPayoffMinor}) on ${contract.contractNumber}`,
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

  if (netPayoffMinor > 0n && cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(
      tx,
      ctx,
      {
        accountId: sourceAccountId!,
        amountMinor: netPayoffMinor,
        expectedAssetCode: "USD",
        referenceId: txId,
        note: `Early settlement ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (depositOp.account.officeId !== contract.officeId) {
      throw new BankingError(
        "DEPOSIT_OFFICE_MISMATCH",
        422,
        `Deposit account ${depositOp.account.accountId} belongs to office ${depositOp.account.officeId}, cannot settle contract in ${contract.officeId}.`
      );
    }
  } else if (netPayoffMinor > 0n && cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: tellerSessionId!,
        deltaMinor: netPayoffMinor,
        referenceId: txId,
        note: `Early settlement ${contract.contractNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (tellerOp.session.officeId !== contract.officeId) {
      throw new BankingError(
        "TELLER_OFFICE_MISMATCH",
        422,
        `Teller session ${tellerOp.session.sessionId} belongs to office ${tellerOp.session.officeId}, cannot settle contract in ${contract.officeId}.`
      );
    }
  }

  // Distribute Ibra rebate backward from final installment to earliest unaccrued installment
  let ibraToAllocate = ibraRebateMinor;
  const openInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .filter(
      (x) =>
        x.doc.status !== "PAID" &&
        x.doc.status !== "SUPERSEDED_RESCHEDULE" &&
        x.doc.status !== "WAIVED_IBRA" &&
        x.doc.status !== "WRITTEN_OFF"
    )
    .sort((a, b) => a.doc.seq - b.doc.seq);

  const instUpdates: Array<{
    ref: DocumentReference;
    patch: Record<string, unknown>;
  }> = [];
  const installmentDeltas: MurabahaInstallmentDelta[] = [];

  for (let i = openInsts.length - 1; i >= 0; i--) {
    const { ref, doc } = openInsts[i];
    const remP =
      BigInt(doc.principalDueMinor) -
      BigInt(doc.paidPrincipalMinor) -
      BigInt(doc.writtenOffPrincipalMinor);
    const remM =
      BigInt(doc.marginDueMinor) -
      BigInt(doc.paidMarginMinor) -
      BigInt(doc.waivedIbraMarginMinor) -
      BigInt(doc.writtenOffMarginMinor);
    const instUnaccrued =
      BigInt(doc.marginDueMinor) - BigInt(doc.accruedMarginMinor);
    const maxIbraForInst = remM < instUnaccrued ? remM : instUnaccrued;
    const ibraHere =
      ibraToAllocate < maxIbraForInst ? ibraToAllocate : maxIbraForInst;
    ibraToAllocate -= ibraHere;
    const marginPaidHere = remM - ibraHere;
    const finalAccruedHere =
      BigInt(doc.accruedMarginMinor) + (instUnaccrued - ibraHere);
    const newInstStatus: MurabahaInstallmentStatus =
      ibraHere > 0n ? "WAIVED_IBRA" : "PAID";

    instUpdates.push({
      ref,
      patch: {
        paidPrincipalMinor: (BigInt(doc.paidPrincipalMinor) + remP).toString(
          10
        ),
        paidMarginMinor: (
          BigInt(doc.paidMarginMinor) + marginPaidHere
        ).toString(10),
        waivedIbraMarginMinor: (
          BigInt(doc.waivedIbraMarginMinor) + ibraHere
        ).toString(10),
        accruedMarginMinor: finalAccruedHere.toString(10),
        status: newInstStatus,
        paidBusinessDate: ctx.businessDate,
        version: doc.version + 1,
      },
    });

    installmentDeltas.unshift({
      installmentId: doc.installmentId,
      seq: doc.seq,
      principalDeltaMinor: remP.toString(10),
      marginDeltaMinor: marginPaidHere.toString(10),
      previousStatus: doc.status,
      newStatus: newInstStatus,
    });
  }

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    status: "CLOSED_EARLY_IBRA",
    paidPrincipalMinor: (
      BigInt(contract.paidPrincipalMinor) + remPrincipal
    ).toString(10),
    paidMarginMinor: (
      BigInt(contract.paidMarginMinor) + netMarginPayable
    ).toString(10),
    outstandingPrincipalMinor: "0",
    outstandingDeferredMarginMinor: "0",
    accruedMarginMinor: (
      BigInt(contract.accruedMarginMinor) + nonRebatedUnaccruedMargin
    ).toString(10),
    unaccruedMarginMinor: "0",
    ibraRebateMinor: (
      BigInt(contract.ibraRebateMinor) + ibraRebateMinor
    ).toString(10),
    outstandingTawidhMinor: "0",
    closedBusinessDate: ctx.businessDate,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const txDoc: MurabahaTransactionDoc = {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "EARLY_SETTLEMENT_IBRA",
    businessDate: ctx.businessDate,
    paymentType: cmd.paymentType,
    sourceAccountId,
    tellerSessionId,
    totalAmountMinor: netPayoffMinor.toString(10),
    principalPortionMinor: remPrincipal.toString(10),
    marginPortionMinor: netMarginPayable.toString(10),
    tawidhPortionMinor: remTawidh.toString(10),
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: ibraRebateMinor.toString(10),
    installmentDeltas,
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note:
      cmd.note?.trim() ||
      `Early settlement with voluntary Ibra rebate on ${contract.contractNumber}`,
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
    netPayoffMinor,
    ibraRebateMinor,
    recognizedFinalMarginMinor: nonRebatedUnaccruedMargin,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      if (depositOp) depositOp.commit(writeTx);
      if (tellerOp) tellerOp.commit(writeTx);
      for (const u of instUpdates) {
        writeTx.update(u.ref, u.patch);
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
        ibraRebateMinor: updatedContract.ibraRebateMinor,
        outstandingTawidhMinor: updatedContract.outstandingTawidhMinor,
        closedBusinessDate: updatedContract.closedBusinessDate,
        version: updatedContract.version,
        updatedAt: updatedContract.updatedAt,
      });
      writeTx.set(txRef, txDoc);
    },
  };
}

export interface ExecuteReverseMurabahaTxResult {
  contract: MurabahaContractDoc;
  reversalTx: MurabahaTransactionDoc;
  reversalTxId: string;
  mirrorJournalEntryId: string;
  contractStatus: MurabahaContractStatus;
  commit: (writeTx: Transaction) => void;
}

/**
 * Composable 2-Phase Transaction Handler for MURABAHA_CONTRACT:REVERSE_TX (Step 08B).
 *
 * Enforces strict chronological LIFO reversal ordering on REPAYMENT transactions:
 * - Rejects double reversals with 409 ALREADY_REVERSED.
 * - Rejects non-LIFO reversals with 409 REVERSAL_LIFO_VIOLATION.
 * - Rejects reversing ORIGINATION (422 CANNOT_REVERSE_ORIGINATION) or non-REPAYMENT types.
 * - Posts a linked Mirror Reversal journal entry via prepareReverseJournalEntryTx (marking
 *   the original JE REVERSED and enforcing GL Closure guards).
 * - Restores exact per-installment paidPrincipalMinor, paidMarginMinor, status, and contract
 *   overpaymentSuspenseMinor, automatically reopening CLOSED_PAID -> ACTIVE.
 * - Performs atomic inverse sub-ledger sync (prepareCreditDepositTx / prepareTellerCashDeltaTx).
 */
export async function executeReverseMurabahaTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: ReverseMurabahaTxInput,
  commandId?: string,
  dbOverride?: Firestore
): Promise<ExecuteReverseMurabahaTxResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const contractId = cmd.contractId?.trim() ?? "";
  const targetTxId = cmd.targetTxId?.trim() ?? "";
  const reason = cmd.reason?.trim() ?? "";
  if (!contractId) {
    throw new BankingError(
      "CONTRACT_NOT_FOUND",
      404,
      "contractId is required for LIFO reversal."
    );
  }
  if (!targetTxId) {
    throw new BankingError(
      "TX_NOT_FOUND",
      404,
      "targetTxId is required for LIFO reversal."
    );
  }
  if (!reason) {
    throw new BankingError(
      "VALIDATION_REASON_REQUIRED",
      400,
      "A non-empty reason is required to reverse a Murabaha transaction."
    );
  }

  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-rev:${contractId}:${targetTxId}:${ctx.nowIso}`;

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO COMPOSITE INDEXES) ===
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const targetTxRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(
    targetTxId
  );

  const [contractSnap, targetTxSnap, recentTxsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(targetTxRef),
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
  if (!targetTxSnap.exists) {
    throw new BankingError(
      "TX_NOT_FOUND",
      404,
      `Murabaha transaction ${targetTxId} not found.`
    );
  }

  const contract = contractSnap.data() as MurabahaContractDoc;
  const targetTx = targetTxSnap.data() as MurabahaTransactionDoc;

  if (targetTx.contractId !== contract.contractId) {
    throw new BankingError(
      "TX_CONTRACT_MISMATCH",
      400,
      `Transaction ${targetTx.txId} does not belong to contract ${contract.contractId}.`
    );
  }
  if (targetTx.reversed) {
    throw new BankingError(
      "ALREADY_REVERSED",
      409,
      `Transaction ${targetTx.txId} was already reversed by ${targetTx.reversedByTxId} (TX_ALREADY_REVERSED).`
    );
  }
  if (targetTx.txType === "ORIGINATION") {
    throw new BankingError(
      "CANNOT_REVERSE_ORIGINATION",
      422,
      `Cannot LIFO-reverse contract ORIGINATION transaction ${targetTx.txId}.`
    );
  }
  if (targetTx.txType !== "REPAYMENT") {
    throw new BankingError(
      "CANNOT_REVERSE_TX_TYPE",
      422,
      `LIFO reversal only supports REPAYMENT transactions; got ${targetTx.txType}.`
    );
  }

  // Strict LIFO guard in memory: targetTx MUST be the highest seqNo non-reversed REPAYMENT,
  // and no subsequent non-reversed financial event (e.g. EARLY_SETTLEMENT_IBRA) may supersede it.
  const allRecent = recentTxsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const highestSeqNo =
    allRecent.length > 0 ? allRecent[0].seqNo : targetTx.seqNo;

  const latestNonReversedFinancial = allRecent.find(
    (t) =>
      (t.txType === "REPAYMENT" || t.txType === "EARLY_SETTLEMENT_IBRA") &&
      !t.reversed
  );
  if (
    !latestNonReversedFinancial ||
    latestNonReversedFinancial.txId !== targetTx.txId
  ) {
    throw new BankingError(
      "REVERSAL_LIFO_VIOLATION",
      409,
      `Strict chronological LIFO order violated: must reverse latest non-reversed transaction (${latestNonReversedFinancial?.txId ?? "NONE"}) before reversing ${targetTx.txId}.`
    );
  }

  // Read original JE, product mapping (to detect cash-based accrual leg dynamically), and affected installments
  const origJeRef = epochDocFromCtx(
    db,
    ctx,
    "journal_entries",
    targetTx.journalEntryId
  );
  const instRefs = targetTx.installmentDeltas.map((d) =>
    epochColFromCtx(db, ctx, "murabaha_installments").doc(d.installmentId)
  );
  const [origJeSnap, productMap, ...instSnaps] = await Promise.all([
    tx.get(origJeRef),
    loadProductGlMappingTx(tx, ctx, contract.productCode, db),
    ...instRefs.map((ref) => tx.get(ref)),
  ]);

  if (!origJeSnap.exists) {
    throw new BankingError(
      "ORIGINAL_JE_MISSING",
      500,
      `Original journal entry ${targetTx.journalEntryId} missing.`
    );
  }
  const origJe = origJeSnap.data() as JournalEntryDoc;

  for (let i = 0; i < instSnaps.length; i++) {
    if (!instSnaps[i].exists) {
      throw new BankingError(
        "INSTALLMENT_NOT_FOUND",
        500,
        `Affected installment ${targetTx.installmentDeltas[i].installmentId} missing.`
      );
    }
  }

  // Detect any CASH_BASED unearned margin debit leg dynamically so contract unaccruedMarginMinor restores identically
  const unearnedGlCode = productMap.roleBindings.UNEARNED_MARGIN;
  let cashAccrualToRestore = 0n;
  if (unearnedGlCode) {
    for (const leg of origJe.legs) {
      if (leg.glCode === unearnedGlCode && leg.side === "DEBIT") {
        cashAccrualToRestore += BigInt(leg.amountMinor);
      }
    }
  }

  const reversalTxId = makeMurabahaTxId(
    "MTX",
    `rev::${contractId}::${targetTx.txId}::${idemKey}`
  );

  // Linked Mirror Reversal via core ledger engine (swaps all legs & marks original JE REVERSED)
  const preparedMirror = await prepareReverseJournalEntryTx(
    tx,
    ctx,
    {
      originalEntryId: targetTx.journalEntryId,
      idempotencyKey: idemKey,
      reason: `LIFO reversal of ${targetTx.txId} (${contract.contractNumber}): ${reason}`,
      reversalDate: ctx.businessDate,
      commandId,
    },
    db
  );

  // Inverse sub-ledger sync (Phase 1 reads, ZERO writes until commit)
  const totalAmt = BigInt(targetTx.totalAmountMinor);
  let depositOp: Awaited<ReturnType<typeof prepareCreditDepositTx>> | null =
    null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null =
    null;

  if (targetTx.paymentType === "DEPOSIT_AUTO" && targetTx.sourceAccountId) {
    depositOp = await prepareCreditDepositTx(
      tx,
      ctx,
      {
        accountId: targetTx.sourceAccountId,
        amountMinor: totalAmt,
        expectedAssetCode: "USD",
        referenceId: reversalTxId,
        note: `LIFO reversal of Murabaha repayment ${targetTx.txId}`,
        journalEntryId: preparedMirror.reversalEntryId,
      },
      db
    );
  } else if (targetTx.paymentType === "TELLER" && targetTx.tellerSessionId) {
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: targetTx.tellerSessionId,
        deltaMinor: -totalAmt,
        referenceId: reversalTxId,
        note: `LIFO reversal of Murabaha repayment ${targetTx.txId}`,
        journalEntryId: preparedMirror.reversalEntryId,
      },
      db
    );
  }

  const pPortion = BigInt(targetTx.principalPortionMinor);
  const mPortion = BigInt(targetTx.marginPortionMinor);
  const wPortion = BigInt(targetTx.tawidhPortionMinor);
  const suspDelta = BigInt(targetTx.overpaymentSuspenseDeltaMinor);

  const nextSuspense = BigInt(contract.overpaymentSuspenseMinor) - suspDelta;
  if (nextSuspense < 0n) {
    throw new BankingError(
      "OVERPAYMENT_SUSPENSE_INSUFFICIENT",
      409,
      `Contract ${contract.contractNumber} overpayment suspense (${contract.overpaymentSuspenseMinor}) is insufficient to reverse ${suspDelta}.`
    );
  }

  const updatedContract: MurabahaContractDoc = {
    ...contract,
    status: "ACTIVE",
    paidPrincipalMinor: (
      BigInt(contract.paidPrincipalMinor) - pPortion
    ).toString(10),
    paidMarginMinor: (BigInt(contract.paidMarginMinor) - mPortion).toString(10),
    outstandingPrincipalMinor: (
      BigInt(contract.outstandingPrincipalMinor) + pPortion
    ).toString(10),
    outstandingDeferredMarginMinor: (
      BigInt(contract.outstandingDeferredMarginMinor) + mPortion
    ).toString(10),
    accruedMarginMinor: (
      BigInt(contract.accruedMarginMinor) - cashAccrualToRestore
    ).toString(10),
    unaccruedMarginMinor: (
      BigInt(contract.unaccruedMarginMinor) + cashAccrualToRestore
    ).toString(10),
    outstandingTawidhMinor: (
      BigInt(contract.outstandingTawidhMinor) + wPortion
    ).toString(10),
    overpaymentSuspenseMinor: nextSuspense.toString(10),
    closedBusinessDate: null,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  };

  const reversalTxDoc: MurabahaTransactionDoc = {
    txId: reversalTxId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: highestSeqNo + 1,
    txType: "REVERSAL",
    businessDate: ctx.businessDate,
    paymentType: targetTx.paymentType,
    sourceAccountId: targetTx.sourceAccountId,
    tellerSessionId: targetTx.tellerSessionId,
    totalAmountMinor: targetTx.totalAmountMinor,
    principalPortionMinor: targetTx.principalPortionMinor,
    marginPortionMinor: targetTx.marginPortionMinor,
    tawidhPortionMinor: targetTx.tawidhPortionMinor,
    overpaymentSuspenseDeltaMinor: (-suspDelta).toString(10),
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedMirror.reversalEntryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: targetTx.txId,
    note: reason,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const reversalTxRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(
    reversalTxId
  );

  // === PHASE 3: ATOMIC COMMIT CLOSURE (WRITES ONLY) ===
  return {
    contract: updatedContract,
    reversalTx: reversalTxDoc,
    reversalTxId,
    mirrorJournalEntryId: preparedMirror.reversalEntryId,
    contractStatus: "ACTIVE",
    commit(writeTx: Transaction) {
      preparedMirror.commit(writeTx);
      if (depositOp) depositOp.commit(writeTx);
      if (tellerOp) tellerOp.commit(writeTx);

      for (let i = 0; i < targetTx.installmentDeltas.length; i++) {
        const delta = targetTx.installmentDeltas[i];
        const inst = instSnaps[i].data() as MurabahaInstallmentDoc;
        const restoredPaidP =
          BigInt(inst.paidPrincipalMinor) - BigInt(delta.principalDeltaMinor);
        const restoredPaidM =
          BigInt(inst.paidMarginMinor) - BigInt(delta.marginDeltaMinor);
        writeTx.update(instRefs[i], {
          paidPrincipalMinor: restoredPaidP.toString(10),
          paidMarginMinor: restoredPaidM.toString(10),
          status: delta.previousStatus,
          paidBusinessDate:
            delta.previousStatus === "PAID" ? inst.paidBusinessDate : null,
          version: inst.version + 1,
        });
      }

      writeTx.update(targetTxRef, {
        reversed: true,
        reversedByTxId: reversalTxId,
      });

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

      writeTx.set(reversalTxRef, reversalTxDoc);
    },
  };
}

/**
 * Read-only lookup of a Murabaha transaction's totalAmountMinor so Server Actions
 * can evaluate the Maker-Checker threshold ($5,000.00 on MURABAHA_CONTRACT:REVERSE_TX).
 */
export async function lookupMurabahaTransactionAmountMinor(
  ctx: ExecutionContext,
  targetTxId: string,
  dbOverride?: Firestore
): Promise<bigint | null> {
  if (!targetTxId.trim()) return null;
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "murabaha_transactions")
    .doc(targetTxId.trim())
    .get();
  if (!snap.exists) return null;
  const doc = snap.data() as MurabahaTransactionDoc;
  return BigInt(doc.totalAmountMinor);
}
