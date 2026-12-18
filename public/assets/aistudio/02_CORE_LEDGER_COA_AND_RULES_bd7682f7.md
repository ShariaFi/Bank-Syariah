# Spec 02 — Core Ledger Engine, 70-Account Hierarchical COA, Multi-Asset Selinger Bridge & Accounting Rules

**Spec Version:** V3 Full-Depth Implementation Blueprint  
**Domain Provenance:** Apache Fineract Module 01 (Hierarchical GL, Accounting Rules, GL Closure, Mirror Reversals) + Formance Ledger (Multi-Asset Volumes, Immutable Provenance)  
**Cross-Spec Authority:** Strictly bound to `the locked V3 architecture baseline` (zero drift on the 70-account COA, composable 2-phase `prepareJournalEntryTx`, or canonical error codes).

---

## 1. Complete TypeScript Interfaces, Enums, Firestore Schemas & 70-Account COA

### 1.1 Enums & Domain Types (`src/modules/ledger/types.ts`)

```ts
import "server-only";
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
  glCode: string; // Primary key, e.g. "1110"
  name: string;
  parentId: string | null; // Parent glCode or null for root HEADER
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  manualEntriesAllowed: boolean; // MUST be false when usage === "HEADER"
  disabled: boolean;
  allowedAssets: AllowedAssetSpec[]; // e.g. ["USD"], ["USD", "GOLD_G"], ["*"]
  tagCode: string | null; // Optional AccountingRule grouping tag
  description: string | null;
  version: number;
  createdAtIso: string;
  updatedAtIso: string;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/gl_balances/{officeId}__{glCode}__{assetCode}
 * All BigInt values are persisted as base-10 decimal strings in Firestore.
 */
export interface GlBalanceDoc {
  balanceKey: string; // "${officeId}__${glCode}__${assetCode}"
  officeId: string;
  glCode: string;
  assetCode: AssetCode;
  debitTotalMinor: string; // BigInt decimal string (>= "0")
  creditTotalMinor: string; // BigInt decimal string (>= "0")
  netBalanceMinor: string; // Signed BigInt decimal string normalized to account.normalSide
  lastEntryId: string;
  lastEffectiveDate: string; // YYYY-MM-DD
  version: number;
  updatedAtIso: string;
}

export interface JournalLegInput {
  glCode: string;
  assetCode: AssetCode;
  side: JournalSide;
  amountMinor: bigint; // Strictly > 0n
  memo?: string;
}

export interface JournalLegPersisted {
  lineNo: number; // 1-based deterministic leg index
  glCode: string;
  glName: string;
  assetCode: AssetCode;
  side: JournalSide;
  amountMinor: string; // BigInt decimal string
  memo: string | null;
}

export interface PostJournalInput {
  idempotencyKey: string;
  sourceModule: string; // e.g. "MANUAL", "MURABAHA", "SALAM", "PROCUREMENT", "DEPOSIT", "REVERSAL"
  sourceEntityId?: string;
  commandId?: string;
  accountingRuleId?: string;
  effectiveDate?: string; // Defaults to ctx.businessDate (YYYY-MM-DD)
  officeId?: string; // Defaults to ctx.officeId
  isManual?: boolean;
  description: string;
  legs: JournalLegInput[]; // Arbitrary N >= 2 legs (>6 legs natively supported)
  reversesTransactionId?: string; // Populated exclusively by Mirror Reversal engine
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}/journal_entries/{entryId}
 * Immutable in legs, amounts, officeId, and effectiveDate once persisted.
 * Only status ("POSTED" -> "REVERSED"), reversedByTransactionId, reversedAtIso, and version mutate on reversal.
 */
export interface JournalEntryDoc {
  entryId: string; // Deterministic or prefixed e.g. "JE-20260115-0001"
  idempotencyKey: string;
  officeId: string;
  effectiveDate: string; // YYYY-MM-DD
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
 * Guarantees exactly-once posting for ledger-level idempotency keys.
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
  officeId: string | null; // null = applies to all offices
  debitGlCode: string | null; // Fixed GL account if non-null
  debitTagCode: string | null; // Tag-constrained allowed accounts if non-null
  allowMultipleDebits: boolean;
  creditGlCode: string | null; // Fixed GL account if non-null
  creditTagCode: string | null; // Tag-constrained allowed accounts if non-null
  allowMultipleCredits: boolean;
  description: string | null;
  disabled: boolean;
  version: number;
  createdAtIso: string;
}

/**
 * Composable 2-Phase Transaction Handle returned by prepareJournalEntryTx.
 * Phase 1 (reads) and Phase 2 (pure BigInt validation) complete before returning.
 * Phase 3 (commit) performs ONLY writes inside the caller's Firestore transaction.
 */
export interface PreparedJournalEntry {
  readonly entryId: string;
  readonly idempotentReplay: boolean;
  readonly effectiveDate: string;
  readonly officeId: string;
  readonly legsCount: number;
  readonly commit: (tx: FirebaseFirestore.Transaction) => void;
}

export interface CoaRollupNode {
  glCode: string;
  name: string;
  parentId: string | null;
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  ownBalanceMinor: bigint; // Non-zero only for DETAIL accounts
  rolledUpBalanceMinor: bigint; // Recursive sum normalized to this node's normalSide
  children: CoaRollupNode[];
}
```

### 1.2 Canonical 70-Account Hierarchical COA Seed Table (17 `HEADER`, 53 `DETAIL`, 6 Classifications)

Every account code, parent relationship, classification, usage, normal side, manual entry flag, and allowed asset list below is **LOCKED** across all V3 specs.

