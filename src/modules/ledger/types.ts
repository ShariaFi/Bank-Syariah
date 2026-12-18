import "server-only";
import type { Transaction } from "firebase-admin/firestore";
import type { AssetCode } from "@/lib/money";

export type GlClassification =
  | "ASSET"
  | "LIABILITY"
  | "EQUITY_AND_TEMP_SYIRKAH"
  | "INCOME"
  | "EXPENSE"
  | "OFF_BALANCE_MEMO";

export type GlUsage = "HEADER" | "DETAIL";

export type NormalSide = "DEBIT" | "CREDIT";

export type JournalSide = "DEBIT" | "CREDIT";

export type JournalEntryStatus = "POSTED" | "REVERSED";

export type AllowedAssetSpec = AssetCode | "*";

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/gl_accounts/{glCode}
 */
export interface GlAccountDoc {
  glCode: string;
  name: string;
  parentId: string | null;
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  manualEntriesAllowed: boolean;
  disabled: boolean;
  allowedAssets: AllowedAssetSpec[];
  tagCode: string | null;
  description: string | null;
  version: number;
  createdAtIso: string;
  updatedAtIso: string;
}

/**
 * Static seed descriptor for each of the 70 canonical COA rows.
 */
export interface CoaSeedRow {
  readonly glCode: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly classification: GlClassification;
  readonly usage: GlUsage;
  readonly normalSide: NormalSide;
  readonly manualEntriesAllowed: boolean;
  readonly allowedAssets: readonly AllowedAssetSpec[];
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/gl_balances/{officeId}__{glCode}__{assetCode}
 * All BigInt values are persisted as base-10 decimal strings in Firestore.
 */
export interface GlBalanceDoc {
  balanceKey: string;
  officeId: string;
  glCode: string;
  assetCode: AssetCode;
  debitTotalMinor: string;
  creditTotalMinor: string;
  netBalanceMinor: string;
  lastEntryId: string;
  lastEffectiveDate: string;
  version: number;
  updatedAtIso: string;
}

export interface JournalLegInput {
  glCode: string;
  assetCode: AssetCode;
  side: JournalSide;
  amountMinor: bigint;
  memo?: string;
}

export interface JournalLegPersisted {
  lineNo: number;
  glCode: string;
  glName: string;
  assetCode: AssetCode;
  side: JournalSide;
  amountMinor: string;
  memo: string | null;
}

export interface PostJournalInput {
  idempotencyKey: string;
  sourceModule: string;
  sourceEntityId?: string;
  commandId?: string;
  accountingRuleId?: string;
  effectiveDate?: string;
  officeId?: string;
  isManual?: boolean;
  description: string;
  legs: JournalLegInput[];
  reversesTransactionId?: string;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/journal_entries/{entryId}
 * Immutable in legs, amounts, officeId, and effectiveDate once persisted.
 */
export interface JournalEntryDoc {
  entryId: string;
  idempotencyKey: string;
  officeId: string;
  effectiveDate: string;
  postedAtIso: string;
  postedByActorId: string;
  sourceModule: string;
  sourceEntityId: string | null;
  commandId: string | null;
  accountingRuleId: string | null;
  isManual: boolean;
  description: string;
  status: JournalEntryStatus;
  reversesTransactionId: string | null;
  reversedByTransactionId: string | null;
  reversedAtIso: string | null;
  assetTotals: Record<string, { debitMinor: string; creditMinor: string }>;
  legs: JournalLegPersisted[];
  version: number;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/journal_idempotency/{sha256Key}
 */
export interface JournalIdempotencyDoc {
  idempotencyKey: string;
  entryId: string;
  payloadSha256: string;
  createdAtIso: string;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/accounting_rules/{ruleId}
 */
export interface AccountingRuleDoc {
  ruleId: string;
  name: string;
  officeId: string | null;
  debitGlCode: string | null;
  debitTagCode: string | null;
  allowMultipleDebits: boolean;
  creditGlCode: string | null;
  creditTagCode: string | null;
  allowMultipleCredits: boolean;
  description: string | null;
  disabled: boolean;
  version: number;
  createdAtIso: string;
}

/**
 * Composable 2-Phase Transaction Handle returned by prepareJournalEntryTx.
 */
export interface PreparedJournalEntry {
  readonly entryId: string;
  readonly idempotentReplay: boolean;
  readonly effectiveDate: string;
  readonly officeId: string;
  readonly legsCount: number;
  readonly commit: (tx: Transaction) => void;
}

export interface ReverseJournalInput {
  originalEntryId: string;
  idempotencyKey: string;
  reason: string;
  reversalDate?: string;
  commandId?: string;
}

export interface PreparedJournalReversal {
  readonly reversalEntryId: string;
  readonly originalEntryId: string;
  readonly idempotentReplay: boolean;
  readonly commit: (tx: Transaction) => void;
}

export interface CoaRollupNode {
  glCode: string;
  name: string;
  parentId: string | null;
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  manualEntriesAllowed: boolean;
  disabled: boolean;
  allowedAssets: AllowedAssetSpec[];
  tagCode: string | null;
  ownBalanceMinor: bigint;
  rolledUpBalanceMinor: bigint;
  children: CoaRollupNode[];
}

export interface CreateGlAccountInput {
  glCode: string;
  name: string;
  parentId: string | null;
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  manualEntriesAllowed: boolean;
  allowedAssets: AllowedAssetSpec[];
  tagCode?: string | null;
  description?: string | null;
}

export interface UpdateGlAccountInput {
  glCode: string;
  name?: string;
  parentId?: string | null;
  usage?: GlUsage;
  manualEntriesAllowed?: boolean;
  disabled?: boolean;
  allowedAssets?: AllowedAssetSpec[];
  tagCode?: string | null;
  description?: string | null;
}

export interface CreateAccountingRuleInput {
  ruleId?: string;
  name: string;
  officeId?: string | null;
  debitGlCode?: string | null;
  debitTagCode?: string | null;
  allowMultipleDebits?: boolean;
  creditGlCode?: string | null;
  creditTagCode?: string | null;
  allowMultipleCredits?: boolean;
  description?: string | null;
}

export interface UpdateAccountingRuleInput {
  ruleId: string;
  name?: string;
  officeId?: string | null;
  debitGlCode?: string | null;
  debitTagCode?: string | null;
  allowMultipleDebits?: boolean;
  creditGlCode?: string | null;
  creditTagCode?: string | null;
  allowMultipleCredits?: boolean;
  description?: string | null;
  disabled?: boolean;
}
