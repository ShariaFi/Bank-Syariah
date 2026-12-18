import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import { batchResolveProductGlsTx } from "@/modules/accounting/product-gl.service";
import type { MakerCheckerConfigDoc } from "@/modules/governance/types";
import {
  prepareJournalEntryTx,
  prepareReverseJournalEntryTx,
} from "@/modules/ledger/ledger-engine";
import { assertVerifiedSupplierTx } from "@/modules/parties/party-service";
import { buildInventoryLotId } from "./inventory-service";
import type {
  ApprovePurchaseOrderInput,
  CancelPurchaseOrderInput,
  CreatePurchaseOrderInput,
  GoodsReceiptNoteDoc,
  InventoryLotDoc,
  PurchaseOrderDoc,
  PurchaseOrderStatus,
  ReceiveGoodsInput,
  SettleSupplierInput,
  SupplierSettlementDoc,
} from "./types";

const SPEC_UNIT_FACTOR = 1000n; // SPEC_UNIT scale 3: 1000n === 1.000 unit
const CODE_REGEX = /^[A-Z0-9_-]{2,40}$/;

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function parsePositiveBigInt(raw: string, code: string, label: string): bigint {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new BankingError(code, 400, `${label} must be a positive integer minor-unit string.`);
  }
  const val = BigInt(trimmed);
  if (val <= 0n) {
    throw new BankingError(code, 400, `${label} must be > 0.`);
  }
  return val;
}

function parseNonNegativeBigInt(raw: string, code: string, label: string): bigint {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new BankingError(code, 400, `${label} must be a non-negative integer minor-unit string.`);
  }
  return BigInt(trimmed);
}

function generateDeterministicId(prefix: string, seed?: string): string {
  if (seed && seed.trim().length > 0) {
    const hash = createHash("sha256")
      .update(`${prefix}:${seed.trim()}`)
      .digest("hex")
      .slice(0, 10)
      .toUpperCase();
    return `${prefix}-${hash}`;
  }
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export async function createPurchaseOrderTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CreatePurchaseOrderInput,
  dbOverride?: Firestore
): Promise<{ po: PurchaseOrderDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);

  // === PHASE 1: INPUT VALIDATION & READS ===
  const sku = input.sku.trim().toUpperCase();
  const batchId = input.batchId.trim().toUpperCase();
  const warehouseId = input.warehouseId.trim().toUpperCase();
  const itemName = input.itemName.trim();
  const supplierPartyId = input.supplierPartyId.trim();

  if (!CODE_REGEX.test(sku) || !CODE_REGEX.test(batchId) || !CODE_REGEX.test(warehouseId)) {
    throw new BankingError(
      "PO_INVALID_IDENTIFIERS",
      400,
      "sku, batchId, and warehouseId must match /^[A-Z0-9_-]{2,40}$/."
    );
  }
  if (itemName.length < 2) {
    throw new BankingError(
      "PO_INVALID_ITEM_NAME",
      400,
      "itemName must be at least 2 characters."
    );
  }

  const orderedQty = parsePositiveBigInt(
    input.orderedQtyMinor,
    "PO_INVALID_QUANTITY_OR_COST",
    "orderedQtyMinor"
  );
  const orderedTotalCost = parsePositiveBigInt(
    input.orderedTotalCostMinor,
    "PO_INVALID_QUANTITY_OR_COST",
    "orderedTotalCostMinor"
  );
  const unitCost =
    input.unitCostMinor && input.unitCostMinor.trim().length > 0
      ? parsePositiveBigInt(
          input.unitCostMinor,
          "PO_INVALID_QUANTITY_OR_COST",
          "unitCostMinor"
        )
      : (orderedTotalCost * SPEC_UNIT_FACTOR) / orderedQty;

  const poId = input.poId?.trim()
    ? input.poId.trim().toUpperCase()
    : generateDeterministicId("PO", ctx.idempotencyKey);
  if (!CODE_REGEX.test(poId)) {
    throw new BankingError(
      "PO_INVALID_IDENTIFIERS",
      400,
      `Invalid poId "${poId}".`
    );
  }

  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(poId);

  // Verify supplier is ACTIVE + VERIFIED and check PO uniqueness in Phase 1
  const [poSnap] = await Promise.all([
    tx.get(poRef),
    assertVerifiedSupplierTx(tx, ctx, supplierPartyId, db),
  ]);

  if (poSnap.exists) {
    throw new BankingError(
      "PO_ALREADY_EXISTS",
      409,
      `Purchase Order ${poId} already exists.`
    );
  }

  const initialStatus: PurchaseOrderStatus =
    input.submitForApproval === false ? "DRAFT" : "PENDING_APPROVAL";

  const poDoc: PurchaseOrderDoc = {
    poId,
    officeId: ctx.officeId,
    productCode: "PROC-STD",
    supplierPartyId,
    sku,
    batchId,
    itemName,
    warehouseId,
    orderedQtyMinor: orderedQty.toString(),
    receivedQtyMinor: "0",
    rejectedQtyMinor: "0",
    unitCostMinor: unitCost.toString(),
    orderedTotalCostMinor: orderedTotalCost.toString(),
    receivedTotalCostMinor: "0",
    settledAmountMinor: "0",
    status: initialStatus,
    grnIds: [],
    settlementIds: [],
    createdByUserId: ctx.actorId,
    approvedByUserId: null,
    approvedAtUtc: null,
    cancelOrRejectReason: null,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  return {
    po: poDoc,
    commit: (writeTx: Transaction) => {
      writeTx.set(poRef, poDoc);
    },
  };
}