| `glCode` | Name | Parent | Classification | Usage | Normal Side | Manual | Allowed Assets |
| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :--- |
| `1000` | Assets | `null` | `ASSET` | `HEADER` | `DEBIT` | `false` | `*` |
| `1100` | Cash, Vaults & Clearing | `1000` | `ASSET` | `HEADER` | `DEBIT` | `false` | `USD,GOLD_G` |
| `1110` | Main Vault Cash & Bullion | `1100` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD,GOLD_G` |
| `1120` | Branch Teller Cash Drawers | `1100` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1130` | Central Bank Reserve & Clearing | `1100` | `ASSET` | `DETAIL` | `DEBIT` | `true` | `USD` |
| `1140` | Correspondent Bank & Rail Clearing | `1100` | `ASSET` | `DETAIL` | `DEBIT` | `true` | `USD` |
| `1200` | Financing & Trade Receivables | `1000` | `ASSET` | `HEADER` | `DEBIT` | `false` | `USD,SPEC_UNIT` |
| `1210` | Murabaha Principal Receivable | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1215` | Murabaha Deferred Margin Receivable | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1220` | Salam Capital Advance Receivable | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1225` | Salam Commodity Spec Delivery Control | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `SPEC_UNIT` |
| `1230` | Overdue & Non-Performing Receivables | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1240` | Accrued Fee & Ta'widh Recovery Recv | `1200` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1300` | Contra-Assets & Allowances | `1000` | `ASSET` | `HEADER` | `CREDIT` | `false` | `USD` |
| `1310` | Allowance for Impairment Losses | `1300` | `ASSET` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `1320` | Accumulated Depreciation - Fixed Assets | `1300` | `ASSET` | `DETAIL` | `CREDIT` | `true` | `USD` |
| `1400` | Physical Inventory & Procurement | `1000` | `ASSET` | `HEADER` | `DEBIT` | `false` | `USD` |
| `1410` | Bank-Owned Warehouse Inventory | `1400` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1420` | Salam Delivered Commodity Inventory | `1400` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1430` | Goods-in-Transit & Procurement Clearing | `1400` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1440` | Repossessed & Returned Inventory | `1400` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `1510` | Property, Equipment & Infrastructure | `1000` | `ASSET` | `DETAIL` | `DEBIT` | `true` | `USD` |
| `1900` | Multi-Asset Position & Bridge Control | `1000` | `ASSET` | `HEADER` | `DEBIT` | `false` | `*` |
| `1910` | Multi-Asset Conversion Bridge | `1900` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `*` |
| `1920` | Inter-Branch & Transfer Suspense | `1900` | `ASSET` | `DETAIL` | `DEBIT` | `false` | `USD,GOLD_G` |
| `1930` | Opening Balance Transfer Contra | `1900` | `ASSET` | `DETAIL` | `DEBIT` | `true` | `*` |
| `2000` | Liabilities | `null` | `LIABILITY` | `HEADER` | `CREDIT` | `false` | `*` |
| `2100` | Customer Deposits & Custody Liabilities | `2000` | `LIABILITY` | `HEADER` | `CREDIT` | `false` | `USD,GOLD_G` |
| `2110` | Wadiah Demand Deposits Control | `2100` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2120` | Customer Precious Metals Custody Liab | `2100` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `GOLD_G` |
| `2130` | Customer Earmarked Holds & Escrow Liab | `2100` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD,GOLD_G` |
| `2140` | Customer Overpayment & Dormant Liab | `2100` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2200` | Trade, Supplier & Settlement Payables | `2000` | `LIABILITY` | `HEADER` | `CREDIT` | `false` | `USD` |
| `2210` | Trade Supplier Accounts Payable | `2200` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2220` | Accrued Taxes & Withholding Payable | `2200` | `LIABILITY` | `DETAIL` | `CREDIT` | `true` | `USD` |
| `2230` | Profit & Dividend Distribution Clearing | `2200` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2240` | Share & Pool Subscription Suspense | `2200` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2300` | Deferred & Unearned Revenue Liabilities | `2000` | `LIABILITY` | `HEADER` | `CREDIT` | `false` | `USD` |
| `2310` | Unearned Murabaha Deferred Margin | `2300` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2320` | Deferred Financing & Arrangement Fee | `2300` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2400` | Social & Charity Funds (Dana Kebajikan) | `2000` | `LIABILITY` | `HEADER` | `CREDIT` | `false` | `USD` |
| `2410` | Ta'zir Late-Payment Charity Pool | `2400` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `2420` | Non-Halal Purification & Charity Payable | `2400` | `LIABILITY` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `3000` | Equity & Temporary Syirkah Funds | `null` | `EQUITY_AND_TEMP_SYIRKAH` | `HEADER` | `CREDIT` | `false` | `USD` |
| `3100` | Temporary Investment Pools (DST) | `3000` | `EQUITY_AND_TEMP_SYIRKAH` | `HEADER` | `CREDIT` | `false` | `USD` |
| `3110` | Unrestricted Mudharabah Investment Pool | `3100` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `3120` | Restricted Mudharabah Project Pool | `3100` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `3130` | Profit Equalization & Risk Reserves | `3100` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `3200` | Member & Bank Paid-In Equity | `3000` | `EQUITY_AND_TEMP_SYIRKAH` | `HEADER` | `CREDIT` | `false` | `USD` |
| `3210` | Paid-In Member Share Capital | `3200` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `3220` | Statutory & General Capital Reserves | `3200` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `true` | `USD` |
| `3230` | Retained Earnings & Current Surplus | `3200` | `EQUITY_AND_TEMP_SYIRKAH` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `4000` | Operating Income | `null` | `INCOME` | `HEADER` | `CREDIT` | `false` | `USD` |
| `4110` | Recognized Murabaha Margin Income | `4000` | `INCOME` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `4120` | Salam Commodity Trading Gain | `4000` | `INCOME` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `4210` | Banking Service & Custody Fee Income | `4000` | `INCOME` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `4230` | Ta'widh Actual Loss Recovery Income | `4000` | `INCOME` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `4240` | Bad Debt Recovery Income | `4000` | `INCOME` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `5000` | Operating Expenses | `null` | `EXPENSE` | `HEADER` | `DEBIT` | `false` | `USD` |
| `5110` | Financing Loss Provision Expense | `5000` | `EXPENSE` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `5120` | Financing Principal Write-Off Expense | `5000` | `EXPENSE` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `5210` | Teller Cash Over/Short Variance | `5000` | `EXPENSE` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `5220` | Mudharabah Pool Profit Distribution Exp | `5000` | `EXPENSE` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `5230` | General Operating & Trading Loss Exp | `5000` | `EXPENSE` | `DETAIL` | `DEBIT` | `true` | `USD` |
| `9000` | Off-Balance-Sheet Memo & Commitments | `null` | `OFF_BALANCE_MEMO` | `HEADER` | `DEBIT` | `false` | `*` |
| `9110` | Undrawn Financing Commitments | `9000` | `OFF_BALANCE_MEMO` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `9120` | Undrawn Financing Commitments Contra | `9000` | `OFF_BALANCE_MEMO` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `9130` | Kafalah Bank Guarantees Issued | `9000` | `OFF_BALANCE_MEMO` | `DETAIL` | `DEBIT` | `false` | `USD` |
| `9140` | Kafalah Bank Guarantees Contra | `9000` | `OFF_BALANCE_MEMO` | `DETAIL` | `CREDIT` | `false` | `USD` |
| `9210` | Salam Commodity Spec Obligation Memo | `9000` | `OFF_BALANCE_MEMO` | `DETAIL` | `CREDIT` | `false` | `SPEC_UNIT` |

---

## 2. Complete State Transition Matrix

### 2.1 Journal Entry State Machine (`journal_entries/{entryId}`)

| Current State | Trigger / Action | Next State | Mandatory Guards | Error Code (On Violation) |
| :--- | :--- | :--- | :--- | :--- |
| `[ABSENT]` | `prepareJournalEntryTx` + `commit` | `POSTED` | `legs.length >= 2`; every `amountMinor > 0n`; `effectiveDate <= ctx.businessDate`; `effectiveDate > latestClosureDate`; every GL exists, `usage === "DETAIL"`, `!disabled`, asset allowed; if `isManual`, `manualEntriesAllowed === true`; per-asset `sum(DR) === sum(CR)`; if `accountingRuleId` provided, rule constraints satisfied | `EMPTY_OR_SINGLE_LEG` (400), `NON_POSITIVE_LEG_AMOUNT` (400), `FUTURE_DATE_FORBIDDEN` (400), `ACCOUNTING_CLOSED` (409), `GL_ACCOUNT_NOT_FOUND` (404), `GL_ACCOUNT_NOT_DETAIL` (400), `GL_ACCOUNT_DISABLED` (409), `GL_ASSET_NOT_ALLOWED` (400), `GL_MANUAL_ENTRY_FORBIDDEN` (403), `UNBALANCED_JOURNAL_PER_ASSET` (400), `ACCOUNTING_RULE_VIOLATION` (400) |
| `POSTED` | `prepareJournalEntryTx` with duplicate `idempotencyKey` + matching `payloadSha256` | `POSTED` (no-op replay) | Returns `{ entryId: existing.entryId, idempotentReplay: true, commit: () => {} }` | — |
| `POSTED` | `prepareJournalEntryTx` with duplicate `idempotencyKey` + differing `payloadSha256` | `POSTED` (unchanged) | Rejects conflicting reuse of idempotency key | `IDEMPOTENCY_PAYLOAD_MISMATCH` (409) |
| `POSTED` | `prepareReverseJournalEntryTx` + `commit` | `REVERSED` (original) + new mirror entry in `POSTED` | `original.status === "POSTED"`; `original.reversesTransactionId === null` (cannot reverse a reversal); `reversalDate <= ctx.businessDate`; `reversalDate > latestClosureDate`; `original.effectiveDate > latestClosureDate` | `JOURNAL_NOT_FOUND` (404), `ALREADY_REVERSED` (409), `CANNOT_REVERSE_REVERSAL` (409), `ACCOUNTING_CLOSED` (409) |
| `REVERSED` | Any reversal or edit attempt | `REVERSED` (terminal) | Terminal immutable state | `ALREADY_REVERSED` (409) |

### 2.2 GL Account State Machine (`gl_accounts/{glCode}`)

| Current State | Trigger / Action | Next State | Mandatory Guards | Error Code (On Violation) |
| :--- | :--- | :--- | :--- | :--- |
| `[ABSENT]` | `COA:CREATE` | `ACTIVE` (`disabled: false`) | Unique `glCode`; if `parentId !== null`, parent exists, `parent.usage === "HEADER"`, `parent.classification === classification`; if `usage === "HEADER"`, `manualEntriesAllowed === false` | `GL_CODE_DUPLICATE` (409), `GL_PARENT_NOT_FOUND` (404), `GL_PARENT_NOT_HEADER` (400), `GL_CLASSIFICATION_MISMATCH` (400), `GL_HEADER_MANUAL_FORBIDDEN` (400) |
| `ACTIVE` | `COA:UPDATE` (`disabled: false`) | `ACTIVE` | Parent change walks ancestor chain to reject cycles (`COA_CYCLE_DETECTED`); cannot switch `HEADER -> DETAIL` if children exist; cannot switch `DETAIL -> HEADER` if journal entries exist | `COA_CYCLE_DETECTED` (400), `GL_USAGE_CHANGE_BLOCKED` (409) |
| `ACTIVE` | `COA:UPDATE` (`disabled: true`) | `DISABLED` | Every `gl_balances` doc for `glCode` (and descendants if `HEADER`) has `netBalanceMinor === 0n`; zero active `product_gl_mappings` reference `glCode` | `GL_DISABLE_NONZERO_BALANCE` (409), `GL_DISABLE_ACTIVE_MAPPING` (409) |
| `DISABLED` | `COA:UPDATE` (`disabled: false`) | `ACTIVE` | Parent (if any) must not be `DISABLED` | `GL_PARENT_DISABLED` (409) |
| `ACTIVE` or `DISABLED` | N/A (Not Exposed in V3; soft-disable via `COA:UPDATE` only) | `[DELETED]` | Zero child accounts, zero `journal_entries` legs, zero `product_gl_mappings`, zero `accounting_rules` | `GL_DELETE_HAS_DEPENDENCIES` (409) |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.1 COA Ancestor Cycle Walk & Recursive Contra-Asset Rollup (`src/modules/ledger/coa-service.ts`)

```ts
import "server-only";

