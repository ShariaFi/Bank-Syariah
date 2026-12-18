import "server-only";

export type SalamProductCode = "SLM-AGRI-01";
export type SalamRole = "BANK_AS_BUYER" | "BANK_AS_SELLER_PARALLEL";
export type SalamPaymentType = "CASH" | "WIRE" | "DEPOSIT_AUTO";
export type SalamDeliveryMode = "PARTIAL" | "FINAL";
export type SalamDefaultResolutionMode =
  | "EXTEND_MATURITY"
  | "CANCEL_AND_REFUND"
  | "WRITE_OFF_DEFAULT";

export type SalamContractStatus =
  | "ACTIVE"
  | "PARTIALLY_DELIVERED"
  | "FULFILLED"
  | "EXTENDED"
  | "DEFAULTED"
  | "CANCELLED_REFUNDED"
  | "WRITTEN_OFF";

export interface SalamContractDoc {
  contractId: string;
  contractNumber: string;
  contractType: "SALAM";
  salamRole: SalamRole;
  productCode: SalamProductCode;
  officeId: string;
  officeHierarchy: string;
  sellerPartyId: string;
  buyerPartyId: string;
  parallelSourceContractId: string | null;
  sku: string;
  itemName: string;
  commodityGradeSpec: string;
  warehouseId: string;
  assetCode: "USD";
  specAssetCode: "SPEC_UNIT";
  paymentType: SalamPaymentType;
  sellerDepositAccountId: string | null;
  totalAdvanceMinor: string;
  settledAdvanceMinor: string;
  refundedAdvanceMinor: string;
  /** Maintained for unified exposure aggregation (outstanding = total - settled - refunded). */
  outstandingAdvanceMinor: string;
  contractedQtyMinor: string;
  deliveredQtyMinor: string;
  cancelledQtyMinor: string;
  impliedUnitCostMinor: string;
  originationDate: string;
  maturityDate: string;
  originalMaturityDate: string;
  extensionCount: number;
  status: SalamContractStatus;
  advanceJournalId: string;
  deliveryCount: number;
  lastDeliveryDate: string | null;
  defaultMarkedDate: string | null;
  defaultReason: string | null;
  writtenOffAdvanceMinor: string;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface SalamDeliveryDoc {
  deliveryId: string;
  contractId: string;
  officeId: string;
  seqNo: number;
  deliveryMode: SalamDeliveryMode;
  businessDate: string;
  sku: string;
  itemName: string;
  warehouseId: string;
  batchId: string;
  lotId: string;
  deliveredQtyMinor: string;
  costTransferMinor: string;
  remainingQtyAfterMinor: string;
  remainingAdvanceAfterMinor: string;
  qualityInspectionRef: string;
  journalEntryId: string;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
}

export interface SalamSpotSaleDoc {
  saleId: string;
  officeId: string;
  lotId: string;
  sku: string;
  itemName: string;
  buyerPartyId: string;
  soldQtyMinor: string;
  carryingCostMinor: string;
  saleProceedsMinor: string;
  gainOrLossMinor: string;
  paymentType: SalamPaymentType;
  buyerDepositAccountId: string | null;
  businessDate: string;
  journalEntryId: string;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
}

export interface ExecuteSalamAdvanceInput {
  contractId?: string;
  salamRole?: SalamRole;
  sellerPartyId: string;
  buyerPartyId?: string;
  parallelSourceContractId?: string;
  sku: string;
  itemName: string;
  commodityGradeSpec: string;
  warehouseId: string;
  totalAdvanceMinor: bigint | string;
  contractedQtyMinor: bigint | string;
  maturityDate: string;
  paymentType: SalamPaymentType;
  sellerDepositAccountId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface FulfillSalamDeliveryInput {
  contractId: string;
  deliveredQtyMinor: bigint | string;
  qualityInspectionRef: string;
  batchId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface SellSalamInventorySpotInput {
  lotId: string;
  buyerPartyId: string;
  soldQtyMinor: bigint | string;
  saleProceedsMinor: bigint | string;
  paymentType: SalamPaymentType;
  buyerDepositAccountId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface MarkSalamDefaultInput {
  contractId: string;
  reason: string;
  idempotencyKey?: string;
}

export interface ResolveSalamDefaultInput {
  contractId: string;
  resolutionMode: SalamDefaultResolutionMode;
  newMaturityDate?: string;
  refundPaymentType?: SalamPaymentType;
  sellerDepositAccountId?: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ReverseSalamTxInput {
  originalJournalEntryId: string;
  reason: string;
  idempotencyKey?: string;
}

export interface PreparedSalamAdvanceResult {
  contract: SalamContractDoc;
  contractId: string;
  journalEntryId: string;
  totalAdvanceMinor: bigint;
  contractedQtyMinor: bigint;
  impliedUnitCostMinor: bigint;
  fundSourceGlCode: string;
  salamAdvanceGlCode: string;
  specControlGlCode: string;
  specMemoGlCode: string;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}

export interface PreparedSalamDeliveryResult {
  contract: SalamContractDoc;
  delivery: SalamDeliveryDoc;
  deliveryId: string;
  lotId: string;
  journalEntryId: string;
  deliveredQtyMinor: bigint;
  costTransferMinor: bigint;
  deliveryMode: SalamDeliveryMode;
  remainingQtyAfterMinor: bigint;
  remainingAdvanceAfterMinor: bigint;
  salamInventoryGlCode: string;
  salamAdvanceGlCode: string;
  specControlGlCode: string;
  specMemoGlCode: string;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}

export interface SalamControlBalancesSnapshot {
  salamAdvanceGlCode: string;
  salamAdvanceMinor: string;
  salamInventoryGlCode: string;
  salamInventoryMinor: string;
  specControlGlCode: string;
  specControlMinor: string;
  specMemoGlCode: string;
  specMemoMinor: string;
  multiAssetBridgeGlCode: string;
  multiAssetBridgeUsdMinor: string;
  multiAssetBridgeSpecMinor: string;
}
