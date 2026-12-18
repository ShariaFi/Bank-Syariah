import "server-only";
import type { Transaction } from "firebase-admin/firestore";

export type MurabahaProductCode = "MRB-RETAIL-01";
export type MurabahaPaymentType = "VAULT" | "WIRE" | "TELLER" | "DEPOSIT_AUTO";

export type MurabahaContractStatus =
  | "ACTIVE"
  | "CLOSED_PAID"
  | "CLOSED_EARLY_IBRA"
  | "WRITTEN_OFF"
  | "WRITTEN_OFF_RECOVERED";

export type MurabahaInstallmentStatus =
  | "SCHEDULED"
  | "PARTIALLY_PAID"
  | "OVERDUE"
  | "PAID"
  | "WAIVED_IBRA"
  | "WRITTEN_OFF"
  | "SUPERSEDED_RESCHEDULE";

export type MurabahaTxType =
  | "ORIGINATION"
  | "REPAYMENT"
  | "EARLY_SETTLEMENT_IBRA"
  | "ACCRUAL_MARGIN"
  | "OVERDUE_TAZIR"
  | "OVERDUE_TAWIDH"
  | "PROVISION_DELTA"
  | "RESCHEDULE"
  | "WRITE_OFF"
  | "WRITEOFF_RECOVERY"
  | "REVERSAL";

export type MurabahaAllocationSlot =
  | "TAWIDH_RECOVERY"
  | "OVERDUE_PRINCIPAL"
  | "OVERDUE_MARGIN"
  | "CURRENT_PRINCIPAL"
  | "CURRENT_MARGIN";

export type ParAgingBucket =
  | "CURRENT" // 0 days past due (0% = 0 bps)
  | "PAR_1_30" // 1 to 30 days past due (5% = 500 bps)
  | "PAR_31_60" // 31 to 60 days past due (25% = 2500 bps)
  | "PAR_61_90" // 61 to 90 days past due (50% = 5000 bps)
  | "PAR_90_PLUS"; // > 90 days past due (100% = 10000 bps)

export type OverduePolicyMode =
  | "TAZIR_CHARITY"
  | "TAWIDH_RECOVERY"
  | "NEUTRAL_COMPARISON";

export interface ParProvisionPolicy {
  readonly CURRENT: number; // Default: 0 bps (0%)
  readonly PAR_1_30: number; // Default: 500 bps (5%)
  readonly PAR_31_60: number; // Default: 2500 bps (25%)
  readonly PAR_61_90: number; // Default: 5000 bps (50%)
  readonly PAR_90_PLUS: number; // Default: 10000 bps (100%)
}

export const DEFAULT_PAR_PROVISION_POLICY: ParProvisionPolicy = {
  CURRENT: 0,
  PAR_1_30: 500,
  PAR_31_60: 2500,
  PAR_61_90: 5000,
  PAR_90_PLUS: 10000,
};

export const DEFAULT_ALLOCATION_WATERFALL: readonly MurabahaAllocationSlot[] = [
  "TAWIDH_RECOVERY",
  "OVERDUE_PRINCIPAL",
  "OVERDUE_MARGIN",
  "CURRENT_PRINCIPAL",
  "CURRENT_MARGIN",
] as const;

export type InventorySourceGlRole = "INVENTORY_ASSET" | "SALAM_INVENTORY";

