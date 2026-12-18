import "server-only";
import { createHash } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import {
  loadProductGlMappingTx,
  resolveProductGl,
} from "@/modules/accounting/product-gl.service";
import { prepareDebitDepositTx } from "@/modules/deposits/deposit-service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc, JournalLegInput } from "@/modules/ledger/types";
import { assertActivePartyTx } from "@/modules/parties/party-service";
import { prepareConsumeOwnedInventoryTx } from "@/modules/procurement/inventory-service";
import type { PaymentChannelCode } from "@/modules/products/types";
import { SALAM_PRODUCT_CODE } from "./salam-core";
import type {
  SalamContractDoc,
  SalamContractStatus,
  SalamPaymentType,
  SalamSpotSaleDoc,
  SellSalamInventorySpotInput,
} from "./salam-types";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE_LIFECYCLE_STATUSES: readonly SalamContractStatus[] = [
  "ACTIVE",
  "PARTIALLY_DELIVERED",
  "EXTENDED",
];
const TERMINAL_STATUSES: readonly SalamContractStatus[] = [
  "FULFILLED",
  "CANCELLED_REFUNDED",
  "WRITTEN_OFF",
];

export type SalamSpotSaleOutcome = "GAIN" | "BREAKEVEN" | "LOSS";

export interface SalamSpotSaleRecord extends SalamSpotSaleDoc {
  warehouseId: string;
  batchId: string;
  outcome: SalamSpotSaleOutcome;
  realizedGainMinor: string;
  realizedLossMinor: string;
  fundSourceGlCode: string;
  salamInventoryGlCode: string;
  pnlGlCode: string | null;
}

export interface ExtendSalamMaturityInput {
  contractId: string;
  newMaturityDate: string;
  reason: string;
  /** Shariah invariant guard: any non-zero fee or markup is strictly rejected. */
  extensionFeeMinor?: bigint | string;
  additionalMarkupMinor?: bigint | string;
  idempotencyKey?: string;
}

export interface DeclareSalamDefaultInput {
  contractId: string;
  reason: string;
  idempotencyKey?: string;
}

export interface CancelSalamRefundInput {
  contractId: string;
  refundPaymentType: SalamPaymentType;
  sellerDepositAccountId?: string;
  reason: string;
  /** Shariah invariant guard: any penalty or profit surcharge on cancellation is strictly rejected. */
  penaltySurchargeMinor?: bigint | string;
  /** Parallel Salam decoupling guard: offsetting against an original Salam contract is strictly rejected. */
  offsetAgainstOriginalContractId?: string;
  idempotencyKey?: string;
}

export interface PreparedSalamSpotSaleResult {
  sale: SalamSpotSaleRecord;
  saleId: string;
  lotId: string;
  journalEntryId: string;
  soldQtyMinor: bigint;
  carryingCostMinor: bigint;
  saleProceedsMinor: bigint;
  outcome: SalamSpotSaleOutcome;
  realizedGainMinor: bigint;
  realizedLossMinor: bigint;
  gainOrLossMinor: bigint;
  legsCount: number;
  fundSourceGlCode: string;
  salamInventoryGlCode: string;
  pnlGlCode: string | null;
  remainingLotQtyMinor: bigint;
  remainingLotCostMinor: bigint;
  commit: (tx: Transaction) => void;
}

export interface PreparedSalamExtensionResult {
  contract: SalamContractDoc;
  contractId: string;
  previousMaturityDate: string;
  newMaturityDate: string;
  extensionCount: number;
  commit: (tx: Transaction) => void;
}

export interface PreparedSalamDefaultResult {
  contract: SalamContractDoc;
  contractId: string;
  defaultMarkedDate: string;
  defaultReason: string;
  remainingQtyMinor: bigint;
  remainingAdvanceMinor: bigint;
  commit: (tx: Transaction) => void;
}

export interface PreparedSalamCancelRefundResult {
  contract: SalamContractDoc;
  contractId: string;
  journalEntryId: string;
  refundedAdvanceMinor: bigint;
  cancelledQtyMinor: bigint;
  fundSourceGlCode: string;
  salamAdvanceGlCode: string;
  specControlGlCode: string;
  specMemoGlCode: string;
  commit: (tx: Transaction) => void;
}

export interface SalamPartBGlBalancesSnapshot {
  tradingGainGlCode: string;
  tradingGainMinor: string;
  operatingLossGlCode: string;
  operatingLossMinor: string;
  correspondentBankGlCode: string;
  correspondentBankMinor: string;
  cashVaultGlCode: string;
  cashVaultMinor: string;
}

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function deterministicId(prefix: string, seed: string): string {
  const hash = createHash("sha256")
    .update(seed)
    .digest("hex")
    .slice(0, 10)
    .toUpperCase();
  return `${prefix}-${hash}`;
}

function parseBigIntStrict(
  value: bigint | string | undefined | null,
  errorCode: string,
  label: string
): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  throw new BankingError(
    errorCode,
    422,
    `${label} must be a valid integer minor-unit string or BigInt.`
  );
}