export async function approvePurchaseOrderTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ApprovePurchaseOrderInput,
  dbOverride?: Firestore
): Promise<{ po: PurchaseOrderDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);
  const poId = input.poId.trim().toUpperCase();

  // === PHASE 1: READS ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(poId);
  const mcRef = epochColFromCtx(db, ctx, "maker_checker_configs").doc(
    "PROCUREMENT_PO:APPROVE"
  );
  const [poSnap, mcSnap] = await tx.getAll(poRef, mcRef);

  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  if (input.decision === "APPROVE") {
    await assertVerifiedSupplierTx(tx, ctx, po.supplierPartyId, db);
  }

  // === PHASE 2: VALIDATION ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError(
      "PO_OFFICE_MISMATCH",
      422,
      `PO ${po.poId} belongs to ${po.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (
    input.expectedVersion !== undefined &&
    po.version !== input.expectedVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected PO version ${input.expectedVersion}, found ${po.version}.`
    );
  }

  const mcConfig = mcSnap.exists
    ? (mcSnap.data() as MakerCheckerConfigDoc)
    : null;
  const enforceFourEyes =
    input.requireFourEyes === true ||
    (mcConfig !== null && mcConfig.policyMode !== "DISABLED");

  let nextStatus: PurchaseOrderStatus;
  let approvedByUserId = po.approvedByUserId;
  let approvedAtUtc = po.approvedAtUtc;
  let cancelOrRejectReason = po.cancelOrRejectReason;

  if (input.decision === "SUBMIT") {
    if (po.status !== "DRAFT") {
      throw new BankingError(
        "PO_INVALID_STATE_TRANSITION",
        422,
        `Cannot submit PO in status ${po.status}; must be DRAFT.`
      );
    }
    nextStatus = "PENDING_APPROVAL";
  } else if (input.decision === "APPROVE") {
    if (po.status !== "PENDING_APPROVAL") {
      throw new BankingError(
        "PO_INVALID_STATE_TRANSITION",
        422,
        `Cannot approve PO in status ${po.status}; must be PENDING_APPROVAL.`
      );
    }
    if (enforceFourEyes && po.createdByUserId === ctx.actorId) {
      throw new BankingError(
        "SELF_APPROVAL_FORBIDDEN",
        422,
        `PO creator ${po.createdByUserId} cannot self-approve when 4-eyes Maker-Checker is enabled.`
      );
    }
    nextStatus = "APPROVED";
    approvedByUserId = ctx.actorId;
    approvedAtUtc = ctx.nowIso;
  } else if (input.decision === "REJECT") {
    if (po.status !== "PENDING_APPROVAL") {
      throw new BankingError(
        "PO_INVALID_STATE_TRANSITION",
        422,
        `Cannot reject PO in status ${po.status}; must be PENDING_APPROVAL.`
      );
    }
    if (!input.reason || input.reason.trim().length < 3) {
      throw new BankingError(
        "PO_REASON_REQUIRED",
        400,
        "Rejection reason must be at least 3 characters."
      );
    }
    nextStatus = "REJECTED";
    cancelOrRejectReason = input.reason.trim();
  } else {
    throw new BankingError(
      "PO_INVALID_DECISION",
      400,
      `Unsupported decision "${String(input.decision)}".`
    );
  }

  const nextPo: PurchaseOrderDoc = {
    ...po,
    status: nextStatus,
    approvedByUserId,
    approvedAtUtc,
    cancelOrRejectReason,
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  return {
    po: nextPo,
    commit: (writeTx: Transaction) => {
      writeTx.set(poRef, nextPo);
    },
  };
}