/**
 * Walks parent pointers upward from proposedParentId to ensure glCode is never an ancestor of itself.
 * Bounded by max depth = accountsByCode.size to guard against pre-existing corruption.
 */
export function assertNoCoaCycle(
  glCode: string,
  proposedParentId: string | null,
  accountsByCode: ReadonlyMap<string, GlAccountDoc>
): void {
  if (proposedParentId === null) return;
  if (proposedParentId === glCode) {
    throw new BankingError("COA_CYCLE_DETECTED", 400, `Account ${glCode} cannot be its own parent.`);
  }

  const visited = new Set<string>([glCode]);
  let cursor: string | null = proposedParentId;
  let steps = 0;
  const maxSteps = accountsByCode.size + 1;

  while (cursor !== null) {
    if (visited.has(cursor)) {
      throw new BankingError(
        "COA_CYCLE_DETECTED",
        400,
        `Assigning parent ${proposedParentId} to ${glCode} creates a cycle at ${cursor}.`
      );
    }
    visited.add(cursor);
    const parentDoc = accountsByCode.get(cursor);
    if (!parentDoc) {
      throw new BankingError("GL_PARENT_NOT_FOUND", 404, `Parent GL account ${cursor} does not exist.`);
    }
    cursor = parentDoc.parentId;
    steps += 1;
    if (steps > maxSteps) {
      throw new BankingError("COA_CYCLE_DETECTED", 400, `COA hierarchy depth exceeded max bound ${maxSteps}.`);
    }
  }
}

