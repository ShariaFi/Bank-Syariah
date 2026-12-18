"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext, type ExecutionContext } from "@/lib/context";
import {
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import { parseMinor, serializeBigInts } from "@/lib/money";
import { loadProductGlMappingTx } from "@/modules/accounting/product-gl.service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import type { GlBalanceDoc } from "@/modules/ledger/types";
import { listParties } from "@/modules/parties/party-service";
import { listInventoryLots } from "@/modules/procurement/inventory-service";
import {
  listGoodsReceiptNotes,
  listPurchaseOrders,
  listSupplierSettlements,
} from "@/modules/procurement/procurement-service";
import type {
  ApprovePurchaseOrderInput,
  CancelPurchaseOrderInput,
  CreatePurchaseOrderInput,
  GoodsReceiptNoteDoc,
  InventoryLotDoc,
  PurchaseOrderDoc,
  ReceiveGoodsInput,
  SettleSupplierInput,
  SupplierSettlementChannel,
  SupplierSettlementDoc,
} from "@/modules/procurement/types";

type ActionResult<T> = { ok: true; data: T } | SerializedBankingError;

export interface ProcurementControlBalances {
  inventoryGlCode: string;
  inventoryBalanceMinor: string;
  gitGlCode: string;
  gitBalanceMinor: string;
  payableGlCode: string;
  payableBalanceMinor: string;
  wireGlCode: string;
  wireBalanceMinor: string;
  vaultGlCode: string;
  vaultBalanceMinor: string;
}

export async function loadProcurementControlBalances(
  ctx: ExecutionContext
): Promise<ProcurementControlBalances> {
  const { db } = getFirebaseAdmin();
  let inventoryGlCode = "1410";
  let gitGlCode = "1430";
  let payableGlCode = "2210";
  let wireGlCode = "1140";
  let vaultGlCode = "1110";

  try {
    const procMapping = await loadProductGlMappingTx(null, ctx, "PROC-STD", db);
    inventoryGlCode = procMapping.roleBindings.INVENTORY_ASSET ?? inventoryGlCode;
    gitGlCode = procMapping.roleBindings.GOODS_IN_TRANSIT ?? gitGlCode;
    payableGlCode = procMapping.roleBindings.SUPPLIER_PAYABLE ?? payableGlCode;
    vaultGlCode = procMapping.roleBindings.FUND_SOURCE ?? vaultGlCode;
    wireGlCode = procMapping.paymentTypeOverrides.WIRE ?? wireGlCode;
  } catch {
    // Fallback labels if PROC-STD has not yet been seeded
  }

  const glCodes = [
    inventoryGlCode,
    gitGlCode,
    payableGlCode,
    wireGlCode,
    vaultGlCode,
  ];
  const balancesCol = epochColFromCtx(db, ctx, "gl_balances");
  const snaps = await db.getAll(
    ...glCodes.map((code) => balancesCol.doc(`${ctx.officeId}__${code}__USD`))
  );

  const readBal = (idx: number): string => {
    const snap = snaps[idx];
    if (!snap.exists) return "0";
    const doc = snap.data() as GlBalanceDoc;
    return doc.netBalanceMinor ?? "0";
  };

  return {
    inventoryGlCode,
    inventoryBalanceMinor: readBal(0),
    gitGlCode,
    gitBalanceMinor: readBal(1),
    payableGlCode,
    payableBalanceMinor: readBal(2),
    wireGlCode,
    wireBalanceMinor: readBal(3),
    vaultGlCode,
    vaultBalanceMinor: readBal(4),
  };
}

export async function loadProcurementWorkbenchState(ctx: ExecutionContext) {
  const [purchaseOrders, grns, settlements, lots, parties, controlBalances] =
    await Promise.all([
      listPurchaseOrders(ctx),
      listGoodsReceiptNotes(ctx),
      listSupplierSettlements(ctx),
      listInventoryLots(ctx),
      listParties(ctx),
      loadProcurementControlBalances(ctx),
    ]);

  const verifiedSuppliers = parties
    .filter(
      (p) =>
        p.partyType === "SUPPLIER" &&
        p.kycStatus === "ACTIVE" &&
        p.supplierProfile?.verificationStatus === "VERIFIED"
    )
    .map((s) => ({
      partyId: s.partyId,
      legalName: s.legalName,
      officeId: s.officeId,
      tradeLicenseRef: s.supplierProfile?.tradeLicenseRef ?? "",
      categories: s.supplierProfile?.allowedCommodityCategories ?? [],
    }));

  return serializeBigInts({
    tenantId: ctx.tenantId,
    epochId: ctx.epochId,
    officeId: ctx.officeId,
    actorId: ctx.actorId,
    role: ctx.role,
    businessDate: ctx.businessDate,
    dayStatus: ctx.dayStatus,
    purchaseOrders,
    grns,
    settlements,
    lots,
    verifiedSuppliers,
    controlBalances,
  });
}

export async function getProcurementWorkbenchDataAction(): Promise<
  ActionResult<Record<string, unknown>>
> {
  try {
    const ctx = await getExecutionContext();
    const state = await loadProcurementWorkbenchState(ctx);
    return { ok: true, data: state as Record<string, unknown> };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createPurchaseOrderAction(input: {
  poId?: string;
  supplierPartyId: string;
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  orderedQtyUnits: string;
  unitCostUsd: string;
  orderedTotalCostUsd?: string;
  submitForApproval?: boolean;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    po?: PurchaseOrderDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const orderedQtyMinor = parseMinor(input.orderedQtyUnits, "SPEC_UNIT");
    const unitCostMinor = parseMinor(input.unitCostUsd, "USD");
    const totalCostMinor =
      input.orderedTotalCostUsd && input.orderedTotalCostUsd.trim().length > 0
        ? parseMinor(input.orderedTotalCostUsd, "USD")
        : (orderedQtyMinor * unitCostMinor) / 1000n;

    const payload: CreatePurchaseOrderInput = {
      poId: input.poId?.trim() || undefined,
      supplierPartyId: input.supplierPartyId.trim(),
      sku: input.sku.trim().toUpperCase(),
      batchId: input.batchId.trim().toUpperCase(),
      itemName: input.itemName.trim(),
      warehouseId: input.warehouseId.trim().toUpperCase(),
      orderedQtyMinor: orderedQtyMinor.toString(),
      unitCostMinor: unitCostMinor.toString(),
      orderedTotalCostMinor: totalCostMinor.toString(),
      submitForApproval: input.submitForApproval ?? true,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `PO-CREATE-${payload.poId ?? payload.sku}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      CreatePurchaseOrderInput,
      PurchaseOrderDoc
    >(ctx, "PROCUREMENT_PO:CREATE", payload, { idempotencyKey: key });

    revalidatePath("/apps/procurement");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        po: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function approvePurchaseOrderAction(input: {
  poId: string;
  decision: "SUBMIT" | "APPROVE" | "REJECT";
  reason?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    po?: PurchaseOrderDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const payload: ApprovePurchaseOrderInput = {
      poId: input.poId.trim().toUpperCase(),
      decision: input.decision,
      reason: input.reason?.trim() || undefined,
      expectedVersion: input.expectedVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `PO-${payload.decision}-${payload.poId}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      ApprovePurchaseOrderInput,
      PurchaseOrderDoc
    >(ctx, "PROCUREMENT_PO:APPROVE", payload, {
      idempotencyKey: key,
      expectedVersion: payload.expectedVersion,
    });

    revalidatePath("/apps/procurement");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        po: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function cancelPurchaseOrderAction(input: {
  poId: string;
  reason: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    po?: PurchaseOrderDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const payload: CancelPurchaseOrderInput = {
      poId: input.poId.trim().toUpperCase(),
      reason: input.reason.trim(),
      expectedVersion: input.expectedVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `PO-CANCEL-${payload.poId}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      CancelPurchaseOrderInput,
      PurchaseOrderDoc
    >(ctx, "PROCUREMENT_PO:CANCEL", payload, {
      idempotencyKey: key,
      expectedVersion: payload.expectedVersion,
    });

    revalidatePath("/apps/procurement");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        po: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function receiveGoodsAction(input: {
  grnId?: string;
  poId: string;
  acceptedQtyUnits: string;
  rejectedQtyUnits: string;
  rejectionReason?: string;
  expectedPoVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    po?: PurchaseOrderDoc;
    grn?: GoodsReceiptNoteDoc;
    lot?: InventoryLotDoc | null;
    journalId?: string | null;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const acceptedQtyMinor = parseMinor(
      input.acceptedQtyUnits.trim() || "0",
      "SPEC_UNIT"
    );
    const rejectedQtyMinor = parseMinor(
      input.rejectedQtyUnits.trim() || "0",
      "SPEC_UNIT"
    );

    const payload: ReceiveGoodsInput = {
      grnId: input.grnId?.trim() || undefined,
      poId: input.poId.trim().toUpperCase(),
      acceptedQtyMinor: acceptedQtyMinor.toString(),
      rejectedQtyMinor: rejectedQtyMinor.toString(),
      rejectionReason: input.rejectionReason?.trim() || undefined,
      expectedPoVersion: input.expectedPoVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `GRN-${payload.poId}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      ReceiveGoodsInput,
      {
        po: PurchaseOrderDoc;
        grn: GoodsReceiptNoteDoc;
        lot: InventoryLotDoc | null;
        journalId: string | null;
      }
    >(ctx, "PROCUREMENT_PO:RECEIVE_GOODS", payload, {
      idempotencyKey: key,
      expectedVersion: payload.expectedPoVersion,
    });

    revalidatePath("/apps/procurement");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        po: dispatched.result?.po,
        grn: dispatched.result?.grn,
        lot: dispatched.result?.lot,
        journalId: dispatched.result?.journalId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function settleSupplierAction(input: {
  settlementId?: string;
  poId: string;
  amountUsd: string;
  paymentType: SupplierSettlementChannel;
  expectedPoVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    po?: PurchaseOrderDoc;
    settlement?: SupplierSettlementDoc;
    journalId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountUsd, "USD");

    const payload: SettleSupplierInput = {
      settlementId: input.settlementId?.trim() || undefined,
      poId: input.poId.trim().toUpperCase(),
      amountMinor: amountMinor.toString(),
      paymentType: input.paymentType,
      expectedPoVersion: input.expectedPoVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `SET-${payload.poId}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      SettleSupplierInput,
      {
        po: PurchaseOrderDoc;
        settlement: SupplierSettlementDoc;
        journalId: string;
      }
    >(ctx, "PROCUREMENT_PO:SETTLE_SUPPLIER", payload, {
      idempotencyKey: key,
      amountMinor,
      expectedVersion: payload.expectedPoVersion,
    });

    revalidatePath("/apps/procurement");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        po: dispatched.result?.po,
        settlement: dispatched.result?.settlement,
        journalId: dispatched.result?.journalId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}