export async function cancelPurchaseOrderTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: CancelPurchaseOrderInput,
  dbOverride?: Firestore
): Promise<{ po: PurchaseOrderDoc; commit: (writeTx: Transaction) => void }> {
  const db = resolveDb(dbOverride);
  const poId = input.poId.trim().toUpperCase();

  // === PHASE 1: READS ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(poId);
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  // === PHASE 2: VALIDATION ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError(
      "PO_OFFICE_MISMATCH",
      422,
      `PO ${po.poId} belongs to ${po.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (
    input.expectedVersion !== undefined &&
    po.version !== input.expectedVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected PO version ${input.expectedVersion}, found ${po.version}.`
    );
  }
  if (!input.reason || input.reason.trim().length < 3) {
    throw new BankingError(
      "PO_REASON_REQUIRED",
      400,
      "Cancellation reason must be at least 3 characters."
    );
  }
  if (BigInt(po.receivedQtyMinor) > 0n) {
    throw new BankingError(
      "PO_ALREADY_HAS_RECEIPTS",
      422,
      `Cannot cancel PO ${po.poId}: ${po.receivedQtyMinor} minor units already received.`
    );
  }
  if (BigInt(po.settledAmountMinor) > 0n) {
    throw new BankingError(
      "PO_ALREADY_HAS_SETTLEMENTS",
      422,
      `Cannot cancel PO ${po.poId}: ${po.settledAmountMinor} minor units already settled.`
    );
  }
  if (
    po.status !== "DRAFT" &&
    po.status !== "PENDING_APPROVAL" &&
    po.status !== "APPROVED"
  ) {
    throw new BankingError(
      "PO_INVALID_STATE_TRANSITION",
      422,
      `Cannot cancel PO in status ${po.status}.`
    );
  }

  const nextPo: PurchaseOrderDoc = {
    ...po,
    status: "CANCELLED",
    cancelOrRejectReason: input.reason.trim(),
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  return {
    po: nextPo,
    commit: (writeTx: Transaction) => {
      writeTx.set(poRef, nextPo);
    },
  };
}

/**
 * PROCUREMENT_PO:RECEIVE_GOODS
 * Supports Full Receipt, Partial Receipt, and Rejected/Damaged Inspection.
 * All GL codes are resolved dynamically from PROC-STD (GOODS_IN_TRANSIT, SUPPLIER_PAYABLE, INVENTORY_ASSET).
 * On acceptedQty > 0: posts 4-leg balanced journal (DR GIT, CR AP, DR INV, CR GIT) inside prepareJournalEntryTx,
 * leaving GIT net 0n, INV +receiptCost, AP +receiptCost, with exact final-receipt remainder absorption.
 */
