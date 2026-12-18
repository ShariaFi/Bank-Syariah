import "server-only";
import type { Transaction } from "firebase-admin/firestore";

export type DepositAssetCode = "USD" | "GOLD_G";
export type DepositProductCode = "WAD-USD-01" | "GLD-CUST-01";
export type TellerProductCode = "TELLER-OPS-01";

export type DepositAccountStatus =
  | "PENDING"
  | "ACTIVE"
  | "DORMANT"
  | "FROZEN"
  | "CLOSED";

export type DepositStatusAction =
  | "ACTIVATE"
  | "MARK_DORMANT"
  | "REACTIVATE"
  | "FREEZE"
  | "UNFREEZE"
  | "CLOSE";

export type DepositHoldStatus =
  | "ACTIVE"
  | "PARTIALLY_RELEASED"
  | "RELEASED"
  | "CAPTURED";

export type DepositTxDirection = "CREDIT" | "DEBIT";

export type DepositTxType =
  | "CASH_DEPOSIT"
  | "CASH_WITHDRAWAL"
  | "VAULT_BULLION_DEPOSIT"
  | "VAULT_BULLION_WITHDRAWAL"
  | "INTERNAL_DEBIT"
  | "INTERNAL_CREDIT"
  | "CUSTODY_FEE";

export type OperatorDepositTxType =
  | "CASH_DEPOSIT"
  | "CASH_WITHDRAWAL"
  | "VAULT_BULLION_DEPOSIT"
  | "VAULT_BULLION_WITHDRAWAL"
  | "CUSTODY_FEE";

export type TellerShiftStatus = "OPEN" | "CLOSED";

export type TellerCashEventType =
  | "FUND_VAULT"
  | "ALLOCATE_TO_TELLER"
  | "CASH_IN"
  | "CASH_OUT"
  | "SHIFT_CLOSE_SETTLEMENT";

/**
 * Collection: deposit_accounts/{accountId}
 */
export interface DepositAccountDoc {
  accountId: string;
  accountNumber: string;
  officeId: string;
  partyId: string;
  productCode: DepositProductCode;
  assetCode: DepositAssetCode;
  status: DepositAccountStatus;
  ledgerBalanceMinor: string;
  activeHoldsMinor: string;
  availableBalanceMinor: string;
  openedBusinessDate: string;
  lastActivityBusinessDate: string;
  closedBusinessDate: string | null;
  statusReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Collection: deposit_transactions/{txId}
 */
export interface DepositTransactionDoc {
  txId: string;
  accountId: string;
  officeId: string;
  partyId: string;
  productCode: DepositProductCode;
  assetCode: DepositAssetCode;
  txType: DepositTxType;
  direction: DepositTxDirection;
  amountMinor: string;
  runningLedgerMinor: string;
  runningAvailableMinor: string;
  businessDate: string;
  tellerSessionId: string | null;
  journalEntryId: string;
  referenceId: string | null;
  note: string;
  reversed: boolean;
  reversedByTxId: string | null;
  createdByUserId: string;
  createdAt: string;
}

/**
 * Collection: account_holds/{holdId}
 */
export interface AccountHoldDoc {
  holdId: string;
  accountId: string;
  officeId: string;
  productCode: DepositProductCode;
  assetCode: DepositAssetCode;
  originalAmountMinor: string;
  releasedAmountMinor: string;
  capturedAmountMinor: string;
  remainingAmountMinor: string;
  status: DepositHoldStatus;
  reason: string;
  referenceId: string | null;
  placedBusinessDate: string;
  lastModifiedBusinessDate: string;
  placeJournalEntryId: string;
  releaseJournalEntryIds: string[];
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Collection: teller_sessions/{sessionId}
 */
export interface TellerSessionDoc {
  sessionId: string;
  officeId: string;
  tellerUserId: string;
  assetCode: "USD";
  businessDate: string;
  isFullDay: boolean;
  shiftStartTime: string | null;
  shiftEndTime: string | null;
  status: TellerShiftStatus;
  allocatedMinor: string;
  cashInMinor: string;
  cashOutMinor: string;
  settledMinor: string;
  expectedCashMinor: string;
  declaredCashMinor: string | null;
  varianceMinor: string | null;
  closeJournalEntryId: string | null;
  openedAt: string;
  closedAt: string | null;
  version: number;
}

/**
 * Collection: teller_cash_events/{eventId}
 */
export interface TellerCashEventDoc {
  eventId: string;
  sessionId: string | null;
  officeId: string;
  actorUserId: string;
  eventType: TellerCashEventType;
  assetCode: DepositAssetCode;
  amountMinor: string;
  businessDate: string;
  journalEntryId: string;
  referenceId: string | null;
  note: string;
  createdAt: string;
}

/**
 * Composable 2-Phase Cross-Module Hook Return Shape (LOCKED for Steps 08–10).
 */
export interface PreparedSubLedgerMutation {
  readonly summary: Record<string, string>;
  commit(tx: Transaction): void;
}

// === Command Payloads ===

export interface FundVaultInput {
  officeId?: string;
  assetCode: DepositAssetCode;
  amountMinor: string | bigint;
  note?: string;
  idempotencyKey?: string;
}

export interface OpenTellerShiftInput {
  officeId?: string;
  tellerUserId: string;
  isFullDay: boolean;
  shiftStartTime?: string | null;
  shiftEndTime?: string | null;
  sessionId?: string;
  idempotencyKey?: string;
}

export interface AllocateVaultToTellerInput {
  sessionId: string;
  amountMinor: string | bigint;
  note?: string;
  idempotencyKey?: string;
}

export interface CloseTellerShiftInput {
  sessionId: string;
  declaredCashMinor: string | bigint;
  note?: string;
  idempotencyKey?: string;
}

export interface OpenDepositAccountInput {
  accountId?: string;
  officeId?: string;
  partyId: string;
  productCode: DepositProductCode;
  initialApprovalRequired?: boolean;
  note?: string;
  idempotencyKey?: string;
}

export interface DepositTxInput {
  accountId: string;
  txType: OperatorDepositTxType;
  amountMinor: string | bigint;
  tellerSessionId?: string | null;
  note?: string;
  idempotencyKey?: string;
}

export interface PlaceHoldInput {
  holdId?: string;
  accountId: string;
  amountMinor: string | bigint;
  reason: string;
  referenceId?: string | null;
  idempotencyKey?: string;
}

export interface ReleaseHoldInput {
  holdId: string;
  releaseAmountMinor?: string | bigint | null;
  reason?: string;
  idempotencyKey?: string;
}

export interface TransitionDepositStatusInput {
  accountId: string;
  targetStatus?: DepositAccountStatus;
  action?: DepositStatusAction;
  reason?: string | null;
  expectedVersion?: number;
}

export interface GoldReserveCoverageSnapshot {
  officeId: string;
  vaultBullionGlCode: string;
  custodyLiabilityGlCode: string;
  holdEscrowGlCode: string;
  openingContraGlCode: string;
  vaultGoldMinor: bigint;
  custodyLiabilityMinor: bigint;
  holdEscrowGoldMinor: bigint;
  totalCustomerGoldMinor: bigint;
  proprietaryContraCreditMinor: bigint;
  coverageHealthy: boolean;
  exactIdentityBalanced: boolean;
}