/**
 * Computes recursive HEADER rollups for a given (officeId, assetCode).
 * CRITICAL SIGN RULE:
 *   Each DETAIL account stores netBalanceMinor in its own normalSide:
 *     - DEBIT-normal:  netBalance = debitTotal - creditTotal
 *     - CREDIT-normal: netBalance = creditTotal - debitTotal
 *   When a child node rolls up into a parent node:
 *     - If child.normalSide === parent.normalSide: parentSum += child.rolledUpBalanceMinor
 *     - If child.normalSide !== parent.normalSide: parentSum -= child.rolledUpBalanceMinor
 *   Result: Contra-Assets (1300/1310/1320, normalSide=CREDIT) automatically subtract from 1000 Assets (normalSide=DEBIT).
 */
export function buildCoaRollupTree(
  accounts: readonly GlAccountDoc[],
  balancesByGlCode: ReadonlyMap<string, bigint>
): CoaRollupNode[] {
  const childrenMap = new Map<string | null, GlAccountDoc[]>();
  for (const acc of accounts) {
    const list = childrenMap.get(acc.parentId) ?? [];
    list.push(acc);
    childrenMap.set(acc.parentId, list);
  }

  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.glCode.localeCompare(b.glCode));
  }

  function rollupNode(acc: GlAccountDoc): CoaRollupNode {
    const childDocs = childrenMap.get(acc.glCode) ?? [];
    const childNodes = childDocs.map(rollupNode);

    const ownBalanceMinor = acc.usage === "DETAIL" ? (balancesByGlCode.get(acc.glCode) ?? 0n) : 0n;
    let rolledUp = ownBalanceMinor;

    for (const child of childNodes) {
      if (child.normalSide === acc.normalSide) {
        rolledUp += child.rolledUpBalanceMinor;
      } else {
        // Contra-account sign negation (e.g. 1300 CREDIT rolling into 1000 DEBIT)
        rolledUp -= child.rolledUpBalanceMinor;
      }
    }

    return {
      glCode: acc.glCode,
      name: acc.name,
      parentId: acc.parentId,
      classification: acc.classification,
      usage: acc.usage,
      normalSide: acc.normalSide,
      ownBalanceMinor,
      rolledUpBalanceMinor: rolledUp,
      children: childNodes,
    };
  }

  const roots = childrenMap.get(null) ?? [];
  return roots.map(rollupNode);
}
```

### 3.2 Composable 2-Phase Ledger Engine (`src/modules/ledger/ledger-engine.ts`)

```ts
import "server-only";
import { randomUUID } from "node:crypto";
import { epochDoc, getFirebaseAdmin } from "@/lib/firebase-admin";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";

function isAssetAllowed(allowedAssets: readonly AllowedAssetSpec[], assetCode: AssetCode): boolean {
  return allowedAssets.includes("*") || allowedAssets.includes(assetCode);
}

/**
 * Computes netBalanceMinor according to account.normalSide.
 */
export function computeNormalNetBalance(
  normalSide: NormalSide,
  debitTotal: bigint,
  creditTotal: bigint
): bigint {
  return normalSide === "DEBIT" ? debitTotal - creditTotal : creditTotal - debitTotal;
}

/**
 * PHASE 1 (Firestore Reads) + PHASE 2 (Pure BigInt Validation & Delta Consolidation)
 * Performs ZERO Firestore writes. Safe to compose inside approveCommand or domain transactions.
 */