export async function receiveGoodsTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ReceiveGoodsInput,
  dbOverride?: Firestore
): Promise<{
  po: PurchaseOrderDoc;
  grn: GoodsReceiptNoteDoc;
  lot: InventoryLotDoc | null;
  journalId: string | null;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const poId = input.poId.trim().toUpperCase();

  // === PHASE 1: ALL READS FIRST ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(poId);
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  const lotId = buildInventoryLotId(
    po.officeId,
    po.warehouseId,
    po.sku,
    po.batchId
  );
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(lotId);
  const lotSnap = await tx.get(lotRef);
  const existingLot = lotSnap.exists
    ? (lotSnap.data() as InventoryLotDoc)
    : null;

  const acceptedQty = parseNonNegativeBigInt(
    input.acceptedQtyMinor,
    "GRN_ZERO_QTY",
    "acceptedQtyMinor"
  );
  const rejectedQty = parseNonNegativeBigInt(
    input.rejectedQtyMinor,
    "GRN_ZERO_QTY",
    "rejectedQtyMinor"
  );

  // === PHASE 2: VALIDATION & EXACT BIGINT COSTING ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError(
      "PO_OFFICE_MISMATCH",
      422,
      `PO ${po.poId} belongs to ${po.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (
    input.expectedPoVersion !== undefined &&
    po.version !== input.expectedPoVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected PO version ${input.expectedPoVersion}, found ${po.version}.`
    );
  }
  if (po.status !== "APPROVED" && po.status !== "PARTIALLY_RECEIVED") {
    throw new BankingError(
      "PO_INVALID_STATE_TRANSITION",
      422,
      `Cannot receive goods when PO status is ${po.status}.`
    );
  }
  if (acceptedQty + rejectedQty === 0n) {
    throw new BankingError(
      "GRN_ZERO_QTY",
      400,
      "acceptedQtyMinor and rejectedQtyMinor must be non-negative and sum > 0."
    );
  }
  if (
    rejectedQty > 0n &&
    (!input.rejectionReason || input.rejectionReason.trim().length < 3)
  ) {
    throw new BankingError(
      "GRN_REJECTION_REASON_REQUIRED",
      400,
      "rejectionReason (min 3 chars) is required when rejectedQtyMinor > 0."
    );
  }

  const orderedQty = BigInt(po.orderedQtyMinor);
  const prevReceivedQty = BigInt(po.receivedQtyMinor);
  const prevRejectedQty = BigInt(po.rejectedQtyMinor);
  const orderedTotalCost = BigInt(po.orderedTotalCostMinor);
  const prevReceivedCost = BigInt(po.receivedTotalCostMinor);

  const nextReceivedQty = prevReceivedQty + acceptedQty;
  if (nextReceivedQty > orderedQty) {
    throw new BankingError(
      "GRN_EXCEEDS_ORDERED_QTY",
      422,
      `Cumulative accepted qty ${nextReceivedQty} exceeds ordered qty ${orderedQty}.`
    );
  }

  // Exact BigInt cost allocation with final-receipt remainder absorption (ZERO ghost cents)
  let receiptCostMinor = 0n;
  if (acceptedQty > 0n) {
    if (nextReceivedQty === orderedQty) {
      receiptCostMinor = orderedTotalCost - prevReceivedCost;
    } else {
      receiptCostMinor = (orderedTotalCost * acceptedQty) / orderedQty;
    }
  }

  const grnId = input.grnId?.trim()
    ? input.grnId.trim().toUpperCase()
    : generateDeterministicId("GRN", ctx.idempotencyKey);
  const grnRef = epochColFromCtx(db, ctx, "goods_receipt_notes").doc(grnId);

  let preparedJournal: Awaited<ReturnType<typeof prepareJournalEntryTx>> | null =
    null;
  let nextLot: InventoryLotDoc | null = existingLot;

  if (acceptedQty > 0n) {
    if (existingLot && existingLot.sourceType !== "PROCUREMENT") {
      throw new BankingError(
        "INVENTORY_LOT_SOURCE_MISMATCH",
        422,
        `Lot ${lotId} has sourceType ${existingLot.sourceType}; cannot merge PROCUREMENT stock.`
      );
    }

    // Dynamic GL resolution via PROC-STD (zero hardcoded GL codes)
    const resolvedGls = await batchResolveProductGlsTx(
      tx,
      ctx,
      po.productCode,
      [
        { key: "GIT", role: "GOODS_IN_TRANSIT", options: { assetCode: "USD" } },
        { key: "AP", role: "SUPPLIER_PAYABLE", options: { assetCode: "USD" } },
        { key: "INV", role: "INVENTORY_ASSET", options: { assetCode: "USD" } },
      ],
      db
    );

    preparedJournal = await prepareJournalEntryTx(
      tx,
      ctx,
      {
        idempotencyKey: ctx.idempotencyKey
          ? `je:grn:${ctx.idempotencyKey}`
          : `je:grn:${grnId}`,
        officeId: po.officeId,
        effectiveDate: ctx.businessDate,
        sourceModule: "procurement",
        sourceEntityId: grnId,
        isManual: false,
        description: `GRN ${grnId} for PO ${po.poId} (${po.sku}, accepted=${acceptedQty} minor units)`,
        legs: [
          // Leg Pair 1: Record supplier liability & Goods-in-Transit clearing
          {
            glCode: resolvedGls.GIT.glCode,
            assetCode: "USD",
            side: "DEBIT",
            amountMinor: receiptCostMinor,
            memo: `GRN ${grnId} Goods-in-Transit receipt`,
          },
          {
            glCode: resolvedGls.AP.glCode,
            assetCode: "USD",
            side: "CREDIT",
            amountMinor: receiptCostMinor,
            memo: `GRN ${grnId} Supplier Payable (${po.supplierPartyId})`,
          },
          // Leg Pair 2: Clear Goods-in-Transit into Bank-Owned Warehouse Inventory
          {
            glCode: resolvedGls.INV.glCode,
            assetCode: "USD",
            side: "DEBIT",
            amountMinor: receiptCostMinor,
            memo: `GRN ${grnId} Capitalize bank-owned lot ${lotId}`,
          },
          {
            glCode: resolvedGls.GIT.glCode,
            assetCode: "USD",
            side: "CREDIT",
            amountMinor: receiptCostMinor,
            memo: `GRN ${grnId} Clear Goods-in-Transit`,
          },
        ],
      },
      db
    );

    const nextOwnedQty =
      (existingLot ? BigInt(existingLot.ownedQtyMinor) : 0n) + acceptedQty;
    const nextLotTotalCost =
      (existingLot ? BigInt(existingLot.totalCostMinor) : 0n) +
      receiptCostMinor;
    const nextWeightedAvg = (nextLotTotalCost * SPEC_UNIT_FACTOR) / nextOwnedQty;

    nextLot = {
      lotId,
      officeId: po.officeId,
      warehouseId: po.warehouseId,
      sku: po.sku,
      batchId: po.batchId,
      itemName: po.itemName,
      sourceType: "PROCUREMENT",
      sourceGlRole: "INVENTORY_ASSET",
      ownedQtyMinor: nextOwnedQty.toString(),
      reservedQtyMinor: existingLot ? existingLot.reservedQtyMinor : "0",
      totalCostMinor: nextLotTotalCost.toString(),
      weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
      status: "AVAILABLE",
      createdAtUtc: existingLot ? existingLot.createdAtUtc : ctx.nowIso,
      updatedAtUtc: ctx.nowIso,
      version: existingLot ? existingLot.version + 1 : 1,
    };
  }

  const nextStatus: PurchaseOrderStatus =
    nextReceivedQty === orderedQty
      ? "RECEIVED"
      : nextReceivedQty > 0n
        ? "PARTIALLY_RECEIVED"
        : po.status;

  const nextPo: PurchaseOrderDoc = {
    ...po,
    receivedQtyMinor: nextReceivedQty.toString(),
    rejectedQtyMinor: (prevRejectedQty + rejectedQty).toString(),
    receivedTotalCostMinor: (prevReceivedCost + receiptCostMinor).toString(),
    status: nextStatus,
    grnIds: [...po.grnIds, grnId],
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const grnDoc: GoodsReceiptNoteDoc = {
    grnId,
    poId: po.poId,
    officeId: po.officeId,
    warehouseId: po.warehouseId,
    lotId,
    sku: po.sku,
    batchId: po.batchId,
    acceptedQtyMinor: acceptedQty.toString(),
    rejectedQtyMinor: rejectedQty.toString(),
    rejectionReason: rejectedQty > 0n ? input.rejectionReason!.trim() : null,
    receiptCostMinor: receiptCostMinor.toString(),
    journalId: preparedJournal ? preparedJournal.entryId : null,
    reversed: false,
    reversalJournalId: null,
    receivedByUserId: ctx.actorId,
    receivedAtUtc: ctx.nowIso,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    po: nextPo,
    grn: grnDoc,
    lot: nextLot,
    journalId: preparedJournal ? preparedJournal.entryId : null,
    commit: (writeTx: Transaction) => {
      if (preparedJournal) {
        preparedJournal.commit(writeTx);
      }
      if (nextLot && acceptedQty > 0n) {
        writeTx.set(lotRef, nextLot);
      }
      writeTx.set(grnRef, grnDoc);
      writeTx.set(poRef, nextPo);
    },
  };
}

