import "server-only";
import type { Transaction } from "firebase-admin/firestore";

export type PurchaseOrderStatus =
  | "DRAFT"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "PARTIALLY_RECEIVED"
  | "RECEIVED"
  | "SETTLED"
  | "REJECTED"
  | "CANCELLED";

export type InventorySourceType = "PROCUREMENT" | "SALAM_DELIVERY";

export type InventorySourceGlRole = "INVENTORY_ASSET" | "SALAM_INVENTORY";

export type InventoryLotStatus = "AVAILABLE" | "DEPLETED" | "QUARANTINED";

export type SupplierSettlementChannel = "CASH_VAULT" | "WIRE";

export interface PurchaseOrderDoc {
  poId: string;
  officeId: string;
  productCode: "PROC-STD";
  supplierPartyId: string;
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  orderedQtyMinor: string; // SPEC_UNIT scale 3 (1000n = 1.000 unit)
  receivedQtyMinor: string; // SPEC_UNIT scale 3
  rejectedQtyMinor: string; // SPEC_UNIT scale 3 (audit-only damaged count)
  unitCostMinor: string; // USD scale 2 per 1.000 unit
  orderedTotalCostMinor: string; // USD scale 2
  receivedTotalCostMinor: string; // USD scale 2
  settledAmountMinor: string; // USD scale 2
  status: PurchaseOrderStatus;
  grnIds: string[];
  settlementIds: string[];
  createdByUserId: string;
  approvedByUserId: string | null;
  approvedAtUtc: string | null;
  cancelOrRejectReason: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface GoodsReceiptNoteDoc {
  grnId: string;
  poId: string;
  officeId: string;
  warehouseId: string;
  lotId: string;
  sku: string;
  batchId: string;
  acceptedQtyMinor: string; // SPEC_UNIT scale 3
  rejectedQtyMinor: string; // SPEC_UNIT scale 3
  rejectionReason: string | null;
  receiptCostMinor: string; // USD scale 2
  journalId: string | null;
  reversed: boolean;
  reversalJournalId: string | null;
  receivedByUserId: string;
  receivedAtUtc: string;
}

export interface SupplierSettlementDoc {
  settlementId: string;
  poId: string;
  officeId: string;
  supplierPartyId: string;
  paymentType: SupplierSettlementChannel;
  amountMinor: string; // USD scale 2
  journalId: string;
  reversed: boolean;
  reversalJournalId: string | null;
  settledByUserId: string;
  settledAtUtc: string;
}

export interface InventoryLotDoc {
  lotId: string; // `${officeId}__${warehouseId}__${sku}__${batchId}`
  officeId: string;
  warehouseId: string;
  sku: string;
  batchId: string;
  itemName: string;
  sourceType: InventorySourceType;
  sourceGlRole: InventorySourceGlRole;
  ownedQtyMinor: string; // SPEC_UNIT scale 3
  reservedQtyMinor: string; // SPEC_UNIT scale 3
  totalCostMinor: string; // USD scale 2
  weightedAvgUnitCostMinor: string; // USD scale 2 per 1.000 unit
  status: InventoryLotStatus;
  sourceContractId?: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface CreatePurchaseOrderInput {
  poId?: string;
  supplierPartyId: string;
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  orderedQtyMinor: string;
  unitCostMinor?: string;
  orderedTotalCostMinor: string;
  submitForApproval?: boolean;
}

export interface ApprovePurchaseOrderInput {
  poId: string;
  decision: "SUBMIT" | "APPROVE" | "REJECT";
  reason?: string;
  requireFourEyes?: boolean;
  expectedVersion?: number;
}

export interface CancelPurchaseOrderInput {
  poId: string;
  reason: string;
  expectedVersion?: number;
}

export interface ReceiveGoodsInput {
  grnId?: string;
  poId: string;
  acceptedQtyMinor: string;
  rejectedQtyMinor: string;
  rejectionReason?: string;
  expectedPoVersion?: number;
}

export interface SettleSupplierInput {
  settlementId?: string;
  poId: string;
  amountMinor: string;
  paymentType: SupplierSettlementChannel;
  expectedPoVersion?: number;
}

export interface ConsumeOwnedInventoryInput {
  lotId: string;
  qtyMinor: bigint; // SPEC_UNIT scale 3
}

export interface PreparedConsumeInventory {
  lot: InventoryLotDoc;
  costMinor: bigint; // USD scale 2 (final unit absorbs exact remaining totalCostMinor)
  sourceGlRole: InventorySourceGlRole;
  commit: (tx: Transaction) => void;
}

export interface ReceiveSalamInventoryInput {
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  qtyMinor: bigint; // SPEC_UNIT scale 3
  costMinor: bigint; // USD scale 2
  sourceContractId?: string;
}

export interface PreparedReceiveSalamInventory {
  lotId: string;
  lot: InventoryLotDoc;
  commit: (tx: Transaction) => void;
}