export async function prepareJournalEntryTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: PostJournalInput
): Promise<PreparedJournalEntry> {
  const { db } = getFirebaseAdmin();
  const officeId = input.officeId ?? ctx.officeId;
  const effectiveDate = input.effectiveDate ?? ctx.businessDate;
  const isManual = input.isManual ?? false;

  // --- Structural Pre-Validation (Pure, before any IO) ---
  if (!input.idempotencyKey || input.idempotencyKey.trim().length === 0) {
    throw new BankingError("MISSING_IDEMPOTENCY_KEY", 400, "Journal entry requires a non-empty idempotencyKey.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    throw new BankingError("INVALID_EFFECTIVE_DATE", 400, `Invalid ISO date "${effectiveDate}".`);
  }
  if (effectiveDate > ctx.businessDate) {
    throw new BankingError(
      "FUTURE_DATE_FORBIDDEN",
      400,
      `Journal effectiveDate ${effectiveDate} cannot exceed current businessDate ${ctx.businessDate}.`
    );
  }
  if (!input.legs || input.legs.length < 2) {
    throw new BankingError("EMPTY_OR_SINGLE_LEG", 400, "Journal entry requires at least 2 legs.");
  }

  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i];
    if (leg.amountMinor <= 0n) {
      throw new BankingError(
        "NON_POSITIVE_LEG_AMOUNT",
        400,
        `Leg #${i + 1} (${leg.glCode}/${leg.assetCode}) amountMinor must be > 0n.`
      );
    }
  }

  // Canonical hash for idempotency payload verification
  const canonicalPayload = canonicalizeJson({
    officeId,
    effectiveDate,
    sourceModule: input.sourceModule,
    sourceEntityId: input.sourceEntityId ?? null,
    accountingRuleId: input.accountingRuleId ?? null,
    isManual,
    legs: input.legs.map((l) => ({
      glCode: l.glCode,
      assetCode: l.assetCode,
      side: l.side,
      amountMinor: l.amountMinor.toString(10),
    })),
  });
  const payloadSha256 = sha256Hex(canonicalPayload);
  const idemDocId = sha256Hex(`${officeId}::${input.idempotencyKey}`);

  // --- Deduplicate GL Account Keys and Balance Keys BEFORE tx.getAll(...) ---
  const uniqueGlCodes = Array.from(new Set(input.legs.map((l) => l.glCode))).sort();
  const uniqueBalanceKeys = Array.from(
    new Set(input.legs.map((l) => `${officeId}__${l.glCode}__${l.assetCode}`))
  ).sort();

  // --- PHASE 1: ALL FIRESTORE READS (ZERO WRITES) ---
  const idemRef = epochDoc(db, ctx.tenantId, ctx.epochId, "journal_idempotency", idemDocId);
  const latestClosureRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", `${officeId}__LATEST`);
  const ruleRef = input.accountingRuleId
    ? epochDoc(db, ctx.tenantId, ctx.epochId, "accounting_rules", input.accountingRuleId)
    : null;

  const glRefs = uniqueGlCodes.map((code) =>
    epochDoc(db, ctx.tenantId, ctx.epochId, "gl_accounts", code)
  );
  const balanceRefs = uniqueBalanceKeys.map((key) =>
    epochDoc(db, ctx.tenantId, ctx.epochId, "gl_balances", key)
  );

  const staticRefs: FirebaseFirestore.DocumentReference[] = [idemRef, latestClosureRef];
  if (ruleRef) staticRefs.push(ruleRef);

  const allSnaps = await tx.getAll(...staticRefs, ...glRefs, ...balanceRefs);

  let cursor = 0;
  const idemSnap = allSnaps[cursor++];
  const latestClosureSnap = allSnaps[cursor++];
  const ruleSnap = ruleRef ? allSnaps[cursor++] : null;
  const glSnaps = allSnaps.slice(cursor, cursor + glRefs.length);
  cursor += glRefs.length;
  const balanceSnaps = allSnaps.slice(cursor, cursor + balanceRefs.length);

  // --- PHASE 2: IDEMPOTENCY REPLAY, CLOSURE GATE, RULE & BALANCE VALIDATION ---
  if (idemSnap.exists) {
    const existingIdem = idemSnap.data() as JournalIdempotencyDoc;
    if (existingIdem.payloadSha256 !== payloadSha256) {
      throw new BankingError(
        "IDEMPOTENCY_PAYLOAD_MISMATCH",
        409,
        `Idempotency key "${input.idempotencyKey}" already used with a different journal payload.`
      );
    }
    return {
      entryId: existingIdem.entryId,
      idempotentReplay: true,
      effectiveDate,
      officeId,
      legsCount: input.legs.length,
      commit: () => {
        // No-op on idempotent replay
      },
    };
  }

  // GL Closure Hard Gate: transactionDate MUST be strictly greater than latestClosureDate
  if (latestClosureSnap.exists) {
    const closureData = latestClosureSnap.data() as { latestClosingDate: string | null };
    if (closureData.latestClosingDate && effectiveDate <= closureData.latestClosingDate) {
      throw new BankingError(
        "ACCOUNTING_CLOSED",
        409,
        `Accounting period is closed for office ${officeId} through ${closureData.latestClosingDate}; cannot post on ${effectiveDate}.`,
        { officeId, effectiveDate, latestClosingDate: closureData.latestClosingDate }
      );
    }
  }

  // Validate every referenced GL Account
  const glByCode = new Map<string, GlAccountDoc>();
  for (let i = 0; i < uniqueGlCodes.length; i++) {
    const code = uniqueGlCodes[i];
    const snap = glSnaps[i];
    if (!snap.exists) {
      throw new BankingError("GL_ACCOUNT_NOT_FOUND", 404, `GL account ${code} does not exist.`);
    }
    const acc = snap.data() as GlAccountDoc;
    if (acc.usage !== "DETAIL") {
      throw new BankingError("GL_ACCOUNT_NOT_DETAIL", 400, `GL account ${code} is HEADER; only DETAIL accounts accept postings.`);
    }
    if (acc.disabled) {
      throw new BankingError("GL_ACCOUNT_DISABLED", 409, `GL account ${code} is disabled.`);
    }
    if (isManual && !acc.manualEntriesAllowed) {
      throw new BankingError(
        "GL_MANUAL_ENTRY_FORBIDDEN",
        403,
        `Manual journal entries are forbidden on control account ${code} (${acc.name}).`
      );
    }
    glByCode.set(code, acc);
  }

  // Validate per-leg asset compatibility & optional Accounting Rule constraints
  if (ruleRef) {
    if (!ruleSnap || !ruleSnap.exists) {
      throw new BankingError("ACCOUNTING_RULE_NOT_FOUND", 404, `Accounting rule ${input.accountingRuleId} not found.`);
    }
    const rule = ruleSnap.data() as AccountingRuleDoc;
    if (rule.disabled) {
      throw new BankingError("ACCOUNTING_RULE_DISABLED", 409, `Accounting rule ${rule.ruleId} is disabled.`);
    }
    if (rule.officeId !== null && rule.officeId !== officeId) {
      throw new BankingError("ACCOUNTING_RULE_OFFICE_MISMATCH", 400, `Rule ${rule.ruleId} is scoped to office ${rule.officeId}.`);
    }
    const debitLegs = input.legs.filter((l) => l.side === "DEBIT");
    const creditLegs = input.legs.filter((l) => l.side === "CREDIT");
    if (!rule.allowMultipleDebits && debitLegs.length > 1) {
      throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} forbids multiple debit legs.`);
    }
    if (!rule.allowMultipleCredits && creditLegs.length > 1) {
      throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} forbids multiple credit legs.`);
    }
    for (const leg of debitLegs) {
      const acc = glByCode.get(leg.glCode)!;
      if (rule.debitGlCode && leg.glCode !== rule.debitGlCode) {
        throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} requires debit GL ${rule.debitGlCode}.`);
      }
      if (rule.debitTagCode && acc.tagCode !== rule.debitTagCode) {
        throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} requires debit tag ${rule.debitTagCode}.`);
      }
    }
    for (const leg of creditLegs) {
      const acc = glByCode.get(leg.glCode)!;
      if (rule.creditGlCode && leg.glCode !== rule.creditGlCode) {
        throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} requires credit GL ${rule.creditGlCode}.`);
      }
      if (rule.creditTagCode && acc.tagCode !== rule.creditTagCode) {
        throw new BankingError("ACCOUNTING_RULE_VIOLATION", 400, `Rule ${rule.ruleId} requires credit tag ${rule.creditTagCode}.`);
      }
    }
  }

  // Per-Asset Zero-Sum Balance Check + Duplicate-Leg Delta Consolidation
  const assetTotalsMap = new Map<AssetCode, { debit: bigint; credit: bigint }>();
  const consolidatedDeltas = new Map<string, { glCode: string; assetCode: AssetCode; debitDelta: bigint; creditDelta: bigint }>();
  const persistedLegs: JournalLegPersisted[] = [];

  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i];
    const acc = glByCode.get(leg.glCode)!;

    if (!isAssetAllowed(acc.allowedAssets, leg.assetCode)) {
      throw new BankingError(
        "GL_ASSET_NOT_ALLOWED",
        400,
        `Asset ${leg.assetCode} is not permitted on GL account ${leg.glCode} (allowed: ${acc.allowedAssets.join(",")}).`
      );
    }

    const assetAgg = assetTotalsMap.get(leg.assetCode) ?? { debit: 0n, credit: 0n };
    if (leg.side === "DEBIT") assetAgg.debit += leg.amountMinor;
    else assetAgg.credit += leg.amountMinor;
    assetTotalsMap.set(leg.assetCode, assetAgg);

    const balKey = `${officeId}__${leg.glCode}__${leg.assetCode}`;
    const delta = consolidatedDeltas.get(balKey) ?? {
      glCode: leg.glCode,
      assetCode: leg.assetCode,
      debitDelta: 0n,
      creditDelta: 0n,
    };
    if (leg.side === "DEBIT") delta.debitDelta += leg.amountMinor;
    else delta.creditDelta += leg.amountMinor;
    consolidatedDeltas.set(balKey, delta);

    persistedLegs.push({
      lineNo: i + 1,
      glCode: leg.glCode,
      glName: acc.name,
      assetCode: leg.assetCode,
      side: leg.side,
      amountMinor: leg.amountMinor.toString(10),
      memo: leg.memo ?? null,
    });
  }

  // Strict Selinger / Multi-Asset Invariant: EVERY asset present MUST balance to 0n independently
  const assetTotalsSerialized: Record<string, { debitMinor: string; creditMinor: string }> = {};
  for (const [assetCode, agg] of assetTotalsMap.entries()) {
    if (agg.debit !== agg.credit) {
      throw new BankingError(
        "UNBALANCED_JOURNAL_PER_ASSET",
        400,
        `Unbalanced journal for asset ${assetCode}: DR ${agg.debit} !== CR ${agg.credit}.`,
        { assetCode, debitMinor: agg.debit.toString(10), creditMinor: agg.credit.toString(10) }
      );
    }
    assetTotalsSerialized[assetCode] = {
      debitMinor: agg.debit.toString(10),
      creditMinor: agg.credit.toString(10),
    };
  }

  // Map existing balance snapshots by balanceKey
  const existingBalances = new Map<string, GlBalanceDoc | null>();
  for (let i = 0; i < uniqueBalanceKeys.length; i++) {
    existingBalances.set(
      uniqueBalanceKeys[i],
      balanceSnaps[i].exists ? (balanceSnaps[i].data() as GlBalanceDoc) : null
    );
  }

  const nowIso = new Date().toISOString();
  const entryId = `JE-${effectiveDate.replace(/-/g, "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
  const entryRef = epochDoc(db, ctx.tenantId, ctx.epochId, "journal_entries", entryId);

  const entryDoc: JournalEntryDoc = {
    entryId,
    idempotencyKey: input.idempotencyKey,
    officeId,
    effectiveDate,
    postedAtIso: nowIso,
    postedByActorId: ctx.actorId,
    sourceModule: input.sourceModule,
    sourceEntityId: input.sourceEntityId ?? null,
    commandId: input.commandId ?? null,
    accountingRuleId: input.accountingRuleId ?? null,
    isManual,
    description: input.description,
    status: "POSTED",
    reversesTransactionId: input.reversesTransactionId ?? null,
    reversedByTransactionId: null,
    reversedAtIso: null,
    assetTotals: assetTotalsSerialized,
    legs: persistedLegs,
    version: 1,
  };

  const idemDoc: JournalIdempotencyDoc = {
    idempotencyKey: input.idempotencyKey,
    entryId,
    payloadSha256,
    createdAtIso: nowIso,
  };

  // Pre-compute final GlBalanceDoc payloads (AT MOST ONE write per unique balanceKey)
  const balanceWrites: Array<{ ref: FirebaseFirestore.DocumentReference; doc: GlBalanceDoc }> = [];
  for (const [balKey, delta] of consolidatedDeltas.entries()) {
    const prev = existingBalances.get(balKey);
    const acc = glByCode.get(delta.glCode)!;
    const prevDebit = prev ? BigInt(prev.debitTotalMinor) : 0n;
    const prevCredit = prev ? BigInt(prev.creditTotalMinor) : 0n;
    const nextDebit = prevDebit + delta.debitDelta;
    const nextCredit = prevCredit + delta.creditDelta;
    const nextNet = computeNormalNetBalance(acc.normalSide, nextDebit, nextCredit);

    balanceWrites.push({
      ref: epochDoc(db, ctx.tenantId, ctx.epochId, "gl_balances", balKey),
      doc: {
        balanceKey: balKey,
        officeId,
        glCode: delta.glCode,
        assetCode: delta.assetCode,
        debitTotalMinor: nextDebit.toString(10),
        creditTotalMinor: nextCredit.toString(10),
        netBalanceMinor: nextNet.toString(10),
        lastEntryId: entryId,
        lastEffectiveDate: effectiveDate,
        version: (prev?.version ?? 0) + 1,
        updatedAtIso: nowIso,
      },
    });
  }

  return {
    entryId,
    idempotentReplay: false,
    effectiveDate,
    officeId,
    legsCount: persistedLegs.length,
    // --- PHASE 3: WRITES ONLY ---
    commit: (commitTx: FirebaseFirestore.Transaction) => {
      commitTx.set(entryRef, entryDoc);
      commitTx.set(idemRef, idemDoc);
      for (const write of balanceWrites) {
        commitTx.set(write.ref, write.doc);
      }
    },
  };
}

/**
 * Standalone convenience wrapper opening ONE Firestore transaction.
 */
export async function postJournalEntry(
  ctx: ExecutionContext,
  input: PostJournalInput
): Promise<{ entryId: string; idempotentReplay: boolean }> {
  const { db } = getFirebaseAdmin();
  return db.runTransaction(async (tx) => {
    const prepared = await prepareJournalEntryTx(tx, ctx, input);
    prepared.commit(tx);
    return { entryId: prepared.entryId, idempotentReplay: prepared.idempotentReplay };
  });
}
```

### 3.3 Linked Mirror Reversal Engine (`prepareReverseJournalEntryTx`)

```ts
export interface ReverseJournalInput {
  originalEntryId: string;
  idempotencyKey: string;
  reason: string;
  reversalDate?: string; // Defaults to ctx.businessDate
  commandId?: string;
}

export async function prepareReverseJournalEntryTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ReverseJournalInput
): Promise<{
  reversalEntryId: string;
  originalEntryId: string;
  idempotentReplay: boolean;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}> {
  const { db } = getFirebaseAdmin();
  const originalRef = epochDoc(db, ctx.tenantId, ctx.epochId, "journal_entries", input.originalEntryId);
  const originalSnap = await tx.get(originalRef);

  if (!originalSnap.exists) {
    throw new BankingError("JOURNAL_NOT_FOUND", 404, `Journal entry ${input.originalEntryId} does not exist.`);
  }
  const original = originalSnap.data() as JournalEntryDoc;

  if (original.status === "REVERSED" || original.reversedByTransactionId !== null) {
    throw new BankingError(
      "ALREADY_REVERSED",
      409,
      `Journal entry ${original.entryId} was already reversed by ${original.reversedByTransactionId}.`
    );
  }
  if (original.reversesTransactionId !== null) {
    throw new BankingError(
      "CANNOT_REVERSE_REVERSAL",
      409,
      `Journal entry ${original.entryId} is itself a reversal of ${original.reversesTransactionId} and cannot be reversed.`
    );
  }

  const reversalDate = input.reversalDate ?? ctx.businessDate;
  // Also enforce original entry is not inside a closed period
  const latestClosureRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", `${original.officeId}__LATEST`);
  const latestClosureSnap = await tx.get(latestClosureRef);
  if (latestClosureSnap.exists) {
    const closure = latestClosureSnap.data() as { latestClosingDate: string | null };
    if (closure.latestClosingDate && original.effectiveDate <= closure.latestClosingDate) {
      throw new BankingError(
        "ACCOUNTING_CLOSED",
        409,
        `Cannot reverse journal ${original.entryId} dated ${original.effectiveDate} inside closed period <= ${closure.latestClosingDate}.`
      );
    }
  }

  // Flip every leg DEBIT <-> CREDIT verbatim
  const mirrorLegs: JournalLegInput[] = original.legs.map((leg) => ({
    glCode: leg.glCode,
    assetCode: leg.assetCode,
    side: leg.side === "DEBIT" ? "CREDIT" : "DEBIT",
    amountMinor: BigInt(leg.amountMinor),
    memo: `Mirror reversal of ${original.entryId} line ${leg.lineNo}: ${input.reason}`,
  }));

  const preparedMirror = await prepareJournalEntryTx(tx, ctx, {
    idempotencyKey: input.idempotencyKey,
    officeId: original.officeId,
    effectiveDate: reversalDate,
    sourceModule: "REVERSAL",
    sourceEntityId: original.entryId,
    commandId: input.commandId,
    isManual: false, // Mirror reversals bypass manualEntriesAllowed so system journals can be reversed
    description: `Mirror Reversal of ${original.entryId}: ${input.reason}`,
    legs: mirrorLegs,
    reversesTransactionId: original.entryId,
  });

  const nowIso = new Date().toISOString();
  return {
    reversalEntryId: preparedMirror.entryId,
    originalEntryId: original.entryId,
    idempotentReplay: preparedMirror.idempotentReplay,
    commit: (commitTx: FirebaseFirestore.Transaction) => {
      if (preparedMirror.idempotentReplay) return;
      preparedMirror.commit(commitTx);
      commitTx.set(
        originalRef,
        {
          status: "REVERSED",
          reversedByTransactionId: preparedMirror.entryId,
          reversedAtIso: nowIso,
          version: original.version + 1,
        },
        { merge: true }
      );
    },
  };
}
```

### 3.4 Selinger Multi-Asset Conversion Bridge Helper (`1910`)

When a single atomic economic transaction converts between two distinct assets (e.g., `USD` cash exchanged for `GOLD_G` bullion, or `USD` capital advance paired with `SPEC_UNIT` commodity obligation), the Selinger multi-currency/multi-asset trading-account pattern requires each asset to balance independently to `0n` via `1910 Multi-Asset Conversion Bridge`:
- Asset A (`USD`): `DR <Destination_USD>` / `CR 1910 (USD)` (or `DR 1910 (USD)` / `CR <Source_USD>`)
- Asset B (`GOLD_G`): `DR <Destination_GOLD_G>` / `CR 1910 (GOLD_G)` (or `DR 1910 (GOLD_G)` / `CR <Source_GOLD_G>`)
- Because `1910` has `allowedAssets: ["*"]`, `prepareJournalEntryTx` validates `sum(DR_USD) === sum(CR_USD)` AND `sum(DR_GOLD_G) === sum(CR_GOLD_G)` in the same atomic journal entry, while `gl_balances` tracks the exact net position of `1910` per asset.

---

## 4. Exact Debit/Credit Posting Tables (Core Ledger Patterns & Mirror Reversals)

| # | Lifecycle Event | Asset | Debit GL Role / Code | Credit GL Role / Code | Exact Mirror Reversal (`POSTED -> REVERSED`) |
| :---: | :--- | :---: | :--- | :--- | :--- |
| 1 | Manual Journal Entry (e.g. Operating Expense Payment) | `USD` | `5230` General Operating & Trading Loss Exp | `1130` Central Bank Reserve & Clearing | `DR 1130` / `CR 5230` (exact amount) |
| 2 | Opening Balance Injection (Cash & Bullion) | `USD` / `GOLD_G` | `1110` Main Vault Cash & Bullion | `1930` Opening Balance Transfer Contra | `DR 1930` / `CR 1110` |
| 3 | Procurement GRN Duplicate-Leg Clearing (`1430` DR+CR in same JE) | `USD` | `1430` Goods-in-Transit Clearing (`+X`), `1410` Bank-Owned Warehouse Inventory (`+X`) | `2210` Trade Supplier AP (`+X`), `1430` Goods-in-Transit Clearing (`+X`) | `DR 2210 (+X), DR 1430 (+X)` / `CR 1430 (+X), CR 1410 (+X)` |
| 4 | Selinger Multi-Asset Bullion Purchase (`USD` -> `GOLD_G` via `1910`) | `USD` + `GOLD_G` | `1910` Bridge (`USD` = `priceUsd`), `1110` Main Vault (`GOLD_G` = `grams`) | `1110` Main Vault (`USD` = `priceUsd`), `1910` Bridge (`GOLD_G` = `grams`) | `DR 1110 (USD), DR 1910 (GOLD_G)` / `CR 1910 (USD), CR 1110 (GOLD_G)` |
| 5 | Allowance for Impairment Provision (Contra-Asset `1310`) | `USD` | `5110` Financing Loss Provision Exp | `1310` Allowance for Impairment Losses (`CREDIT` normal) | `DR 1310` / `CR 5110` |

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-02-01` — Multi-Leg Journal (>6 Legs: 8-Leg Complex Settlement)
- **Pre-State:** `businessDate = "2026-01-15"`, no `GLClosure`, all GL balances `0n`.
- **Input (`PostJournalInput`, `sourceModule: "MURABAHA"`, `isManual: false`, 8 legs, all `USD`):**
  1. `DR 1110` Main Vault: `125000n` (`$1,250.00`)
  2. `DR 2310` Unearned Murabaha Margin: `20000n` (`$200.00`)
  3. `CR 1210` Murabaha Principal Recv: `100000n` (`$1,000.00`)
  4. `CR 1215` Murabaha Deferred Margin Recv: `20000n` (`$200.00`)
  5. `CR 4110` Recognized Murabaha Margin Income: `20000n` (`$200.00`)
  6. `CR 2410` Ta'zir Charity Pool: `3000n` (`$30.00`)
  7. `CR 4230` Ta'widh Actual Recovery Income: `1500n` (`$15.00`)
  8. `CR 2140` Customer Overpayment Liab: `500n` (`$5.00`)
- **Assertions:**
  - `sum(DR_USD) = 125000n + 20000n = 145000n`
  - `sum(CR_USD) = 100000n + 20000n + 20000n + 3000n + 1500n + 500n = 145000n`
  - `entry.legs.length === 8`, `entry.status === "POSTED"`, `gl_balances` updated atomically across all 8 unique balance docs.

### `GV-02-02` — GRN Duplicate-Leg `1430` DR+CR Consolidation
- **Pre-State:** `HO-001__1430__USD` has `debitTotalMinor: "0"`, `creditTotalMinor: "0"`, `netBalanceMinor: "0"`.
- **Input (4 legs, `USD`, `1430` appears TWICE on opposite sides):**
  - Leg 1: `DR 1430` `500000n` (`$5,000.00` — Goods received into transit)
  - Leg 2: `CR 2210` `500000n` (`$5,000.00` — Supplier AP accrued)
  - Leg 3: `DR 1410` `500000n` (`$5,000.00` — Warehouse putaway)
  - Leg 4: `CR 1430` `500000n` (`$5,000.00` — Clear transit)
- **Assertions:**
  - `uniqueGlCodes === ["1410", "1430", "2210"]` (3 docs read via `tx.getAll`, NOT 4).
  - `consolidatedDeltas.get("HO-001__1430__USD") === { debitDelta: 500000n, creditDelta: 500000n }`.
  - Exactly ONE `tx.set` issued for `HO-001__1430__USD`, resulting in `debitTotalMinor: "500000"`, `creditTotalMinor: "500000"`, `netBalanceMinor: "0"`, `version: 1`.
  - `HO-001__1410__USD.netBalanceMinor === "500000"`, `HO-001__2210__USD.netBalanceMinor === "500000"`.

### `GV-02-03` — Selinger Multi-Asset `USD` <-> `GOLD_G` Conversion Bridge (`1910`)
- **Input (4 legs across 2 assets: bank buys `10.000 g` gold for `$850.00`):**
  - Leg 1 (`USD`): `DR 1910` `85000n` (`$850.00`)
  - Leg 2 (`USD`): `CR 1110` `85000n` (`$850.00`)
  - Leg 3 (`GOLD_G`): `DR 1110` `10000n` (`10.000 g`)
  - Leg 4 (`GOLD_G`): `CR 1910` `10000n` (`10.000 g`)
- **Assertions:**
  - Per-asset check passes: `USD` (`85000n === 85000n`) AND `GOLD_G` (`10000n === 10000n`).
  - `HO-001__1110__USD.netBalanceMinor === "-85000"` (or reduced by `85000n` from prior vault balance); `HO-001__1110__GOLD_G.netBalanceMinor === "10000"`.
  - `HO-001__1910__USD.netBalanceMinor === "85000"`; `HO-001__1910__GOLD_G.netBalanceMinor === "-10000"`.
  - **Negative Check:** Removing Leg 4 throws `UNBALANCED_JOURNAL_PER_ASSET` (`assetCode: "GOLD_G"`, `debitMinor: "10000"`, `creditMinor: "0"`).

### `GV-02-04` — `GLClosure` Date-Lock Rejection (`ACCOUNTING_CLOSED`)
- **Pre-State:** `gl_closures/HO-001__LATEST = { latestClosingDate: "2026-01-14" }`, `ctx.businessDate = "2026-01-15"`.
- **Input:**
  - Case A: `effectiveDate = "2026-01-14"` (equal to closing date)
  - Case B: `effectiveDate = "2026-01-10"` (before closing date)
  - Case C: `effectiveDate = "2026-01-15"` (strictly after closing date)
- **Assertions:**
  - Case A & Case B throw `BankingError` with `code === "ACCOUNTING_CLOSED"`, `httpStatus === 409`; zero Firestore writes committed.
  - Case C succeeds (`status === "POSTED"`).

### `GV-02-05` — Linked Mirror Reversal & Double-Reversal Rejection
- **Pre-State:** `JE-20260115-ABCD1234` (`status: "POSTED"`, `DR 5230 15000n` / `CR 1130 15000n`, `effectiveDate: "2026-01-15"`).
- **Inputs:**
  1. Call `prepareReverseJournalEntryTx` on `JE-20260115-ABCD1234` (`reason: "Duplicate entry"`, `idempotencyKey: "rev-01"`).
  2. Call `prepareReverseJournalEntryTx` a second time on `JE-20260115-ABCD1234` (`idempotencyKey: "rev-02"`).
  3. Call `prepareReverseJournalEntryTx` on the newly created reversal entry (`idempotencyKey: "rev-03"`).
- **Assertions:**
  1. First reversal commits mirror entry `JE-REV`: `DR 1130 15000n` / `CR 5230 15000n`, `reversesTransactionId === "JE-20260115-ABCD1234"`; original updated to `status === "REVERSED"`, `reversedByTransactionId === JE-REV.entryId`. Net balances on `5230` and `1130` return to `0n`.
  2. Second reversal on original throws `ALREADY_REVERSED` (`409`).
  3. Reversal attempt on `JE-REV` throws `CANNOT_REVERSE_REVERSAL` (`409`).

### `GV-02-06` — Contra-Asset (`1300`/`1310`/`1320`) Recursive `HEADER` Balance Rollup
- **Pre-State (`HO-001`, `USD` DETAIL balances in their own `normalSide`):**
  - `1110` (`DEBIT` normal): `5000000n` (`$50,000.00`)
  - `1210` (`DEBIT` normal): `3000000n` (`$30,000.00`)
  - `1310` (`CREDIT` normal, Contra-Asset): `250000n` (`$2,500.00`)
  - `1320` (`CREDIT` normal, Contra-Asset): `50000n` (`$500.00`)
  - `1510` (`DEBIT` normal): `1000000n` (`$10,000.00`)
- **Intermediate Rollups & Expected Output (`buildCoaRollupTree`):**
  - `1100` (`DEBIT`): `5000000n`
  - `1200` (`DEBIT`): `3000000n`
  - `1300` (`CREDIT`): `250000n + 50000n = 300000n` (same `normalSide` = `CREDIT`, added)
  - `1000` (`DEBIT`): `5000000n (1100) + 3000000n (1200) - 300000n (1300 Contra-Asset negated!) + 1000000n (1510) = 8700000n` (`$87,000.00` net assets).