/**
 * PROCUREMENT_PO:SETTLE_SUPPLIER
 * Settles received supplier payable via CASH_VAULT or WIRE (dynamically resolved via PROC-STD).
 */
export async function settleSupplierTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: SettleSupplierInput,
  dbOverride?: Firestore
): Promise<{
  po: PurchaseOrderDoc;
  settlement: SupplierSettlementDoc;
  journalId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const poId = input.poId.trim().toUpperCase();

  // === PHASE 1: READS ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(poId);
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  const amountMinor = parsePositiveBigInt(
    input.amountMinor,
    "SETTLEMENT_INVALID_AMOUNT",
    "amountMinor"
  );

  // === PHASE 2: VALIDATION ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError(
      "PO_OFFICE_MISMATCH",
      422,
      `PO ${po.poId} belongs to ${po.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (
    input.expectedPoVersion !== undefined &&
    po.version !== input.expectedPoVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected PO version ${input.expectedPoVersion}, found ${po.version}.`
    );
  }
  if (po.status !== "PARTIALLY_RECEIVED" && po.status !== "RECEIVED") {
    throw new BankingError(
      "PO_INVALID_STATE_TRANSITION",
      422,
      `Cannot settle PO in status ${po.status}.`
    );
  }
  if (input.paymentType !== "CASH_VAULT" && input.paymentType !== "WIRE") {
    throw new BankingError(
      "SETTLEMENT_INVALID_CHANNEL",
      400,
      `Unsupported paymentType "${String(input.paymentType)}". Must be CASH_VAULT or WIRE.`
    );
  }

  const receivedTotalCost = BigInt(po.receivedTotalCostMinor);
  const prevSettled = BigInt(po.settledAmountMinor);
  const outstandingPayable = receivedTotalCost - prevSettled;

  if (amountMinor > outstandingPayable) {
    throw new BankingError(
      "SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE",
      422,
      `Requested settlement ${amountMinor} exceeds unsettled received payable ${outstandingPayable}.`
    );
  }

  // Dynamic GL resolution via PROC-STD (WIRE -> paymentTypeOverride 1140, CASH_VAULT -> base FUND_SOURCE 1110)
  const resolvedGls = await batchResolveProductGlsTx(
    tx,
    ctx,
    po.productCode,
    [
      { key: "AP", role: "SUPPLIER_PAYABLE", options: { assetCode: "USD" } },
      {
        key: "FUND",
        role: "FUND_SOURCE",
        options:
          input.paymentType === "WIRE"
            ? { paymentType: "WIRE", assetCode: "USD" }
            : { assetCode: "USD" },
      },
    ],
    db
  );

  const settlementId = input.settlementId?.trim()
    ? input.settlementId.trim().toUpperCase()
    : generateDeterministicId("SET", ctx.idempotencyKey);

  const preparedJournal = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      idempotencyKey: ctx.idempotencyKey
        ? `je:settle:${ctx.idempotencyKey}`
        : `je:settle:${settlementId}`,
      officeId: po.officeId,
      effectiveDate: ctx.businessDate,
      sourceModule: "procurement",
      sourceEntityId: settlementId,
      isManual: false,
      description: `Supplier settlement ${settlementId} for PO ${po.poId} via ${input.paymentType}`,
      legs: [
        {
          glCode: resolvedGls.AP.glCode,
          assetCode: "USD",
          side: "DEBIT",
          amountMinor,
          memo: `Settle Supplier Payable (${po.supplierPartyId})`,
        },
        {
          glCode: resolvedGls.FUND.glCode,
          assetCode: "USD",
          side: "CREDIT",
          amountMinor,
          memo: `Disburse ${input.paymentType} funding for PO ${po.poId}`,
        },
      ],
    },
    db
  );

  const nextSettled = prevSettled + amountMinor;
  const nextStatus: PurchaseOrderStatus =
    po.status === "RECEIVED" && nextSettled === receivedTotalCost
      ? "SETTLED"
      : po.status;

  const nextPo: PurchaseOrderDoc = {
    ...po,
    settledAmountMinor: nextSettled.toString(),
    status: nextStatus,
    settlementIds: [...po.settlementIds, settlementId],
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const settlementDoc: SupplierSettlementDoc = {
    settlementId,
    poId: po.poId,
    officeId: po.officeId,
    supplierPartyId: po.supplierPartyId,
    paymentType: input.paymentType,
    amountMinor: amountMinor.toString(),
    journalId: preparedJournal.entryId,
    reversed: false,
    reversalJournalId: null,
    settledByUserId: ctx.actorId,
    settledAtUtc: ctx.nowIso,
  };

  const settlementRef = epochColFromCtx(
    db,
    ctx,
    "supplier_settlements"
  ).doc(settlementId);

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    po: nextPo,
    settlement: settlementDoc,
    journalId: preparedJournal.entryId,
    commit: (writeTx: Transaction) => {
      preparedJournal.commit(writeTx);
      writeTx.set(settlementRef, settlementDoc);
      writeTx.set(poRef, nextPo);
    },
  };
}