// Collection: tenants/{tenantId}/epochs/{epochId}/murabaha_contracts/{contractId}
export interface MurabahaContractDoc {
  contractId: string;
  contractNumber: string; // Deterministic human-readable code, e.g. "MRB-2026-A1B2C3"
  officeId: string;
  officeHierarchy: string; // Dot-encoded hierarchy path for Step 05 OFFICE_SUBTREE exposure
  partyId: string; // Must reference an ACTIVE CUSTOMER party
  productCode: MurabahaProductCode; // "MRB-RETAIL-01"
  assetCode: "USD";
  status: MurabahaContractStatus;
  lotId: string; // Verified bank-owned inventory_lots document ID consumed at origination
  skuId: string; // Verified bank-owned inventory SKU consumed at origination
  qtyMinor: string; // bigint string (SPEC_UNIT scale 3: 1000n = 1.000 unit)
  inventorySourceGlRole: InventorySourceGlRole; // Dynamically resolved: INVENTORY_ASSET (1410) or SALAM_INVENTORY (1420)
  costPriceMinor: string; // C: original principal cost (RECEIVABLE_CONTROL)
  marginMinor: string; // M: original agreed Murabaha profit (DEFERRED_MARGIN_RECV / UNEARNED_MARGIN)
  totalSalePriceMinor: string; // S = C + M (immutable upper bound; zero compounding)
  installmentCount: number; // Active schedule installment count
  originationBusinessDate: string; // YYYY-MM-DD
  firstDueDate: string; // YYYY-MM-DD
  maturityDate: string; // YYYY-MM-DD (last active installment dueDate)
  // Running balance summary (all bigint base-10 integer strings)
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  outstandingPrincipalMinor: string; // Invariant: costPriceMinor - paidPrincipalMinor - writtenOffPrincipalMinor
  accruedMarginMinor: string; // Cumulative UNEARNED_MARGIN -> RECOGNIZED_MARGIN_INCOME
  unaccruedMarginMinor: string; // Remaining unearned margin
  ibraRebateMinor: string; // Cumulative voluntary Ibra rebate granted
  outstandingDeferredMarginMinor: string; // Remaining deferred margin recv: marginMinor - paidMarginMinor - ibraRebateMinor - writtenOffMarginMinor
  outstandingTawidhMinor: string; // Remaining Ta'widh actual-cost receivable
  overpaymentSuspenseMinor: string; // Unapplied excess credit held in OVERPAYMENT_SUSPENSE
  // Risk, PAR & Provisioning state (Part C)
  daysPastDue: number;
  parBucket: ParAgingBucket;
  currentAllowanceMinor: string; // Allocated contra-asset in LOSS_ALLOWANCE
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  recoveredPrincipalMinor: string;
  rescheduleCount: number;
  allocationWaterfall: MurabahaAllocationSlot[];
  originationJournalEntryId: string;
  closedBusinessDate: string | null;
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

// Collection: tenants/{tenantId}/epochs/{epochId}/murabaha_installments/{contractId}__{seq}
export interface MurabahaInstallmentDoc {
  installmentId: string; // "${contractId}__${String(seq).padStart(4, '0')}"
  contractId: string;
  officeId: string;
  seq: number; // 1-based monotonic sequence across reschedules
  scheduleVersion: number; // 1 for initial schedule; incremented on each reschedule
  dueDate: string; // YYYY-MM-DD
  principalDueMinor: string; // P_k
  marginDueMinor: string; // M_k
  totalDueMinor: string; // P_k + M_k
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  waivedIbraMarginMinor: string;
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  accruedMarginMinor: string; // 0n or M_k once accrued via UNEARNED_MARGIN -> RECOGNIZED_MARGIN_INCOME
  accrualJournalEntryId: string | null;
  status: MurabahaInstallmentStatus;
  paidBusinessDate: string | null;
  version: number;
}

export interface MurabahaInstallmentDelta {
  installmentId: string;
  seq: number;
  principalDeltaMinor: string;
  marginDeltaMinor: string;
  previousStatus: MurabahaInstallmentStatus;
  newStatus: MurabahaInstallmentStatus;
}

// Collection: tenants/{tenantId}/epochs/{epochId}/murabaha_transactions/{txId}
export interface MurabahaTransactionDoc {
  txId: string;
  contractId: string;
  officeId: string;
  seqNo: number; // Strictly monotonic per-contract sequence (enforces LIFO reversal)
  txType: MurabahaTxType;
  businessDate: string;
  paymentType: MurabahaPaymentType | null;
  sourceAccountId: string | null; // Deposit accountId when paymentType === "DEPOSIT_AUTO"
  tellerSessionId: string | null; // Teller sessionId when paymentType === "TELLER"
  totalAmountMinor: string;
  principalPortionMinor: string;
  marginPortionMinor: string;
  tawidhPortionMinor: string;
  overpaymentSuspenseDeltaMinor: string; // Positive when booking to OVERPAYMENT_SUSPENSE
  ibraRebateMinor: string;
  installmentDeltas: MurabahaInstallmentDelta[];
  journalEntryId: string;
  reversed: boolean;
  reversedByTxId: string | null;
  reversesTxId: string | null; // Set when txType === "REVERSAL"
  note: string;
  createdByUserId: string;
  createdAt: string;
}

// Collection: tenants/{tenantId}/epochs/{epochId}/murabaha_overdue_events/{eventId}
export interface MurabahaOverdueEventDoc {
  eventId: string;
  contractId: string;
  officeId: string;
  partyId: string;
  policyMode: OverduePolicyMode;
  amountMinor: string;
  solvencyVerified: boolean;
  partySolvencyStatusSnapshot: string;
  actualCostEvidenceRef: string | null;
  verifiedDirectCostMinor: string | null;
  simulationTag: "NON_SHARIAH_COMPARISON" | null;
  journalEntryId: string;
  businessDate: string;
  createdByUserId: string;
  createdAt: string;
}

// === PART A COMMAND INPUT & OUTPUT CONTRACTS ===

export interface ExecuteMurabahaContractInput {
  officeId?: string;
  partyId: string;
  lotId: string;
  skuId?: string;
  qtyMinor: string; // SPEC_UNIT scale 3 base-10 integer string
  marginMinor: string; // USD scale 2 base-10 integer string
  installmentCount: number; // integer 1..360
  firstDueDate: string; // YYYY-MM-DD strictly > ctx.businessDate
  allocationWaterfall?: MurabahaAllocationSlot[];
  note?: string;
  idempotencyKey?: string;
}

export interface ExecuteMurabahaContractResult {
  contract: MurabahaContractDoc;
  installments: MurabahaInstallmentDoc[];
  originationTx: MurabahaTransactionDoc;
  contractId: string;
  costPriceMinor: bigint;
  marginMinor: bigint;
  totalSalePriceMinor: bigint;
  journalEntryId: string;
  installmentCount: number;
  commit: (tx: Transaction) => void;
}

// === PART B COMMAND INPUT CONTRACTS (LOCKED FOR STEP 08B) ===

export interface RepayMurabahaInput {
  contractId: string;
  amountMinor: string; // USD scale 2 base-10 integer string
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface EarlySettleMurabahaInput {
  contractId: string;
  ibraRebateMinor: string; // USD scale 2 base-10 integer string
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface ReverseMurabahaTxInput {
  contractId: string;
  targetTxId: string;
  reason: string;
  idempotencyKey?: string;
}

// === PART C COMMAND INPUT CONTRACTS (LOCKED FOR STEP 08C) ===

export interface AccrueMurabahaMarginInput {
  contractId: string;
  accrueNextUnaccrued?: boolean;
  idempotencyKey?: string;
}

export interface ProvisionMurabahaParInput {
  contractId: string;
  policy?: ParProvisionPolicy;
  idempotencyKey?: string;
}

export interface RescheduleMurabahaInput {
  contractId: string;
  newInstallmentCount: number;
  newFirstDueDate: string;
  reason: string;
  idempotencyKey?: string;
}

export interface WriteOffMurabahaInput {
  contractId: string;
  reason: string;
  idempotencyKey?: string;
}

export interface RecoverWriteOffMurabahaInput {
  contractId: string;
  recoveryAmountMinor: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface ApplyMurabahaOverdueInput {
  contractId: string;
  policyMode: OverduePolicyMode;
  amountMinor: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  solvencyVerified?: boolean;
  actualCostEvidenceRef?: string;
  verifiedDirectCostMinor?: string;
  collectImmediately?: boolean;
  idempotencyKey?: string;
}

// === READ-ONLY CONTROL BALANCES DTO ===

export interface MurabahaControlBalancesSnapshot {
  inventoryGlCode: string;
  inventoryMinor: bigint;
  receivableControlGlCode: string;
  receivableControlMinor: bigint;
  deferredMarginRecvGlCode: string;
  deferredMarginRecvMinor: bigint;
  unearnedMarginGlCode: string;
  unearnedMarginMinor: bigint;
  recognizedMarginGlCode: string;
  recognizedMarginMinor: bigint;
  lossAllowanceGlCode: string;
  lossAllowanceMinor: bigint;
  charityTazirGlCode: string;
  charityTazirMinor: bigint;
}
