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
import { prepareCreditDepositTx } from "@/modules/deposits/deposit-service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc } from "@/modules/ledger/types";
import { assertActivePartyTx } from "@/modules/parties/party-service";
import { prepareReceiveSalamInventoryTx } from "@/modules/procurement/inventory-service";
import type { PaymentChannelCode } from "@/modules/products/types";
import type {
  ExecuteSalamAdvanceInput,
  FulfillSalamDeliveryInput,
  PreparedSalamAdvanceResult,
  PreparedSalamDeliveryResult,
  SalamContractDoc,
  SalamContractStatus,
  SalamControlBalancesSnapshot,
  SalamDeliveryDoc,
  SalamDeliveryMode,
  SalamPaymentType,
  SalamProductCode,
  SalamRole,
} from "./salam-types";

export const SALAM_PRODUCT_CODE: SalamProductCode = "SLM-AGRI-01";
const SPEC_UNIT_FACTOR = 1000n;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DELIVERABLE_STATUSES: readonly SalamContractStatus[] = [
  "ACTIVE",
  "PARTIALLY_DELIVERED",
  "EXTENDED",
];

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
 * Pure deterministic BigInt Salam delivery costing formula (Spec 09 Part A).
 *
 * - Partial delivery (`deliveredQty < remainingQty`):
 *     `costTransfer = (remainingAdvance * deliveredQty) / remainingQty` (BigInt floor division)
 * - Final delivery (`deliveredQty === remainingQty`):
 *     `costTransfer = remainingAdvance` (absorbs 100% of residual cents -> ZERO rounding leak)
 */
export function computeSalamDeliveryCostMinor(
  remainingAdvanceMinor: bigint,
  remainingQtyMinor: bigint,
  deliveredQtyMinor: bigint
): {
  costTransferMinor: bigint;
  deliveryMode: SalamDeliveryMode;
  remainingQtyAfterMinor: bigint;
  remainingAdvanceAfterMinor: bigint;
} {
  if (remainingAdvanceMinor < 0n || remainingQtyMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_OBLIGATION_STATE",
      409,
      "Salam contract has no remaining deliverable obligation."
    );
  }
  if (deliveredQtyMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_DELIVERY_QTY",
      422,
      "Delivered quantity must be strictly positive (> 0n)."
    );
  }
  if (deliveredQtyMinor > remainingQtyMinor) {
    throw new BankingError(
      "SALAM_OVER_DELIVERY_FORBIDDEN",
      422,
      `Delivered quantity (${deliveredQtyMinor}) exceeds remaining obligation (${remainingQtyMinor}).`
    );
  }

  if (deliveredQtyMinor === remainingQtyMinor) {
    return {
      costTransferMinor: remainingAdvanceMinor,
      deliveryMode: "FINAL",
      remainingQtyAfterMinor: 0n,
      remainingAdvanceAfterMinor: 0n,
    };
  }

  const costTransferMinor =
    (remainingAdvanceMinor * deliveredQtyMinor) / remainingQtyMinor;
  return {
    costTransferMinor,
    deliveryMode: "PARTIAL",
    remainingQtyAfterMinor: remainingQtyMinor - deliveredQtyMinor,
    remainingAdvanceAfterMinor: remainingAdvanceMinor - costTransferMinor,
  };
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_CONTRACT:EXECUTE_ADVANCE (Spec 09 Part A).
 *
 * Enforces AAOIFI FAS 7:
 * - 100% upfront capital payment (Ras al-Mal) at Majlis al-Aqd.
 * - Dynamically resolves FUND_SOURCE, SALAM_ADVANCE, SALAM_SPEC_CONTROL, SALAM_SPEC_MEMO via SLM-AGRI-01.
 * - Posts balanced 4-leg multi-asset journal (USD + SPEC_UNIT) with ZERO usage of MULTI_ASSET_BRIDGE.
 * - Enforces Parallel Salam distinct-counterparty guard (`PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN`).
 */