export async function reverseSettlementTx(
  tx: Transaction,
  ctx: ExecutionContext,
  settlementId: string,
  reason: string,
  dbOverride?: Firestore
): Promise<{
  po: PurchaseOrderDoc;
  reversalJournalId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const normalizedId = settlementId.trim().toUpperCase();
  const settlementRef = epochColFromCtx(
    db,
    ctx,
    "supplier_settlements"
  ).doc(normalizedId);
  const settlementSnap = await tx.get(settlementRef);

  if (!settlementSnap.exists) {
    throw new BankingError(
      "SETTLEMENT_NOT_FOUND",
      404,
      `Settlement ${normalizedId} not found.`
    );
  }
  const settlement = settlementSnap.data() as SupplierSettlementDoc;
  if (settlement.reversed) {
    throw new BankingError(
      "SETTLEMENT_ALREADY_REVERSED",
      422,
      `Settlement ${normalizedId} is already reversed.`
    );
  }

  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(
    settlement.poId
  );
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${settlement.poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  const preparedReversal = await prepareReverseJournalEntryTx(
    tx,
    ctx,
    {
      originalEntryId: settlement.journalId,
      idempotencyKey: ctx.idempotencyKey
        ? `je:settle-rev:${ctx.idempotencyKey}`
        : `je:settle-rev:${normalizedId}`,
      reason,
      reversalDate: ctx.businessDate,
    },
    db
  );

  const nextSettled =
    BigInt(po.settledAmountMinor) - BigInt(settlement.amountMinor);
  const nextStatus: PurchaseOrderStatus =
    po.status === "SETTLED" ? "RECEIVED" : po.status;

  const nextPo: PurchaseOrderDoc = {
    ...po,
    settledAmountMinor: nextSettled.toString(),
    status: nextStatus,
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const nextSettlement: SupplierSettlementDoc = {
    ...settlement,
    reversed: true,
    reversalJournalId: preparedReversal.reversalEntryId,
  };

  return {
    po: nextPo,
    reversalJournalId: preparedReversal.reversalEntryId,
    commit: (writeTx: Transaction) => {
      preparedReversal.commit(writeTx);
      writeTx.set(settlementRef, nextSettlement);
      writeTx.set(poRef, nextPo);
    },
  };
}

export async function reverseGrnTx(
  tx: Transaction,
  ctx: ExecutionContext,
  grnId: string,
  reason: string,
  dbOverride?: Firestore
): Promise<{
  po: PurchaseOrderDoc;
  lot: InventoryLotDoc | null;
  reversalJournalId: string | null;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const normalizedId = grnId.trim().toUpperCase();
  const grnRef = epochColFromCtx(db, ctx, "goods_receipt_notes").doc(
    normalizedId
  );
  const grnSnap = await tx.get(grnRef);

  if (!grnSnap.exists) {
    throw new BankingError("GRN_NOT_FOUND", 404, `GRN ${normalizedId} not found.`);
  }
  const grn = grnSnap.data() as GoodsReceiptNoteDoc;
  if (grn.reversed) {
    throw new BankingError(
      "GRN_ALREADY_REVERSED",
      422,
      `GRN ${normalizedId} is already reversed.`
    );
  }

  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(grn.poId);
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(grn.lotId);
  const [poSnap, lotSnap] = await tx.getAll(poRef, lotRef);
  if (!poSnap.exists) {
    throw new BankingError(
      "PO_NOT_FOUND",
      404,
      `Purchase Order ${grn.poId} not found.`
    );
  }
  const po = poSnap.data() as PurchaseOrderDoc;
  const lot = lotSnap.exists ? (lotSnap.data() as InventoryLotDoc) : null;

  const acceptedQty = BigInt(grn.acceptedQtyMinor);
  const receiptCost = BigInt(grn.receiptCostMinor);

  // Guard 1: Verify received stock has NOT already been consumed or reserved
  if (acceptedQty > 0n) {
    const availableQty = lot
      ? BigInt(lot.ownedQtyMinor) - BigInt(lot.reservedQtyMinor)
      : 0n;
    if (availableQty < acceptedQty) {
      throw new BankingError(
        "GRN_REVERSAL_INVENTORY_ALREADY_CONSUMED",
        422,
        `Cannot reverse GRN ${normalizedId}: available lot qty ${availableQty} < accepted qty ${acceptedQty}.`
      );
    }
  }

  // Guard 2: Verify reversing receiptCost does not leave settledAmount > remaining receivedTotalCost
  const remainingReceivedCost = BigInt(po.receivedTotalCostMinor) - receiptCost;
  if (BigInt(po.settledAmountMinor) > remainingReceivedCost) {
    throw new BankingError(
      "GRN_REVERSAL_EXCEEDS_UNSETTLED_PAYABLE",
      422,
      `Cannot reverse GRN ${normalizedId}: settled amount ${po.settledAmountMinor} exceeds remaining received payable ${remainingReceivedCost}. Reverse settlement first.`
    );
  }

  const preparedReversal = grn.journalId
    ? await prepareReverseJournalEntryTx(
        tx,
        ctx,
        {
          originalEntryId: grn.journalId,
          idempotencyKey: ctx.idempotencyKey
            ? `je:grn-rev:${ctx.idempotencyKey}`
            : `je:grn-rev:${normalizedId}`,
          reason,
          reversalDate: ctx.businessDate,
        },
        db
      )
    : null;

  const nextReceivedQty = BigInt(po.receivedQtyMinor) - acceptedQty;
  const nextRejectedQty =
    BigInt(po.rejectedQtyMinor) - BigInt(grn.rejectedQtyMinor);
  const nextPoStatus: PurchaseOrderStatus =
    nextReceivedQty === 0n ? "APPROVED" : "PARTIALLY_RECEIVED";

  let nextLot: InventoryLotDoc | null = null;
  if (lot && acceptedQty > 0n) {
    const nextOwned = BigInt(lot.ownedQtyMinor) - acceptedQty;
    const nextCost = BigInt(lot.totalCostMinor) - receiptCost;
    nextLot = {
      ...lot,
      ownedQtyMinor: nextOwned.toString(),
      totalCostMinor: nextCost.toString(),
      weightedAvgUnitCostMinor:
        nextOwned > 0n
          ? ((nextCost * SPEC_UNIT_FACTOR) / nextOwned).toString()
          : "0",
      status: nextOwned === 0n ? "DEPLETED" : "AVAILABLE",
      updatedAtUtc: ctx.nowIso,
      version: lot.version + 1,
    };
  }

  const nextPo: PurchaseOrderDoc = {
    ...po,
    receivedQtyMinor: nextReceivedQty.toString(),
    rejectedQtyMinor: nextRejectedQty.toString(),
    receivedTotalCostMinor: remainingReceivedCost.toString(),
    status: nextPoStatus,
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const nextGrn: GoodsReceiptNoteDoc = {
    ...grn,
    reversed: true,
    reversalJournalId: preparedReversal
      ? preparedReversal.reversalEntryId
      : null,
  };

  return {
    po: nextPo,
    lot: nextLot,
    reversalJournalId: preparedReversal
      ? preparedReversal.reversalEntryId
      : null,
    commit: (writeTx: Transaction) => {
      if (preparedReversal) preparedReversal.commit(writeTx);
      if (nextLot) writeTx.set(lotRef, nextLot);
      writeTx.set(grnRef, nextGrn);
      writeTx.set(poRef, nextPo);
    },
  };
}

export async function listPurchaseOrders(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<PurchaseOrderDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "purchase_orders").get();
  const docs = snap.docs.map((d) => d.data() as PurchaseOrderDoc);
  return docs.sort((a, b) => {
    const t = b.createdAtUtc.localeCompare(a.createdAtUtc);
    if (t !== 0) return t;
    return a.poId.localeCompare(b.poId);
  });
}

export async function listGoodsReceiptNotes(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<GoodsReceiptNoteDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "goods_receipt_notes").get();
  const docs = snap.docs.map((d) => d.data() as GoodsReceiptNoteDoc);
  return docs.sort((a, b) => b.receivedAtUtc.localeCompare(a.receivedAtUtc));
}

export async function listSupplierSettlements(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<SupplierSettlementDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "supplier_settlements").get();
  const docs = snap.docs.map((d) => d.data() as SupplierSettlementDoc);
  return docs.sort((a, b) => b.settledAtUtc.localeCompare(a.settledAtUtc));
}