function parseOptionalBigIntStrict(
  value: bigint | string | undefined | null,
  errorCode: string,
  label: string
): bigint {
  if (value === undefined || value === null || value === "") {
    return 0n;
  }
  return parseBigIntStrict(value, errorCode, label);
}

function toPaymentChannel(paymentType: SalamPaymentType): PaymentChannelCode {
  switch (paymentType) {
    case "CASH":
      return "CASH_VAULT";
    case "WIRE":
      return "WIRE";
    case "DEPOSIT_AUTO":
      return "DEPOSIT_AUTO";
    default:
      throw new BankingError(
        "SALAM_INVALID_PAYMENT_TYPE",
        422,
        `Unsupported Salam payment type: ${String(paymentType)}.`
      );
  }
}

/**
 * Pure BigInt P&L calculator for Salam warehouse stock spot resale (Spec 09 Part B).
 *
 * - R > c => GAIN (`realizedGainMinor = R - c`, `realizedLossMinor = 0n`) -> CR SALAM_TRADING_GAIN
 * - R === c => BREAKEVEN (`realizedGainMinor = 0n`, `realizedLossMinor = 0n`) -> strictly 2 legs, zero 0n leg
 * - R < c => LOSS (`realizedGainMinor = 0n`, `realizedLossMinor = c - R`) -> DR OPERATING_LOSS_EXPENSE
 */
export function computeSalamSpotSalePnl(
  saleProceedsMinor: bigint,
  costBasisMinor: bigint
): {
  outcome: SalamSpotSaleOutcome;
  realizedGainMinor: bigint;
  realizedLossMinor: bigint;
  gainOrLossMinor: bigint;
} {
  if (saleProceedsMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_SALE_PROCEEDS",
      422,
      "Salam spot sale proceeds must be strictly positive (> 0n)."
    );
  }
  if (costBasisMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_COST_BASIS",
      422,
      "Salam inventory carrying cost basis must be strictly positive (> 0n)."
    );
  }

  const gainOrLossMinor = saleProceedsMinor - costBasisMinor;
  if (gainOrLossMinor > 0n) {
    return {
      outcome: "GAIN",
      realizedGainMinor: gainOrLossMinor,
      realizedLossMinor: 0n,
      gainOrLossMinor,
    };
  }
  if (gainOrLossMinor < 0n) {
    return {
      outcome: "LOSS",
      realizedGainMinor: 0n,
      realizedLossMinor: -gainOrLossMinor,
      gainOrLossMinor,
    };
  }
  return {
    outcome: "BREAKEVEN",
    realizedGainMinor: 0n,
    realizedLossMinor: 0n,
    gainOrLossMinor: 0n,
  };
}

/**
 * Pure Parallel Salam decoupling validator (AAOIFI FAS 7).
 * Ensures a Parallel Salam contract where the bank acts as seller cannot have its
 * obligation offset or cancelled because of an original Salam supplier default.
 */