export async function executeSalamAdvanceTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ExecuteSalamAdvanceInput,
  dbOverride?: Firestore
): Promise<PreparedSalamAdvanceResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const sellerPartyId = (input.sellerPartyId ?? "").trim();
  if (!sellerPartyId) {
    throw new BankingError(
      "SALAM_MISSING_SELLER",
      422,
      "sellerPartyId is required to execute a Salam contract."
    );
  }

  const sku = (input.sku ?? "").trim().toUpperCase();
  const itemName = (input.itemName ?? "").trim();
  const commodityGradeSpec = (input.commodityGradeSpec ?? "").trim();
  const warehouseId = (input.warehouseId ?? "").trim().toUpperCase();
  const maturityDate = (input.maturityDate ?? "").trim();
  const salamRole: SalamRole = input.salamRole ?? "BANK_AS_BUYER";

  if (!sku || !itemName || !warehouseId) {
    throw new BankingError(
      "SALAM_MISSING_COMMODITY_FIELDS",
      422,
      "Salam origination requires non-empty sku, itemName, and warehouseId."
    );
  }
  if (!commodityGradeSpec) {
    throw new BankingError(
      "SALAM_MISSING_SPEC",
      422,
      "AAOIFI FAS 7 requires a non-empty commodityGradeSpec defining exact grade, variety, and quality."
    );
  }
  if (!ISO_DATE_RE.test(maturityDate) || maturityDate <= ctx.businessDate) {
    throw new BankingError(
      "SALAM_INVALID_MATURITY_DATE",
      422,
      `Salam delivery maturityDate (${maturityDate || "empty"}) must be strictly after businessDate (${ctx.businessDate}).`
    );
  }

  const totalAdvanceMinor = parseBigIntStrict(
    input.totalAdvanceMinor,
    "SALAM_INVALID_ADVANCE_AMOUNT",
    "totalAdvanceMinor"
  );
  if (totalAdvanceMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_ADVANCE_AMOUNT",
      422,
      "Salam upfront capital (Ras al-Mal) must be strictly positive (> 0n)."
    );
  }

  const contractedQtyMinor = parseBigIntStrict(
    input.contractedQtyMinor,
    "SALAM_INVALID_QTY",
    "contractedQtyMinor"
  );
  if (contractedQtyMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_QTY",
      422,
      "Salam contracted quantity (SPEC_UNIT) must be strictly positive (> 0n)."
    );
  }

  const paymentChannel = toPaymentChannel(input.paymentType);
  const sellerDepositAccountId = input.sellerDepositAccountId?.trim() || null;
  if (input.paymentType === "DEPOSIT_AUTO" && !sellerDepositAccountId) {
    throw new BankingError(
      "SALAM_MISSING_DEPOSIT_ACCOUNT",
      422,
      "sellerDepositAccountId is required when paymentType is DEPOSIT_AUTO."
    );
  }

  const parallelSourceContractId =
    input.parallelSourceContractId?.trim() || null;
  const buyerPartyId =
    salamRole === "BANK_AS_SELLER_PARALLEL"
      ? (input.buyerPartyId ?? "").trim()
      : ctx.tenantId;

  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:salam-advance`;
  const contractId =
    input.contractId?.trim() || deterministicId("SLM", idemKey);

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO WRITES) ===
  const contractRef = epochDocFromCtx(db, ctx, "salam_contracts", contractId);
  const officeRef = epochDocFromCtx(db, ctx, "offices", ctx.officeId);
  const parallelRef = parallelSourceContractId
    ? epochDocFromCtx(db, ctx, "salam_contracts", parallelSourceContractId)
    : null;

  const [contractSnap, officeSnap, parallelSnap, sellerParty] =
    await Promise.all([
      tx.get(contractRef),
      tx.get(officeRef),
      parallelRef ? tx.get(parallelRef) : Promise.resolve(null),
      assertActivePartyTx(
        tx,
        ctx,
        sellerPartyId,
        ["CUSTOMER", "SUPPLIER"],
        db
      ),
    ]);

  if (contractSnap.exists) {
    throw new BankingError(
      "SALAM_CONTRACT_DUPLICATE",
      409,
      `Salam contract ${contractId} already exists.`
    );
  }

  // If seller is a SUPPLIER, require VERIFIED supplier profile.
  if (
    sellerParty.partyType === "SUPPLIER" &&
    sellerParty.supplierProfile?.verificationStatus !== "VERIFIED"
  ) {
    throw new BankingError(
      "SUPPLIER_NOT_VERIFIED",
      422,
      `Supplier ${sellerPartyId} must be VERIFIED before Salam advance origination.`
    );
  }

  // AAOIFI FAS 7 Parallel Salam independence & distinct-counterparty guard.
  if (salamRole === "BANK_AS_SELLER_PARALLEL") {
    if (!buyerPartyId) {
      throw new BankingError(
        "SALAM_MISSING_BUYER",
        422,
        "Parallel Salam requires a distinct buyerPartyId."
      );
    }
    if (buyerPartyId === sellerPartyId) {
      throw new BankingError(
        "PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN",
        422,
        "AAOIFI FAS 7 prohibits Parallel Salam with the same counterparty as the original Salam seller."
      );
    }
    if (parallelSnap) {
      if (!parallelSnap.exists) {
        throw new BankingError(
          "SALAM_PARALLEL_SOURCE_NOT_FOUND",
          404,
          `Original Salam contract ${parallelSourceContractId} not found.`
        );
      }
      const orig = parallelSnap.data() as SalamContractDoc;
      if (orig.sellerPartyId === buyerPartyId) {
        throw new BankingError(
          "PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN",
          422,
          `Parallel Salam buyer (${buyerPartyId}) cannot be the same counterparty as original Salam ${orig.contractId} seller (${orig.sellerPartyId}).`
        );
      }
    }
  }

  // Dynamically resolve all 4 Salam GL accounts via SLM-AGRI-01 (ZERO hardcoded GL codes).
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
          allowDeprecatedProduct: false,
        },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_ADVANCE",
        { assetCode: "USD", allowDeprecatedProduct: false },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_SPEC_CONTROL",
        { assetCode: "SPEC_UNIT", allowDeprecatedProduct: false },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_SPEC_MEMO",
        { assetCode: "SPEC_UNIT", allowDeprecatedProduct: false },
        db
      ),
    ]);

  // Prepare atomic 4-leg multi-asset journal entry (USD + SPEC_UNIT, ZERO 1910 bridge).
  const preparedJournal = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: ctx.officeId,
      effectiveDate: ctx.businessDate,
      sourceModule: "salam",
      sourceEntityId: contractId,
      idempotencyKey: `je:salam:advance:${idemKey}`,
      description: `Salam 100% upfront capital advance (${contractId}) for ${sku} — ${commodityGradeSpec}`,
      legs: [
        {
          glCode: salamAdvanceRes.glCode,
          assetCode: "USD",
          side: "DEBIT",
          amountMinor: totalAdvanceMinor,
          memo: `Salam capital advance P (${contractId})`,
        },
        {
          glCode: fundSourceRes.glCode,
          assetCode: "USD",
          side: "CREDIT",
          amountMinor: totalAdvanceMinor,
          memo: `100% upfront Salam funding via ${input.paymentType}`,
        },
        {
          glCode: specControlRes.glCode,
          assetCode: "SPEC_UNIT",
          side: "DEBIT",
          amountMinor: contractedQtyMinor,
          memo: `Salam SPEC_UNIT delivery control (${sku})`,
        },
        {
          glCode: specMemoRes.glCode,
          assetCode: "SPEC_UNIT",
          side: "CREDIT",
          amountMinor: contractedQtyMinor,
          memo: `Salam off-balance SPEC_UNIT memo (${sku})`,
        },
      ],
    },
    db
  );

  // Optional atomic seller deposit credit when funding via DEPOSIT_AUTO.
  let depositOp: Awaited<ReturnType<typeof prepareCreditDepositTx>> | null =
    null;
  if (input.paymentType === "DEPOSIT_AUTO" && sellerDepositAccountId) {
    depositOp = await prepareCreditDepositTx(
      tx,
      ctx,
      {
        accountId: sellerDepositAccountId,
        amountMinor: totalAdvanceMinor,
        expectedAssetCode: "USD",
        referenceId: contractId,
        note: `Salam upfront advance credit (${contractId})`,
        journalEntryId: preparedJournal.entryId,
      },
      db
    );
    if (depositOp.account.partyId !== sellerPartyId) {
      throw new BankingError(
        "SALAM_DEPOSIT_OWNER_MISMATCH",
        422,
        `Deposit account ${sellerDepositAccountId} belongs to ${depositOp.account.partyId}, not Salam seller ${sellerPartyId}.`
      );
    }
  }

  const officeHierarchy =
    (officeSnap.exists
      ? (officeSnap.data() as { hierarchy?: string }).hierarchy
      : null) ?? ".1.";
  const impliedUnitCostMinor =
    (totalAdvanceMinor * SPEC_UNIT_FACTOR) / contractedQtyMinor;

  const doc: SalamContractDoc = {
    contractId,
    contractNumber: contractId,
    contractType: "SALAM",
    salamRole,
    productCode: SALAM_PRODUCT_CODE,
    officeId: ctx.officeId,
    officeHierarchy,
    sellerPartyId,
    buyerPartyId,
    parallelSourceContractId,
    sku,
    itemName,
    commodityGradeSpec,
    warehouseId,
    assetCode: "USD",
    specAssetCode: "SPEC_UNIT",
    paymentType: input.paymentType,
    sellerDepositAccountId,
    totalAdvanceMinor: totalAdvanceMinor.toString(10),
    settledAdvanceMinor: "0",
    refundedAdvanceMinor: "0",
    outstandingAdvanceMinor: totalAdvanceMinor.toString(10),
    contractedQtyMinor: contractedQtyMinor.toString(10),
    deliveredQtyMinor: "0",
    cancelledQtyMinor: "0",
    impliedUnitCostMinor: impliedUnitCostMinor.toString(10),
    originationDate: ctx.businessDate,
    maturityDate,
    originalMaturityDate: maturityDate,
    extensionCount: 0,
    status: "ACTIVE",
    advanceJournalId: preparedJournal.entryId,
    deliveryCount: 0,
    lastDeliveryDate: null,
    defaultMarkedDate: null,
    defaultReason: null,
    writtenOffAdvanceMinor: "0",
    note: input.note?.trim() || null,
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  return {
    contract: doc,
    contractId,
    journalEntryId: preparedJournal.entryId,
    totalAdvanceMinor,
    contractedQtyMinor,
    impliedUnitCostMinor,
    fundSourceGlCode: fundSourceRes.glCode,
    salamAdvanceGlCode: salamAdvanceRes.glCode,
    specControlGlCode: specControlRes.glCode,
    specMemoGlCode: specMemoRes.glCode,
    commit(writeTx: Transaction) {
      if (depositOp) {
        depositOp.commit(writeTx);
      }
      preparedJournal.commit(writeTx);
      writeTx.set(contractRef, doc);
    },
  };
}

/**
 * Composable 2-Phase Transaction Handler for SALAM_CONTRACT:FULFILL_DELIVERY (Spec 09 Part A).
 *
 * Permanently eliminates V1 asset vaporization:
 * - Capitalizes delivered physical goods directly into SALAM_INVENTORY (1420) via
 *   prepareReceiveSalamInventoryTx (creating/incrementing a SALAM_DELIVERY lot in inventory_lots).
 * - Extinguishes delivered SPEC_UNIT obligation (DR SALAM_SPEC_MEMO / CR SALAM_SPEC_CONTROL).
 * - NEVER touches MULTI_ASSET_BRIDGE (1910).
 * - Zero rounding leak: final delivery absorbs exact residual remainingAdvanceMinor.
 */
export async function fulfillSalamDeliveryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: FulfillSalamDeliveryInput,
  dbOverride?: Firestore
): Promise<PreparedSalamDeliveryResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT VALIDATION ===
  const contractId = (input.contractId ?? "").trim();
  if (!contractId) {
    throw new BankingError(
      "SALAM_CONTRACT_NOT_FOUND",
      404,
      "contractId is required for Salam physical delivery."
    );
  }

  const deliveredQtyMinor = parseBigIntStrict(
    input.deliveredQtyMinor,
    "SALAM_INVALID_DELIVERY_QTY",
    "deliveredQtyMinor"
  );
  if (deliveredQtyMinor <= 0n) {
    throw new BankingError(
      "SALAM_INVALID_DELIVERY_QTY",
      422,
      "Delivered quantity must be strictly positive (> 0n)."
    );
  }

  const qualityInspectionRef = (input.qualityInspectionRef ?? "").trim();
  if (!qualityInspectionRef) {
    throw new BankingError(
      "SALAM_MISSING_INSPECTION_REF",
      422,
      "A non-empty qualityInspectionRef is required for physical commodity delivery."
    );
  }

  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:salam-delivery`;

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

  if (!DELIVERABLE_STATUSES.includes(contract.status)) {
    throw new BankingError(
      contract.status === "DEFAULTED"
        ? "SALAM_CONTRACT_DEFAULTED"
        : "SALAM_CONTRACT_TERMINAL",
      409,
      `Cannot deliver physical goods for Salam contract ${contractId} in status ${contract.status}.`
    );
  }

  const totalAdvance = BigInt(contract.totalAdvanceMinor);
  const settledAdvance = BigInt(contract.settledAdvanceMinor);
  const refundedAdvance = BigInt(contract.refundedAdvanceMinor);
  const contractedQty = BigInt(contract.contractedQtyMinor);
  const deliveredQtySoFar = BigInt(contract.deliveredQtyMinor);
  const cancelledQty = BigInt(contract.cancelledQtyMinor);

  const remainingAdvance = totalAdvance - settledAdvance - refundedAdvance;
  const remainingQty = contractedQty - deliveredQtySoFar - cancelledQty;

  const {
    costTransferMinor,
    deliveryMode,
    remainingQtyAfterMinor,
    remainingAdvanceAfterMinor,
  } = computeSalamDeliveryCostMinor(
    remainingAdvance,
    remainingQty,
    deliveredQtyMinor
  );

  // Dynamically resolve all 4 delivery GL accounts via SLM-AGRI-01 (ZERO hardcoded GL codes).
  const [salamInventoryRes, salamAdvanceRes, specControlRes, specMemoRes] =
    await Promise.all([
      resolveProductGl(
        tx,
        ctx,
        SALAM_PRODUCT_CODE,
        "SALAM_INVENTORY",
        { assetCode: "USD", allowDeprecatedProduct: true },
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

  const seqNo = contract.deliveryCount + 1;
  const deliveryId = deterministicId("SLMDEL", `${contractId}:${idemKey}`);
  const batchId =
    input.batchId?.trim().toUpperCase() || `SLM-LOT-${contractId}-${seqNo}`;

  // Prepare warehouse inventory capitalization into SALAM_DELIVERY lot (1420) + 4-leg journal.
  const [preparedLot, preparedJournal] = await Promise.all([
    prepareReceiveSalamInventoryTx(
      tx,
      ctx,
      {
        warehouseId: contract.warehouseId,
        sku: contract.sku,
        batchId,
        itemName: contract.itemName,
        qtyMinor: deliveredQtyMinor,
        costMinor: costTransferMinor,
        sourceContractId: contractId,
      },
      db
    ),
    prepareJournalEntryTx(
      tx,
      ctx,
      {
        officeId: ctx.officeId,
        effectiveDate: ctx.businessDate,
        sourceModule: "salam",
        sourceEntityId: contractId,
        idempotencyKey: `je:salam:delivery:${idemKey}`,
        description: `Salam ${deliveryMode} physical delivery #${seqNo} (${contractId}) — QC ${qualityInspectionRef}`,
        legs: [
          {
            glCode: salamInventoryRes.glCode,
            assetCode: "USD",
            side: "DEBIT",
            amountMinor: costTransferMinor,
            memo: `Capitalize Salam delivery into warehouse stock (${batchId})`,
          },
          {
            glCode: salamAdvanceRes.glCode,
            assetCode: "USD",
            side: "CREDIT",
            amountMinor: costTransferMinor,
            memo: `Extinguish Salam advance P (${deliveryMode})`,
          },
          {
            glCode: specMemoRes.glCode,
            assetCode: "SPEC_UNIT",
            side: "DEBIT",
            amountMinor: deliveredQtyMinor,
            memo: `Reverse Salam off-balance SPEC_UNIT memo (${contract.sku})`,
          },
          {
            glCode: specControlRes.glCode,
            assetCode: "SPEC_UNIT",
            side: "CREDIT",
            amountMinor: deliveredQtyMinor,
            memo: `Extinguish Salam SPEC_UNIT delivery control (${contract.sku})`,
          },
        ],
      },
      db
    ),
  ]);

  const nextStatus: SalamContractStatus =
    deliveryMode === "FINAL" ? "FULFILLED" : "PARTIALLY_DELIVERED";
  const nextDeliveredQty = deliveredQtySoFar + deliveredQtyMinor;
  const nextSettledAdvance = settledAdvance + costTransferMinor;

  const updatedContract: SalamContractDoc = {
    ...contract,
    deliveredQtyMinor: nextDeliveredQty.toString(10),
    settledAdvanceMinor: nextSettledAdvance.toString(10),
    outstandingAdvanceMinor: remainingAdvanceAfterMinor.toString(10),
    deliveryCount: seqNo,
    lastDeliveryDate: ctx.businessDate,
    status: nextStatus,
    updatedAtUtc: ctx.nowIso,
    version: contract.version + 1,
  };

  const deliveryDoc: SalamDeliveryDoc = {
    deliveryId,
    contractId,
    officeId: ctx.officeId,
    seqNo,
    deliveryMode,
    businessDate: ctx.businessDate,
    sku: contract.sku,
    itemName: contract.itemName,
    warehouseId: contract.warehouseId,
    batchId,
    lotId: preparedLot.lotId,
    deliveredQtyMinor: deliveredQtyMinor.toString(10),
    costTransferMinor: costTransferMinor.toString(10),
    remainingQtyAfterMinor: remainingQtyAfterMinor.toString(10),
    remainingAdvanceAfterMinor: remainingAdvanceAfterMinor.toString(10),
    qualityInspectionRef,
    journalEntryId: preparedJournal.entryId,
    note: input.note?.trim() || null,
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
  };

  const deliveryRef = epochDocFromCtx(db, ctx, "salam_deliveries", deliveryId);

  return {
    contract: updatedContract,
    delivery: deliveryDoc,
    deliveryId,
    lotId: preparedLot.lotId,
    journalEntryId: preparedJournal.entryId,
    deliveredQtyMinor,
    costTransferMinor,
    deliveryMode,
    remainingQtyAfterMinor,
    remainingAdvanceAfterMinor,
    salamInventoryGlCode: salamInventoryRes.glCode,
    salamAdvanceGlCode: salamAdvanceRes.glCode,
    specControlGlCode: specControlRes.glCode,
    specMemoGlCode: specMemoRes.glCode,
    commit(writeTx: Transaction) {
      preparedLot.commit(writeTx);
      preparedJournal.commit(writeTx);
      writeTx.set(contractRef, updatedContract);
      writeTx.set(deliveryRef, deliveryDoc);
    },
  };
}

/**
 * Zero-composite-index reader for Salam contracts scoped to the active office.
 */
export async function listSalamContracts(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<SalamContractDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId ?? ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "salam_contracts")
    .where("officeId", "==", targetOffice)
    .get();
  const docs = snap.docs.map((d) => d.data() as SalamContractDoc);
  return docs.sort((a, b) => {
    const bt =
      b.createdAtUtc ??
      (b as unknown as { createdAt?: string }).createdAt ??
      b.originationDate ??
      "";
    const at =
      a.createdAtUtc ??
      (a as unknown as { createdAt?: string }).createdAt ??
      a.originationDate ??
      "";
    const cmp = bt.localeCompare(at);
    return cmp !== 0 ? cmp : a.contractId.localeCompare(b.contractId);
  });
}

/**
 * Zero-composite-index reader for Salam physical delivery receipts scoped to the active office.
 */
export async function listSalamDeliveries(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<SalamDeliveryDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId ?? ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "salam_deliveries")
    .where("officeId", "==", targetOffice)
    .get();
  const docs = snap.docs.map((d) => {
    const raw = d.data() as Record<string, unknown>;
    const doc = raw as unknown as SalamDeliveryDoc;
    const isFinal =
      typeof raw["isFinalDelivery"] === "boolean"
        ? (raw["isFinalDelivery"] as boolean)
        : doc.deliveryMode === "FINAL";
    return {
      ...doc,
      businessDate:
        doc.businessDate ??
        (typeof raw["deliveryDate"] === "string"
          ? (raw["deliveryDate"] as string)
          : ""),
      deliveryMode: doc.deliveryMode ?? (isFinal ? "FINAL" : "PARTIAL"),
      costTransferMinor:
        doc.costTransferMinor ??
        (typeof raw["transferredCostMinor"] === "string"
          ? (raw["transferredCostMinor"] as string)
          : "0"),
      lotId:
        doc.lotId ??
        (typeof raw["inventoryLotId"] === "string"
          ? (raw["inventoryLotId"] as string)
          : ""),
      createdAtUtc:
        doc.createdAtUtc ??
        (typeof raw["createdAt"] === "string"
          ? (raw["createdAt"] as string)
          : ""),
      createdByUserId:
        doc.createdByUserId ??
        (typeof raw["createdBy"] === "string"
          ? (raw["createdBy"] as string)
          : ""),
    };
  });
  return docs.sort((a, b) => {
    const bt = b.createdAtUtc || b.businessDate || "";
    const at = a.createdAtUtc || a.businessDate || "";
    const cmp = bt.localeCompare(at);
    return cmp !== 0 ? cmp : (b.seqNo ?? 0) - (a.seqNo ?? 0);
  });
}

