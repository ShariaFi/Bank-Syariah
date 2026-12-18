import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { epochColFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import type {
  ConsumeOwnedInventoryInput,
  InventoryLotDoc,
  InventoryLotStatus,
  PreparedConsumeInventory,
  PreparedReceiveSalamInventory,
  ReceiveSalamInventoryInput,
} from "./types";

const SPEC_UNIT_FACTOR = 1000n; // SPEC_UNIT scale 3: 1000n === 1.000 unit

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

export function buildInventoryLotId(
  officeId: string,
  warehouseId: string,
  sku: string,
  batchId: string
): string {
  return `${officeId.trim().toUpperCase()}__${warehouseId.trim().toUpperCase()}__${sku.trim().toUpperCase()}__${batchId.trim().toUpperCase()}`;
}

/**
 * Composable Phase-1/Phase-2 inventory consumption hook for Murabaha & Salam Spot Sales.
 * ZERO writes in prepare phase; caller invokes returned commit(tx) in Phase 3.
 * Exact BigInt costing invariant: when consuming the final remaining ownedQtyMinor,
 * costMinor equals the exact remaining totalCostMinor (ZERO ghost cents).
 */
export async function prepareConsumeOwnedInventoryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ConsumeOwnedInventoryInput,
  dbOverride?: Firestore
): Promise<PreparedConsumeInventory> {
  if (input.qtyMinor <= 0n) {
    throw new BankingError(
      "INVENTORY_INVALID_DELTA",
      400,
      "Consumption qtyMinor must be strictly positive."
    );
  }

  const db = resolveDb(dbOverride);
  const lotId = input.lotId.trim();
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(lotId);
  const lotSnap = await tx.get(lotRef);

  if (!lotSnap.exists) {
    throw new BankingError(
      "INVENTORY_LOT_NOT_FOUND",
      422,
      `Inventory lot ${lotId} does not exist.`
    );
  }

  const lot = lotSnap.data() as InventoryLotDoc;
  if (lot.officeId !== ctx.officeId) {
    throw new BankingError(
      "INVENTORY_LOT_OFFICE_MISMATCH",
      422,
      `Lot ${lot.lotId} belongs to office ${lot.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (lot.status !== "AVAILABLE") {
    throw new BankingError(
      "INVENTORY_LOT_NOT_AVAILABLE",
      422,
      `Lot ${lot.lotId} status is ${lot.status}; must be AVAILABLE.`
    );
  }

  const ownedQty = BigInt(lot.ownedQtyMinor);
  const reservedQty = BigInt(lot.reservedQtyMinor);
  const availableQty = ownedQty - reservedQty;
  const totalCost = BigInt(lot.totalCostMinor);

  if (input.qtyMinor > availableQty) {
    throw new BankingError(
      "INVENTORY_INSUFFICIENT_OWNED_QTY",
      422,
      `Requested qty ${input.qtyMinor} exceeds available unreserved bank-owned qty ${availableQty} on lot ${lot.lotId}.`
    );
  }

  // Exact BigInt carrying-cost calculation with final-unit remainder absorption
  const costMinor: bigint =
    input.qtyMinor === ownedQty
      ? totalCost
      : (totalCost * input.qtyMinor) / ownedQty;

  const nextOwnedQty = ownedQty - input.qtyMinor;
  const nextTotalCost = totalCost - costMinor;
  const nextWeightedAvg =
    nextOwnedQty > 0n ? (nextTotalCost * SPEC_UNIT_FACTOR) / nextOwnedQty : 0n;
  const nextStatus: InventoryLotStatus =
    nextOwnedQty === 0n ? "DEPLETED" : "AVAILABLE";

  const nextLot: InventoryLotDoc = {
    ...lot,
    ownedQtyMinor: nextOwnedQty.toString(),
    totalCostMinor: nextTotalCost.toString(),
    weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
    status: nextStatus,
    updatedAtUtc: ctx.nowIso,
    version: lot.version + 1,
  };

  return {
    lot: nextLot,
    costMinor,
    sourceGlRole: lot.sourceGlRole,
    commit: (writeTx: Transaction) => {
      writeTx.set(lotRef, nextLot);
    },
  };
}

/**
 * Composable Phase-1/Phase-2 inventory capitalization hook for Salam commodity delivery.
 * Capitalizes delivered physical commodity into SALAM_INVENTORY (dynamically resolved GL role).
 */
export async function prepareReceiveSalamInventoryTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ReceiveSalamInventoryInput,
  dbOverride?: Firestore
): Promise<PreparedReceiveSalamInventory> {
  if (input.qtyMinor <= 0n || input.costMinor <= 0n) {
    throw new BankingError(
      "INVENTORY_INVALID_DELTA",
      400,
      "Salam delivery qtyMinor and costMinor must both be strictly positive."
    );
  }

  const db = resolveDb(dbOverride);
  const sku = input.sku.trim().toUpperCase();
  const batchId = input.batchId.trim().toUpperCase();
  const warehouseId = input.warehouseId.trim().toUpperCase();
  const itemName = input.itemName.trim();

  if (!sku || !batchId || !warehouseId || !itemName) {
    throw new BankingError(
      "INVENTORY_INVALID_DELTA",
      400,
      "Salam delivery requires non-empty sku, batchId, warehouseId, and itemName."
    );
  }

  const lotId = buildInventoryLotId(ctx.officeId, warehouseId, sku, batchId);
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(lotId);
  const lotSnap = await tx.get(lotRef);
  const existing = lotSnap.exists ? (lotSnap.data() as InventoryLotDoc) : null;

  if (existing && existing.sourceType !== "SALAM_DELIVERY") {
    throw new BankingError(
      "INVENTORY_LOT_SOURCE_MISMATCH",
      422,
      `Lot ${lotId} is ${existing.sourceType}; cannot capitalize SALAM_DELIVERY into a procurement lot.`
    );
  }

  const nextOwnedQty =
    (existing ? BigInt(existing.ownedQtyMinor) : 0n) + input.qtyMinor;
  const nextTotalCost =
    (existing ? BigInt(existing.totalCostMinor) : 0n) + input.costMinor;
  const nextWeightedAvg = (nextTotalCost * SPEC_UNIT_FACTOR) / nextOwnedQty;

  const nextLot: InventoryLotDoc = {
    lotId,
    officeId: ctx.officeId,
    warehouseId,
    sku,
    batchId,
    itemName,
    sourceType: "SALAM_DELIVERY",
    sourceGlRole: "SALAM_INVENTORY",
    ownedQtyMinor: nextOwnedQty.toString(),
    reservedQtyMinor: existing ? existing.reservedQtyMinor : "0",
    totalCostMinor: nextTotalCost.toString(),
    weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
    status: "AVAILABLE",
    sourceContractId: input.sourceContractId ?? existing?.sourceContractId ?? null,
    createdAtUtc: existing ? existing.createdAtUtc : ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: existing ? existing.version + 1 : 1,
  };

  return {
    lotId,
    lot: nextLot,
    commit: (writeTx: Transaction) => {
      writeTx.set(lotRef, nextLot);
    },
  };
}

export async function listInventoryLots(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<InventoryLotDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "inventory_lots").get();
  const docs = snap.docs.map((d) => d.data() as InventoryLotDoc);
  return docs.sort((a, b) => {
    const t = b.updatedAtUtc.localeCompare(a.updatedAtUtc);
    if (t !== 0) return t;
    return a.lotId.localeCompare(b.lotId);
  });
}