export function assertParallelSalamIndependence(params: {
  contract: SalamContractDoc;
  offsetAgainstOriginalContractId?: string | null;
  originalContractStatus?: SalamContractStatus | null;
  reason?: string;
}): void {
  const {
    contract,
    offsetAgainstOriginalContractId,
    originalContractStatus,
    reason,
  } = params;

  if (offsetAgainstOriginalContractId?.trim()) {
    throw new BankingError(
      "PARALLEL_SALAM_DECOUPLING_VIOLATION",
      422,
      `AAOIFI FAS 7 prohibits offsetting or cancelling Salam contract ${contract.contractId} against original Salam contract ${offsetAgainstOriginalContractId.trim()}.`
    );
  }

  if (contract.salamRole === "BANK_AS_SELLER_PARALLEL") {
    const mentionsOffset = Boolean(
      reason &&
        /\b(offset|original\s+salam|upstream\s+default|supplier\s+default|linked\s+default)\b/i.test(
          reason
        )
    );
    if (
      mentionsOffset ||
      originalContractStatus === "DEFAULTED" ||
      originalContractStatus === "CANCELLED_REFUNDED"
    ) {
      throw new BankingError(
        "PARALLEL_SALAM_DECOUPLING_VIOLATION",
        422,
        `AAOIFI FAS 7 strictly decouples Parallel Salam ${contract.contractId} from original Salam ${contract.parallelSourceContractId ?? "source"}; bank delivery liability cannot be offset or cancelled due to original supplier default.`
      );
    }
  }
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_INVENTORY:SPOT_SALE (Spec 09 Part B).
 *
 * - Consumes ONLY verified SALAM_DELIVERY inventory lots via prepareConsumeOwnedInventoryTx.
 * - Handles all 3 P&L branches with ZERO 0n journal legs:
 *     R > c: DR FUND_SOURCE (R) / CR SALAM_INVENTORY (c) / CR SALAM_TRADING_GAIN (R - c)
 *     R === c: DR FUND_SOURCE (R) / CR SALAM_INVENTORY (c)  [strictly 2 legs]
 *     R < c: DR FUND_SOURCE (R) / DR OPERATING_LOSS_EXPENSE (c - R) / CR SALAM_INVENTORY (c)
 * - Dynamically resolves every GL code through SLM-AGRI-01 (ZERO hardcoded GL codes).
 * - Atomically debits buyer's USD deposit account via prepareDebitDepositTx when DEPOSIT_AUTO.
 */
export async function spotSellSalamInventoryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: SellSalamInventorySpotInput,
  dbOverride?: Firestore
): Promise<PreparedSalamSpotSaleResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const lotId = (input.lotId ?? "").trim();
  if (!lotId) {
    throw new BankingError(
      "SALAM_MISSING_LOT_ID",
      422,
      "lotId is required to spot-sell Salam warehouse stock."
    );
  }

  const buyerPartyId = (input.buyerPartyId ?? "").trim();
  if (!buyerPartyId) {
    throw new BankingError(
      "SALAM_MISSING_BUYER",
      422,
      "buyerPartyId is required for Salam spot resale."
    );
  }

  const soldQtyMinor = parseBigIntStrict(
    input.soldQtyMinor,
    "SALAM_INVALID_SALE_QTY",
    "soldQtyMinor"
  );
  if (soldQtyMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_SALE_QTY",
      422,
      "Spot sale quantity (SPEC_UNIT) must be strictly positive (> 0n)."
    );
  }

  const saleProceedsMinor = parseBigIntStrict(
    input.saleProceedsMinor,
    "SALAM_INVALID_SALE_PROCEEDS",
    "saleProceedsMinor"
  );
  if (saleProceedsMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_SALE_PROCEEDS",
      422,
      "Spot sale proceeds (USD) must be strictly positive (> 0n)."
    );
  }

  const paymentChannel = toPaymentChannel(input.paymentType);
  const buyerDepositAccountId = input.buyerDepositAccountId?.trim() || null;
  if (input.paymentType === "DEPOSIT_AUTO" && !buyerDepositAccountId) {
    throw new BankingError(
      "SALAM_MISSING_DEPOSIT_ACCOUNT",
      422,
      "buyerDepositAccountId is required when paymentType is DEPOSIT_AUTO."
    );
  }

  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:salam-spot-sale`;
  const saleId = deterministicId("SLMSALE", idemKey);
  const saleRef = epochDocFromCtx(db, ctx, "salam_spot_sales", saleId);

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO WRITES) ===
  const [existingSaleSnap, buyerParty, consumeOp] = await Promise.all([
    tx.get(saleRef),
    assertActivePartyTx(tx, ctx, buyerPartyId, ["CUSTOMER", "SUPPLIER"], db),
    prepareConsumeOwnedInventoryTx(
      tx,
      ctx,
      { lotId, qtyMinor: soldQtyMinor },
      db
    ),
  ]);

  if (existingSaleSnap.exists) {
    throw new BankingError(
      "SALAM_SPOT_SALE_DUPLICATE",
      409,
      `Salam spot sale ${saleId} already exists.`
    );
  }

  if (
    buyerParty.partyType === "SUPPLIER" &&
    buyerParty.supplierProfile?.verificationStatus !== "VERIFIED"
  ) {
    throw new BankingError(
      "BUYER_SUPPLIER_NOT_VERIFIED",
      422,
      `Supplier buyer ${buyerPartyId} must be VERIFIED before Salam spot resale.`
    );
  }

  // Enforce strict SALAM_DELIVERY lot ownership boundary so procurement stock cannot be spot-sold here.
  if (
    consumeOp.lot.sourceType !== "SALAM_DELIVERY" ||
    consumeOp.sourceGlRole !== "SALAM_INVENTORY"
  ) {
    throw new BankingError(
      "SALAM_LOT_SOURCE_MISMATCH",
      422,
      `Inventory lot ${lotId} has sourceType=${consumeOp.lot.sourceType} (role=${consumeOp.sourceGlRole}); SALAM_INVENTORY:SPOT_SALE only permits SALAM_DELIVERY lots.`
    );
  }

  const carryingCostMinor = consumeOp.costMinor;
  const pnl = computeSalamSpotSalePnl(saleProceedsMinor, carryingCostMinor);

  // Dynamically resolve GL bindings from SLM-AGRI-01 (ZERO hardcoded GL codes).
  const [fundSourceRes, salamInventoryRes, pnlRes] = await Promise.all([
    resolveProductGl(
      tx,
      ctx,
      SALAM_PRODUCT_CODE,
      "FUND_SOURCE",
      {
        paymentType: paymentChannel,
        assetCode: "USD",
        allowDeprecatedProduct: true,
      },
      db
    ),
    resolveProductGl(
      tx,
      ctx,
      SALAM_PRODUCT_CODE,
      "SALAM_INVENTORY",
      { assetCode: "USD", allowDeprecatedProduct: true },
      db
    ),
    pnl.outcome === "GAIN"
      ? resolveProductGl(
          tx,
          ctx,
          SALAM_PRODUCT_CODE,
          "SALAM_TRADING_GAIN",
          { assetCode: "USD", allowDeprecatedProduct: true },
          db
        )
      : pnl.outcome === "LOSS"
        ? resolveProductGl(
            tx,
            ctx,
            SALAM_PRODUCT_CODE,
            "OPERATING_LOSS_EXPENSE",
            { assetCode: "USD", allowDeprecatedProduct: true },
            db
          )
        : Promise.resolve(null),
  ]);

  const legs: JournalLegInput[] = [
    {
      glCode: fundSourceRes.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: saleProceedsMinor,
      memo: `Salam spot sale proceeds (${saleId}) via ${input.paymentType}`,
    },
    {
      glCode: salamInventoryRes.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: carryingCostMinor,
      memo: `Derecognize Salam stock carrying cost (${consumeOp.lot.sku} / ${consumeOp.lot.batchId})`,
    },
  ];

  if (pnl.outcome === "GAIN" && pnlRes) {
    legs.push({
      glCode: pnlRes.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: pnl.realizedGainMinor,
      memo: `Realized Salam commodity trading gain (${saleId})`,
    });
  } else if (pnl.outcome === "LOSS" && pnlRes) {
    legs.push({
      glCode: pnlRes.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: pnl.realizedLossMinor,
      memo: `Realized Salam commodity trading loss (${saleId})`,
    });
  }

  const preparedJournal = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: ctx.officeId,
      effectiveDate: ctx.businessDate,
      sourceModule: "salam",
      sourceEntityId: saleId,
      idempotencyKey: `je:salam:spot-sale:${idemKey}`,
      description: `Salam spot sale (${saleId}) of ${consumeOp.lot.sku} to ${buyerPartyId} [${pnl.outcome}]`,
      legs,
    },
    db
  );

  // Optional atomic buyer USD deposit debit for DEPOSIT_AUTO settlement.
  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null =
    null;
  if (input.paymentType === "DEPOSIT_AUTO" && buyerDepositAccountId) {
    depositOp = await prepareDebitDepositTx(
      tx,
      ctx,
      {
        accountId: buyerDepositAccountId,
        amountMinor: saleProceedsMinor,
        expectedAssetCode: "USD",
        referenceId: saleId,
        note: `Salam spot sale settlement debit (${saleId})`,
        journalEntryId: preparedJournal.entryId,
      },
      db
    );
    if (depositOp.account.partyId !== buyerPartyId) {
      throw new BankingError(
        "SALAM_DEPOSIT_OWNER_MISMATCH",
        422,
        `Deposit account ${buyerDepositAccountId} belongs to ${depositOp.account.partyId}, not Salam spot buyer ${buyerPartyId}.`
      );
    }
  }

  const saleDoc: SalamSpotSaleRecord = {
    saleId,
    officeId: ctx.officeId,
    lotId,
    warehouseId: consumeOp.lot.warehouseId,
    batchId: consumeOp.lot.batchId,
    sku: consumeOp.lot.sku,
    itemName: consumeOp.lot.itemName,
    buyerPartyId,
    soldQtyMinor: soldQtyMinor.toString(10),
    carryingCostMinor: carryingCostMinor.toString(10),
    saleProceedsMinor: saleProceedsMinor.toString(10),
    gainOrLossMinor: pnl.gainOrLossMinor.toString(10),
    outcome: pnl.outcome,
    realizedGainMinor: pnl.realizedGainMinor.toString(10),
    realizedLossMinor: pnl.realizedLossMinor.toString(10),
    fundSourceGlCode: fundSourceRes.glCode,
    salamInventoryGlCode: salamInventoryRes.glCode,
    pnlGlCode: pnlRes?.glCode ?? null,
    paymentType: input.paymentType,
    buyerDepositAccountId,
    businessDate: ctx.businessDate,
    journalEntryId: preparedJournal.entryId,
    note: input.note?.trim() || null,
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
  };

  return {
    sale: saleDoc,
    saleId,
    lotId,
    journalEntryId: preparedJournal.entryId,
    soldQtyMinor,
    carryingCostMinor,
    saleProceedsMinor,
    outcome: pnl.outcome,
    realizedGainMinor: pnl.realizedGainMinor,
    realizedLossMinor: pnl.realizedLossMinor,
    gainOrLossMinor: pnl.gainOrLossMinor,
    legsCount: legs.length,
    fundSourceGlCode: fundSourceRes.glCode,
    salamInventoryGlCode: salamInventoryRes.glCode,
    pnlGlCode: pnlRes?.glCode ?? null,
    remainingLotQtyMinor: BigInt(consumeOp.lot.ownedQtyMinor),
    remainingLotCostMinor: BigInt(consumeOp.lot.totalCostMinor),
    commit(writeTx: Transaction) {
      if (depositOp) {
        depositOp.commit(writeTx);
      }
      consumeOp.commit(writeTx);
      preparedJournal.commit(writeTx);
      writeTx.set(saleRef, saleDoc);
    },
  };
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_CONTRACT:EXTEND_MATURITY (Spec 09 Part B).
 *
 * - Shariah Zero-Riba Extension: strictly forbids any extension fee or markup increase.
 * - ZERO GL entries posted.
 * - Allowed only from ACTIVE, PARTIALLY_DELIVERED, or EXTENDED with remainingQty > 0n.
 * - Requires newMaturityDate strictly after current maturityDate.
 */
export async function extendSalamMaturityTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ExtendSalamMaturityInput,
  dbOverride?: Firestore
): Promise<PreparedSalamExtensionResult> {
  const db = resolveDb(dbOverride);

  const contractId = (input.contractId ?? "").trim();
  if (!contractId) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      "contractId is required to extend Salam maturity."
    );
  }

  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new BankingError(
      "SALAM_REASON_REQUIRED",
      422,
      "A non-empty reason is required to extend Salam delivery maturity."
    );
  }

  const feeMinor = parseOptionalBigIntStrict(
    input.extensionFeeMinor,
    "SALAM_EXTENSION_FEE_FORBIDDEN",
    "extensionFeeMinor"
  );
  const markupMinor = parseOptionalBigIntStrict(
    input.additionalMarkupMinor,
    "SALAM_EXTENSION_FEE_FORBIDDEN",
    "additionalMarkupMinor"
  );
  if (feeMinor !== 0n || markupMinor !== 0n) {
    throw new BankingError(
      "SALAM_EXTENSION_FEE_FORBIDDEN",
      422,
      "Shariah prohibits charging any fee or price markup to extend a Salam delivery maturity date."
    );
  }

  const newMaturityDate = (input.newMaturityDate ?? "").trim();
  if (!ISO_DATE_RE.test(newMaturityDate)) {
    throw new BankingError(
      "SALAM_INVALID_EXTENSION_DATE",
      422,
      `newMaturityDate (${newMaturityDate || "empty"}) must be a valid YYYY-MM-DD date.`
    );
  }

  const contractRef = epochDocFromCtx(db, ctx, "salam_contracts", contractId);
  const contractSnap = await tx.get(contractRef);
  if (!contractSnap.exists) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Salam contract ${contractId} not found.`
    );
  }

  const contract = contractSnap.data() as SalamContractDoc;
  if (contract.contractType !== "SALAM") {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Document ${contractId} is not a SALAM contract.`
    );
  }
  if (contract.officeId !== ctx.officeId) {
    throw new BankingError(
      "OFFICE_MISMATCH",
      422,
      `Salam contract ${contractId} belongs to office ${contract.officeId}, active office is ${ctx.officeId}.`
    );
  }

  if (!ACTIVE_LIFECYCLE_STATUSES.includes(contract.status)) {
    throw new BankingError(
      "INVALID_STATE_TRANSITION",
      409,
      `Cannot extend maturity for Salam contract ${contractId} in status ${contract.status}.`
    );
  }

  const remainingQty =
    BigInt(contract.contractedQtyMinor) -
    BigInt(contract.deliveredQtyMinor) -
    BigInt(contract.cancelledQtyMinor);
  if (remainingQty <= 0n) {
    throw new BankingError(
      "SALAM_ALREADY_FULFILLED",
      422,
      `Salam contract ${contractId} has zero remaining deliverable quantity.`
    );
  }

  if (newMaturityDate <= contract.maturityDate) {
    throw new BankingError(
      "SALAM_INVALID_EXTENSION_DATE",
      422,
      `newMaturityDate (${newMaturityDate}) must be strictly after current maturityDate (${contract.maturityDate}).`
    );
  }

  const previousMaturityDate = contract.maturityDate;
  const nextExtensionCount = contract.extensionCount + 1;
  const updatedContract: SalamContractDoc = {
    ...contract,
    maturityDate: newMaturityDate,
    extensionCount: nextExtensionCount,
    status: "EXTENDED",
    note: reason,
    updatedAtUtc: ctx.nowIso,
    version: contract.version + 1,
  };

  return {
    contract: updatedContract,
    contractId,
    previousMaturityDate,
    newMaturityDate,
    extensionCount: nextExtensionCount,
    commit(writeTx: Transaction) {
      writeTx.set(contractRef, updatedContract);
    },
  };
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_CONTRACT:DECLARE_DEFAULT (Spec 09 Part B).
 *
 * - Allowed ONLY from ACTIVE, PARTIALLY_DELIVERED, or EXTENDED when businessDate > maturityDate and remainingQty > 0n.
 * - ZERO GL entries posted.
 * - Parallel Salam Independence: NEVER mutates any linked or independent Parallel Salam contract.
 */
export async function declareSalamDefaultTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: DeclareSalamDefaultInput,
  dbOverride?: Firestore
): Promise<PreparedSalamDefaultResult> {
  const db = resolveDb(dbOverride);

  const contractId = (input.contractId ?? "").trim();
  if (!contractId) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      "contractId is required to declare Salam delivery default."
    );
  }

  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new BankingError(
      "SALAM_REASON_REQUIRED",
      422,
      "A non-empty reason is required to declare Salam delivery default."
    );
  }

  const contractRef = epochDocFromCtx(db, ctx, "salam_contracts", contractId);
  const contractSnap = await tx.get(contractRef);
  if (!contractSnap.exists) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Salam contract ${contractId} not found.`
    );
  }

  const contract = contractSnap.data() as SalamContractDoc;
  if (contract.contractType !== "SALAM") {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Document ${contractId} is not a SALAM contract.`
    );
  }
  if (contract.officeId !== ctx.officeId) {
    throw new BankingError(
      "OFFICE_MISMATCH",
      422,
      `Salam contract ${contractId} belongs to office ${contract.officeId}, active office is ${ctx.officeId}.`
    );
  }

  if (!ACTIVE_LIFECYCLE_STATUSES.includes(contract.status)) {
    throw new BankingError(
      "INVALID_STATE_TRANSITION",
      409,
      `Cannot declare default for Salam contract ${contractId} in status ${contract.status}.`
    );
  }

  const remainingQty =
    BigInt(contract.contractedQtyMinor) -
    BigInt(contract.deliveredQtyMinor) -
    BigInt(contract.cancelledQtyMinor);
  if (remainingQty <= 0n) {
    throw new BankingError(
      "SALAM_ALREADY_FULFILLED",
      422,
      `Salam contract ${contractId} has zero remaining deliverable quantity.`
    );
  }

  if (ctx.businessDate <= contract.maturityDate) {
    throw new BankingError(
      "SALAM_NOT_YET_MATURED",
      422,
      `Cannot declare delivery default on ${ctx.businessDate}; contract ${contractId} matures on ${contract.maturityDate} (businessDate must exceed maturityDate).`
    );
  }

  const remainingAdvance =
    BigInt(contract.totalAdvanceMinor) -
    BigInt(contract.settledAdvanceMinor) -
    BigInt(contract.refundedAdvanceMinor);

  const updatedContract: SalamContractDoc = {
    ...contract,
    status: "DEFAULTED",
    defaultMarkedDate: ctx.businessDate,
    defaultReason: reason,
    updatedAtUtc: ctx.nowIso,
    version: contract.version + 1,
  };

  return {
    contract: updatedContract,
    contractId,
    defaultMarkedDate: ctx.businessDate,
    defaultReason: reason,
    remainingQtyMinor: remainingQty,
    remainingAdvanceMinor: remainingAdvance,
    commit(writeTx: Transaction) {
      writeTx.set(contractRef, updatedContract);
    },
  };
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_CONTRACT:CANCEL_REFUND (Spec 09 Part B).
 *
 * - Enforces state transition matrix: strictly requires status === "DEFAULTED"; rejects
 *   terminal contracts (FULFILLED / CANCELLED_REFUNDED / WRITTEN_OFF) with INVALID_STATE_TRANSITION.
 * - Enforces Parallel Salam independence guard (PARALLEL_SALAM_DECOUPLING_VIOLATION).
 * - Refunds EXACT remainingAdvanceMinor (Ras al-Mal only — ZERO penalty or profit surcharge).
 * - Unwinds EXACT remainingQtyMinor off-balance SPEC_UNIT obligation atomically with ZERO bridge usage:
 *     DR FUND_SOURCE (USD) / CR SALAM_ADVANCE (USD)
 *     DR SALAM_SPEC_MEMO (SPEC_UNIT) / CR SALAM_SPEC_CONTROL (SPEC_UNIT)
 * - Atomically debits seller's USD deposit account via prepareDebitDepositTx when DEPOSIT_AUTO.
 */
export async function cancelSalamAndRefundTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CancelSalamRefundInput,
  dbOverride?: Firestore
): Promise<PreparedSalamCancelRefundResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const contractId = (input.contractId ?? "").trim();
  if (!contractId) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      "contractId is required to cancel and refund a Salam contract."
    );
  }

  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new BankingError(
      "SALAM_REASON_REQUIRED",
      422,
      "A non-empty reason is required to execute Salam cancellation refund."
    );
  }

  const penaltyMinor = parseOptionalBigIntStrict(
    input.penaltySurchargeMinor,
    "SALAM_CANCELLATION_PENALTY_FORBIDDEN",
    "penaltySurchargeMinor"
  );
  if (penaltyMinor !== 0n) {
    throw new BankingError(
      "SALAM_CANCELLATION_PENALTY_FORBIDDEN",
      422,
      "AAOIFI FAS 7 prohibits charging any penalty or profit surcharge upon Salam cancellation; only exact remaining advance capital may be refunded."
    );
  }

  const paymentChannel = toPaymentChannel(input.refundPaymentType);
  const sellerDepositAccountId = input.sellerDepositAccountId?.trim() || null;
  if (input.refundPaymentType === "DEPOSIT_AUTO" && !sellerDepositAccountId) {
    throw new BankingError(
      "SALAM_MISSING_DEPOSIT_ACCOUNT",
      422,
      "sellerDepositAccountId is required when refundPaymentType is DEPOSIT_AUTO."
    );
  }

  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:salam-cancel-refund`;

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO WRITES) ===
  const contractRef = epochDocFromCtx(db, ctx, "salam_contracts", contractId);
  const contractSnap = await tx.get(contractRef);
  if (!contractSnap.exists) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Salam contract ${contractId} not found.`
    );
  }

  const contract = contractSnap.data() as SalamContractDoc;
  if (contract.contractType !== "SALAM") {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      `Document ${contractId} is not a SALAM contract.`
    );
  }
  if (contract.officeId !== ctx.officeId) {
    throw new BankingError(
      "OFFICE_MISMATCH",
      422,
      `Salam contract ${contractId} belongs to office ${contract.officeId}, active office is ${ctx.officeId}.`
    );
  }

  // Read original Salam contract when evaluating a Parallel Salam decoupling guard.
  let originalContractStatus: SalamContractStatus | null = null;
  if (
    contract.salamRole === "BANK_AS_SELLER_PARALLEL" &&
    contract.parallelSourceContractId
  ) {
    const origRef = epochDocFromCtx(
      db,
      ctx,
      "salam_contracts",
      contract.parallelSourceContractId
    );
    const origSnap = await tx.get(origRef);
    if (origSnap.exists) {
      originalContractStatus = (origSnap.data() as SalamContractDoc).status;
    }
  }

  assertParallelSalamIndependence({
    contract,
    offsetAgainstOriginalContractId: input.offsetAgainstOriginalContractId,
    originalContractStatus,
    reason,
  });

  if (TERMINAL_STATUSES.includes(contract.status)) {
    throw new BankingError(
      "INVALID_STATE_TRANSITION",
      409,
      `Cannot cancel/refund terminal Salam contract ${contractId} in status ${contract.status}.`
    );
  }
  if (contract.status !== "DEFAULTED") {
    throw new BankingError(
      "INVALID_STATE_TRANSITION",
      422,
      `Salam contract ${contractId} must be in DEFAULTED status before cancellation refund (current status: ${contract.status}).`
    );
  }

  const totalAdvance = BigInt(contract.totalAdvanceMinor);
  const settledAdvance = BigInt(contract.settledAdvanceMinor);
  const refundedAdvance = BigInt(contract.refundedAdvanceMinor);
  const contractedQty = BigInt(contract.contractedQtyMinor);
  const deliveredQty = BigInt(contract.deliveredQtyMinor);
  const cancelledQty = BigInt(contract.cancelledQtyMinor);

  const remainingAdvance = totalAdvance - settledAdvance - refundedAdvance;
  const remainingQty = contractedQty - deliveredQty - cancelledQty;

  if (remainingAdvance <= 0n || remainingQty <= 0n) {
    throw new BankingError(
      "INVALID_STATE_TRANSITION",
      409,
      `Salam contract ${contractId} has no remaining advance (${remainingAdvance}) or quantity (${remainingQty}) eligible for cancellation refund.`
    );
  }

  // Dynamically resolve all 4 GL accounts via SLM-AGRI-01 (ZERO hardcoded GL codes).
  const [fundSourceRes, salamAdvanceRes, specControlRes, specMemoRes] =
    await Promise.all([
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "FUND_SOURCE",
        {
          paymentType: paymentChannel,
          assetCode: "USD",
          allowDeprecatedProduct: true,
        },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_ADVANCE",
        { assetCode: "USD", allowDeprecatedProduct: true },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_SPEC_CONTROL",
        { assetCode: "SPEC_UNIT", allowDeprecatedProduct: true },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_SPEC_MEMO",
        { assetCode: "SPEC_UNIT", allowDeprecatedProduct: true },
        db
      ),
    ]);

  // Balanced 4-leg multi-asset refund + off-balance SPEC_UNIT unwind (ZERO bridge usage).
  const preparedJournal = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: ctx.officeId,
      effectiveDate: ctx.businessDate,
      sourceModule: "salam",
      sourceEntityId: contractId,
      idempotencyKey: `je:salam:cancel-refund:${idemKey}`,
      description: `Salam cancellation & capital refund (${contractId}) via ${input.refundPaymentType}: ${reason}`,
      legs: [
        {
          glCode: fundSourceRes.glCode,
          assetCode: "USD",
          side: "DEBIT",
          amountMinor: remainingAdvance,
          memo: `Exact Ras al-Mal refund received (${contractId}) via ${input.refundPaymentType}`,
        },
        {
          glCode: salamAdvanceRes.glCode,
          assetCode: "USD",
          side: "CREDIT",
          amountMinor: remainingAdvance,
          memo: `Extinguish remaining Salam advance capital (${contractId})`,
        },
        {
          glCode: specMemoRes.glCode,
          assetCode: "SPEC_UNIT",
          side: "DEBIT",
          amountMinor: remainingQty,
          memo: `Unwind off-balance Salam SPEC_UNIT memo on cancellation (${contract.sku})`,
        },
        {
          glCode: specControlRes.glCode,
          assetCode: "SPEC_UNIT",
          side: "CREDIT",
          amountMinor: remainingQty,
          memo: `Extinguish remaining Salam SPEC_UNIT control on cancellation (${contract.sku})`,
        },
      ],
    },
    db
  );

  // Optional atomic seller deposit debit when collecting refund via DEPOSIT_AUTO.
  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null =
    null;
  if (input.refundPaymentType === "DEPOSIT_AUTO" && sellerDepositAccountId) {
    depositOp = await prepareDebitDepositTx(
      tx,
      ctx,
      {
        accountId: sellerDepositAccountId,
        amountMinor: remainingAdvance,
        expectedAssetCode: "USD",
        referenceId: contractId,
        note: `Salam cancellation capital refund debit (${contractId})`,
        journalEntryId: preparedJournal.entryId,
      },
      db
    );
    if (depositOp.account.partyId !== contract.sellerPartyId) {
      throw new BankingError(
        "SALAM_DEPOSIT_OWNER_MISMATCH",
        422,
        `Deposit account ${sellerDepositAccountId} belongs to ${depositOp.account.partyId}, not Salam seller ${contract.sellerPartyId}.`
      );
    }
  }

  const nextRefundedAdvance = refundedAdvance + remainingAdvance;
  const nextCancelledQty = cancelledQty + remainingQty;

  const updatedContract: SalamContractDoc = {
    ...contract,
    refundedAdvanceMinor: nextRefundedAdvance.toString(10),
    cancelledQtyMinor: nextCancelledQty.toString(10),
    outstandingAdvanceMinor: "0",
    status: "CANCELLED_REFUNDED",
    note: reason,
    updatedAtUtc: ctx.nowIso,
    version: contract.version + 1,
  };

  return {
    contract: updatedContract,
    contractId,
    journalEntryId: preparedJournal.entryId,
    refundedAdvanceMinor: remainingAdvance,
    cancelledQtyMinor: remainingQty,
    fundSourceGlCode: fundSourceRes.glCode,
    salamAdvanceGlCode: salamAdvanceRes.glCode,
    specControlGlCode: specControlRes.glCode,
    specMemoGlCode: specMemoRes.glCode,
    commit(writeTx: Transaction) {
      if (depositOp) {
        depositOp.commit(writeTx);
      }
      preparedJournal.commit(writeTx);
      writeTx.set(contractRef, updatedContract);
    },
  };
}

/**
 * Zero-composite-index reader for Salam spot sale receipts scoped to the active office.
 */
export async function listSalamSpotSales(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<SalamSpotSaleRecord[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId ?? ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "salam_spot_sales")
    .where("officeId", "==", targetOffice)
    .get();
  const docs = snap.docs.map((d) => {
    const raw = d.data() as SalamSpotSaleRecord;
    const gainOrLoss = BigInt(raw.gainOrLossMinor || "0");
    const outcome: SalamSpotSaleOutcome =
      raw.outcome ??
      (gainOrLoss > 0n ? "GAIN" : gainOrLoss < 0n ? "LOSS" : "BREAKEVEN");
    return {
      ...raw,
      warehouseId: raw.warehouseId ?? "",
      batchId: raw.batchId ?? "",
      outcome,
      realizedGainMinor:
        raw.realizedGainMinor ??
        (gainOrLoss > 0n ? gainOrLoss.toString(10) : "0"),
      realizedLossMinor:
        raw.realizedLossMinor ??
        (gainOrLoss < 0n ? (-gainOrLoss).toString(10) : "0"),
      fundSourceGlCode: raw.fundSourceGlCode ?? "",
      salamInventoryGlCode: raw.salamInventoryGlCode ?? "",
      pnlGlCode: raw.pnlGlCode ?? null,
    };
  });
  return docs.sort((a, b) => {
    const bt = b.createdAtUtc || b.businessDate || "";
    const at = a.createdAtUtc || a.businessDate || "";
    const cmp = bt.localeCompare(at);
    return cmp !== 0 ? cmp : a.saleId.localeCompare(b.saleId);
  });
}

/**
 * Reads live Salam Part B P&L and funding channel GL balances dynamically resolved
 * from SLM-AGRI-01 (ZERO hardcoded GL codes, ZERO composite indexes).
 */
export async function getSalamPartBGlBalances(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<SalamPartBGlBalancesSnapshot> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId ?? ctx.officeId;

  const mapping = await loadProductGlMappingTx(
    null,
    ctx,
    SALAM_PRODUCT_CODE,
    db
  );
  const tradingGainGlCode = mapping.roleBindings["SALAM_TRADING_GAIN"] ?? "";
  const operatingLossGlCode =
    mapping.roleBindings["OPERATING_LOSS_EXPENSE"] ?? "";
  const cashVaultGlCode = mapping.roleBindings["FUND_SOURCE"] ?? "";
  const correspondentBankGlCode =
    mapping.paymentTypeOverrides?.["WIRE"] ?? cashVaultGlCode;

  const snap = await epochColFromCtx(db, ctx, "gl_balances")
    .where("officeId", "==", targetOffice)
    .get();

  const balMap = new Map<string, bigint>();
  for (const d of snap.docs) {
    const b = d.data() as GlBalanceDoc;
    balMap.set(`${b.glCode}__${b.assetCode}`, BigInt(b.netBalanceMinor));
  }

  const readUsd = (glCode: string): string =>
    glCode ? (balMap.get(`${glCode}__USD`) ?? 0n).toString(10) : "0";

  return {
    tradingGainGlCode,
    tradingGainMinor: readUsd(tradingGainGlCode),
    operatingLossGlCode,
    operatingLossMinor: readUsd(operatingLossGlCode),
    correspondentBankGlCode,
    correspondentBankMinor: readUsd(correspondentBankGlCode),
    cashVaultGlCode,
    cashVaultMinor: readUsd(cashVaultGlCode),
  };
}