/**
 * Reads live Salam GL control balances dynamically resolved from SLM-AGRI-01 (ZERO hardcoded GL codes).
 */
export async function getSalamControlBalances(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<SalamControlBalancesSnapshot> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId ?? ctx.officeId;

  const mapping = await loadProductGlMappingTx(
    null,
    ctx,
    SALAM_PRODUCT_CODE,
    db
  );
  const salamAdvanceGlCode = mapping.roleBindings["SALAM_ADVANCE"] ?? "";
  const salamInventoryGlCode = mapping.roleBindings["SALAM_INVENTORY"] ?? "";
  const specControlGlCode = mapping.roleBindings["SALAM_SPEC_CONTROL"] ?? "";
  const specMemoGlCode = mapping.roleBindings["SALAM_SPEC_MEMO"] ?? "";
  const multiAssetBridgeGlCode =
    mapping.roleBindings["MULTI_ASSET_BRIDGE"] ?? "";

  const snap = await epochColFromCtx(db, ctx, "gl_balances")
    .where("officeId", "==", targetOffice)
    .get();

  const balMap = new Map<string, bigint>();
  for (const d of snap.docs) {
    const b = d.data() as GlBalanceDoc;
    balMap.set(`${b.glCode}__${b.assetCode}`, BigInt(b.netBalanceMinor));
  }

  const read = (glCode: string, asset: "USD" | "SPEC_UNIT"): string =>
    glCode ? (balMap.get(`${glCode}__${asset}`) ?? 0n).toString(10) : "0";

  return {
    salamAdvanceGlCode,
    salamAdvanceMinor: read(salamAdvanceGlCode, "USD"),
    salamInventoryGlCode,
    salamInventoryMinor: read(salamInventoryGlCode, "USD"),
    specControlGlCode,
    specControlMinor: read(specControlGlCode, "SPEC_UNIT"),
    specMemoGlCode,
    specMemoMinor: read(specMemoGlCode, "SPEC_UNIT"),
    multiAssetBridgeGlCode,
    multiAssetBridgeUsdMinor: read(multiAssetBridgeGlCode, "USD"),
    multiAssetBridgeSpecMinor: read(multiAssetBridgeGlCode, "SPEC_UNIT"),
  };
}
