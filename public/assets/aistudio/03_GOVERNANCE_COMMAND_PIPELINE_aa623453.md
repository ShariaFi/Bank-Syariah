# Spec 03 — Server-Side Governance: CommandSource Pipeline, 4-Eyes Maker-Checker, Hash-Chained Audit, GLClosure & Non-Nested COB Engine

**Spec Version:** V3 Full-Depth Implementation Blueprint  
**Domain Provenance:** Apache Fineract Module 02 (CommandSource, Maker-Checker, Idempotency, Business Date, GLClosure) + Module 03 (Close-of-Business Batch Engine)  
**Cross-Spec Authority:** Strictly bound to `the locked V3 architecture baseline` (all 49 canonical `ENTITY:ACTION` keys listed verbatim; zero nested Firestore transactions).

---

## 1. Complete TypeScript Interfaces, Enums, Firestore Schemas & Canonical Command Matrix

### 1.1 Governance Enums & 3-Collection Schemas (`src/modules/governance/types.ts`)

```ts
import "server-only";
import type { AssetCode } from "@/lib/money";
import type { ExecutionContext } from "@/lib/context";

export type IdempotencyClaimState =
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED_RECOVERABLE";

export type CommandStatus =
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "PROCESSED"
  | "REJECTED"
  | "ERROR";

export type CommandExecutionMode =
  | "SINGLE_TX_HANDLER" // Executed inside dispatchCommand / approveCommand single db.runTransaction
  | "MULTI_TX_ORCHESTRATOR"; // Runs outside single-tx wrapper (BUSINESS_DATE:ADVANCE, INVESTMENT_POOL:SETTLE_BATCH)

export type MakerCheckerPolicyMode =
  | "DISABLED" // Direct execution; audited in command_audit_logs
  | "ALWAYS_REQUIRED" // Always stages AWAITING_APPROVAL (threshold = 0n)
  | "THRESHOLD_GATED"; // Stages AWAITING_APPROVAL when |amountMinor| >= thresholdMinor

/**
 * Collection 1: tenants/{tenantId}/epochs/{epochId}/idempotency_claims/{sha256ScopeKey}
 * sha256ScopeKey = sha256Hex(`${commandKey}::${officeId}::${idempotencyKey}`)
 */
export interface IdempotencyClaimDoc {
  claimKey: string; // sha256ScopeKey
  idempotencyKey: string;
  commandKey: string;
  officeId: string;
  requestSha256: string; // sha256Hex(canonicalizeJson(payload))
  state: IdempotencyClaimState;
  commandId: string;
  responseStatus: number | null; // 200, 202, 4xx
  responseBodyJson: string | null; // Raw serialized JSON for byte-identical replay
  createdAtIso: string;
  updatedAtIso: string;
}

/**
 * Collection 2: tenants/{tenantId}/epochs/{epochId}/command_sources/{commandId}
 * Physical DELETE is strictly forbidden across the entire codebase.
 */
export interface CommandSourceDoc {
  commandId: string; // "CMD-20260115-XXXXXXXX"
  idempotencyKey: string;
  commandKey: string; // Canonical ENTITY:ACTION key
  payloadJson: string; // Canonicalized JSON string
  payloadSha256: string;
  makerId: string; // Actor who submitted the command
  checkerId: string | null; // Actor who approved or rejected (MUST !== makerId)
  status: CommandStatus;
  businessDate: string; // YYYY-MM-DD at submission time
  officeId: string;
  tenantId: string;
  amountMinor: string | null; // BigInt decimal string for threshold evaluation
  assetCode: AssetCode | null;
  expectedVersion: number | null;
  resultBodyJson: string | null;
  rejectionReason: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  submittedAtIso: string;
  resolvedAtIso: string | null;
  version: number;
}

/**
 * Collection 3: tenants/{tenantId}/epochs/{epochId}/command_audit_logs/{paddedSeq}_{auditId}
 * Append-only cryptographic hash chain. Zero updates, zero deletes.
 */
export interface CommandAuditLogDoc {
  auditSeq: number; // Strictly monotonic 1, 2, 3, ...
  auditId: string; // UUID v4 prefix
  commandId: string;
  commandKey: string;
  eventType:
    | "DIRECT_EXECUTED"
    | "STAGED_FOR_APPROVAL"
    | "APPROVED_AND_EXECUTED"
    | "REJECTED"
    | "ORCHESTRATOR_COMPLETED"
    | "FAILED";
  actorId: string;
  makerId: string;
  checkerId: string | null;
  officeId: string;
  businessDate: string;
  payloadSha256: string;
  prevHash: string; // "GENESIS" for auditSeq === 1, else prior entryHash
  entryHash: string; // sha256Hex(canonicalizeJson({ auditSeq, commandId, commandKey, eventType, actorId, businessDate, payloadSha256, prevHash }))
  timestampIso: string;
}

/**
 * Sentinel: tenants/{tenantId}/epochs/{epochId}/meta/audit_head
 * Enables O(1) hash-chain extension inside Firestore transactions without scanning command_audit_logs.
 */
export interface AuditHeadDoc {
  lastAuditSeq: number; // 0 at epoch genesis
  lastEntryHash: string; // "GENESIS" at epoch genesis
  updatedAtIso: string;
}

/**
 * Collection: tenants/{tenantId}/epochs/{epochId}/maker_checker_configs/{commandKey}
 */
export interface MakerCheckerConfigDoc {
  commandKey: string;
  executionMode: CommandExecutionMode;
  policyMode: MakerCheckerPolicyMode;
  thresholdMinor: string; // BigInt decimal string ("0" for ALWAYS_REQUIRED or DISABLED)
  thresholdAsset: AssetCode; // "USD"
  updatedByActorId: string;
  updatedAtIso: string;
  version: number;
}

/**
 * Collection: tenants/{tenantId}/epochs/{epochId}/gl_closures/{officeId}__{closingDate}
 * Plus Sentinel: tenants/{tenantId}/epochs/{epochId}/gl_closures/{officeId}__LATEST
 */
export interface GlClosureDoc {
  closureId: string; // "${officeId}__${closingDate}"
  officeId: string;
  closingDate: string; // YYYY-MM-DD
  comments: string | null;
  createdByActorId: string;
  createdAtIso: string;
  active: boolean; // false when reopened via GL_CLOSURE:DELETE
  reopenedByActorId: string | null;
  reopenedAtIso: string | null;
  version: number;
}

export interface GlClosureLatestSentinelDoc {
  officeId: string;
  latestClosingDate: string | null; // null when no active closures remain
  latestClosureId: string | null;
  activeClosureDates: string[]; // Sorted ascending ISO dates for O(1) rollback on GL_CLOSURE:DELETE
  version: number;
  updatedAtIso: string;
}

/**
 * Non-Nested 2-Phase Command Handler Contract (src/lib/registry/command-handlers.ts)
 */
export interface TwoPhaseCommandHandler<TPayload = unknown, TResult = unknown> {
  prepare: (
    tx: FirebaseFirestore.Transaction,
    ctx: ExecutionContext,
    payload: TPayload,
    commandId: string
  ) => Promise<{
    result: TResult;
    commit: (tx: FirebaseFirestore.Transaction) => void;
  }>;
}

export interface DispatchCommandOptions {
  idempotencyKey: string;
  amountMinor?: bigint; // Explicit threshold-evaluated amount (or |varianceMinor| for TELLER_SHIFT:CLOSE)
  assetCode?: AssetCode;
  expectedVersion?: number;
}

export interface DispatchCommandResult<TResult = unknown> {
  commandId: string;
  status: "PROCESSED" | "AWAITING_APPROVAL";
  idempotentReplay: boolean;
  result?: TResult;
}

/**
 * EOD COB Hook Contract (src/modules/governance/business-date-service.ts)
 */
export interface EodCobHookResult {
  hookName: string;
  processedCount: number;
  skippedCount: number;
  journalsPosted: number;
}

export type EodCobHook = (ctx: ExecutionContext) => Promise<EodCobHookResult>;
```

### 1.2 Canonical 49-Key `ENTITY:ACTION` Command Registry & Maker-Checker Threshold Matrix (Verbatim from `the locked V3 architecture baseline`)

Every command key below is seeded into `maker_checker_configs/{commandKey}` at epoch bootstrap with ZERO drift from `the locked V3 architecture baseline`:

| # | Domain | Canonical `commandKey` (Verbatim) | Execution Mode | Default MC Policy | Default Threshold (`USD` minor) |
| :-: | :--- | :--- | :--- | :--- | :---: |
| 1 | Ledger & Rules | `JOURNAL:POST_MANUAL` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `500000n` (`$5,000.00`) |
| 2 | Ledger & Rules | `JOURNAL:REVERSE` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `500000n` (`$5,000.00`) |
| 3 | Ledger & Rules | `COA:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 4 | Ledger & Rules | `COA:UPDATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 5 | Ledger & Rules | `ACCOUNTING_RULE:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 6 | Ledger & Rules | `GL_CLOSURE:CREATE` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 7 | Ledger & Rules | `GL_CLOSURE:DELETE` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 8 | Ledger & Rules | `BUSINESS_DATE:ADVANCE` | `MULTI_TX_ORCHESTRATOR` | `DISABLED` | `0n` |
| 9 | Ledger & Rules | `MAKER_CHECKER:UPDATE_CONFIG` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 10 | Products & Parties | `PRODUCT_MAPPING:UPSERT` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 11 | Products & Parties | `OFFICE:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 12 | Products & Parties | `PARTY:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 13 | Products & Parties | `PARTY:TRANSITION_STATUS` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 14 | Products & Parties | `SUPPLIER:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 15 | Products & Parties | `SUPPLIER:VERIFY` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 16 | Procurement | `PROCUREMENT_PO:CREATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 17 | Procurement | `PROCUREMENT_PO:APPROVE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 18 | Procurement | `PROCUREMENT_PO:RECEIVE_GOODS` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 19 | Procurement | `PROCUREMENT_PO:SETTLE_SUPPLIER` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `1000000n` (`$10,000.00`) |
| 20 | Procurement | `PROCUREMENT_PO:CANCEL` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 21 | Deposits & Teller | `TELLER_VAULT:FUND_VAULT` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 22 | Deposits & Teller | `TELLER_VAULT:ALLOCATE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 23 | Deposits & Teller | `TELLER_SHIFT:OPEN` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 24 | Deposits & Teller | `TELLER_SHIFT:CLOSE` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `5000n` (`$50.00` `\|variance\|`) |
| 25 | Deposits & Teller | `DEPOSIT:OPEN` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 26 | Deposits & Teller | `DEPOSIT:TX` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 27 | Deposits & Teller | `DEPOSIT:PLACE_HOLD` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 28 | Deposits & Teller | `DEPOSIT:RELEASE_HOLD` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 29 | Deposits & Teller | `DEPOSIT:TRANSITION_STATUS` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 30 | Murabaha | `MURABAHA_CONTRACT:EXECUTE` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `2500000n` (`$25,000.00`) |
| 31 | Murabaha | `MURABAHA_CONTRACT:REPAY` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 32 | Murabaha | `MURABAHA_CONTRACT:EARLY_SETTLE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 33 | Murabaha | `MURABAHA_CONTRACT:REVERSE_TX` | `SINGLE_TX_HANDLER` | `THRESHOLD_GATED` | `500000n` (`$5,000.00`) |
| 34 | Murabaha | `MURABAHA_CONTRACT:ACCRUE_MARGIN` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 35 | Murabaha | `MURABAHA_CONTRACT:APPLY_OVERDUE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 36 | Murabaha | `MURABAHA_CONTRACT:PROVISION_PAR` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 37 | Murabaha | `MURABAHA_CONTRACT:RESCHEDULE` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 38 | Murabaha | `MURABAHA_CONTRACT:WRITE_OFF` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 39 | Murabaha | `MURABAHA_CONTRACT:RECOVER_WRITEOFF` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 40 | Salam | `SALAM_CONTRACT:EXECUTE_ADVANCE` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 41 | Salam | `SALAM_CONTRACT:FULFILL_DELIVERY` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 42 | Salam | `SALAM_INVENTORY:SPOT_SALE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 43 | Salam | `SALAM_CONTRACT:EXTEND_MATURITY` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 44 | Salam | `SALAM_CONTRACT:DECLARE_DEFAULT` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 45 | Salam | `SALAM_CONTRACT:CANCEL_REFUND` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 46 | Investment & Equity | `INVESTMENT_POOL:SUBSCRIBE` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 47 | Investment & Equity | `INVESTMENT_POOL:REDEEM` | `SINGLE_TX_HANDLER` | `DISABLED` | `0n` |
| 48 | Investment & Equity | `INVESTMENT_POOL:DECLARE_DISTRIBUTION` | `SINGLE_TX_HANDLER` | `ALWAYS_REQUIRED` | `0n` |
| 49 | Investment & Equity | `INVESTMENT_POOL:SETTLE_BATCH` | `MULTI_TX_ORCHESTRATOR` | `DISABLED` | `0n` |

---

## 2. Complete State Transition Matrix

### 2.1 `CommandSource` Lifecycle (`command_sources/{commandId}`)

| Current State | Trigger | Next State | Mandatory Guards | Error Code (If Rejected) |
| :--- | :--- | :--- | :--- | :--- |
| `[ABSENT]` | `dispatchCommand` (MC not required) | `PROCESSED` | `dayStatus === "OPEN"` (unless `BUSINESS_DATE:ADVANCE`); handler registered; idempotency claim clean; `handler.prepare` succeeds; single tx commits domain writes + `command_sources` + `idempotency_claims` + `command_audit_logs` + `meta/audit_head` | `BUSINESS_DAY_EOD_LOCKED` (409), `UNKNOWN_COMMAND_KEY` (400), `IDEMPOTENCY_PAYLOAD_MISMATCH` (409) |
| `[ABSENT]` | `dispatchCommand` (MC required by policy/threshold) | `AWAITING_APPROVAL` | Zero domain writes; persists `command_sources` (`AWAITING_APPROVAL`), `idempotency_claims` (`COMPLETED` with 202 body), and `command_audit_logs` (`STAGED_FOR_APPROVAL`) | `IDEMPOTENCY_PAYLOAD_MISMATCH` (409) |
| `AWAITING_APPROVAL` | `approveCommand(ctx, commandId)` | `PROCESSED` | `cmd.status === "AWAITING_APPROVAL"`; **`cmd.makerId !== ctx.actorId`** (strict 4-eyes, ZERO super-user bypass); `dayStatus === "OPEN"`; single tx runs `handler.prepare` -> `handler.commit` + `command_sources` (`PROCESSED`, `checkerId`, `version + 1`) + `command_audit_logs` (`APPROVED_AND_EXECUTED`) + `meta/audit_head` | `COMMAND_NOT_FOUND` (404), `COMMAND_NOT_AWAITING_APPROVAL` (409), `SELF_APPROVAL_FORBIDDEN` (403) |
| `AWAITING_APPROVAL` | `rejectCommand(ctx, commandId, reason)` | `REJECTED` | `cmd.status === "AWAITING_APPROVAL"`; `cmd.makerId !== ctx.actorId`; non-empty `reason` (<= 500 chars); stamps `checkerId`, `rejectionReason`, appends `command_audit_logs` (`REJECTED`) | `SELF_APPROVAL_FORBIDDEN` (403), `INVALID_REJECTION_REASON` (400) |
| `PROCESSED` / `REJECTED` | Any approval, rejection, or deletion attempt | Unchanged (terminal) | Terminal state; physical DELETE forbidden | `COMMAND_NOT_AWAITING_APPROVAL` (409) |

### 2.2 `IdempotencyClaim` Lifecycle (`idempotency_claims/{sha256ScopeKey}`)

| Existing State | Incoming Request Condition | Outcome |
| :--- | :--- | :--- |
| `[ABSENT]` | New `idempotencyKey` | Proceeds to execute or stage command and writes `COMPLETED` atomically |
| `COMPLETED` | `incomingSha256 === existing.requestSha256` | Returns cached `responseBodyJson` verbatim with `idempotentReplay: true` (ZERO handler execution) |
| `COMPLETED` | `incomingSha256 !== existing.requestSha256` | Throws `409 IDEMPOTENCY_PAYLOAD_MISMATCH` |
| `PROCESSING` | Concurrent duplicate request | Throws `409 IDEMPOTENCY_IN_PROGRESS` |
| `FAILED_RECOVERABLE` | Original key moved to `<key>_RE<cmdSeq>` (or `sha256[0:40]_RE<cmdSeq>` if > 255 chars) | Original key is freed for clean client retry |

### 2.3 `GLClosure` & `BusinessDayStatus` Lifecycles

| Entity | Current State | Trigger | Next State | Mandatory Guards | Error Code |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GLClosure` | `latestClosingDate = D0` (or `null`) | `GL_CLOSURE:CREATE(closingDate = D1)` | `latestClosingDate = D1` | `D1 <= ctx.businessDate`; `D0 === null \|\| D1 > D0`; `(officeId, D1)` not already active | `GL_CLOSURE_FUTURE_DATE` (400), `GL_CLOSURE_BEFORE_LATEST` (409), `GL_CLOSURE_DUPLICATE` (409) |
| `GLClosure` | `latestClosingDate = D1`, prior `D0` | `GL_CLOSURE:DELETE(closingDate = D1)` | `latestClosingDate = D0` (or `null`) | Target closure MUST equal `latestClosingDate` for `officeId` | `GL_CLOSURE_NOT_FOUND` (404), `GL_CLOSURE_NOT_LATEST` (409) |
| `BusinessDay` | `OPEN` (`businessDate = D`, `cobDate = D - 1`) | `advanceBusinessDay()` Tx 1 | `EOD_RUNNING` | `meta/active.status === "OPEN"` (CAS); zero active `EOD_RUNNING` lock | `BUSINESS_DAY_NOT_OPEN` (409) |
| `BusinessDay` | `EOD_RUNNING` | `advanceBusinessDay()` Tx 2 (after all hooks succeed) | `OPEN` (`businessDate = D + 1`, `cobDate = D`, `dateEpoch + 1`) | `meta/active.status === "EOD_RUNNING"` (CAS) | `EOD_NOT_RUNNING` (409) |
| `BusinessDay` | `EOD_RUNNING` | Hook failure during COB | `OPEN` (`businessDate = D` unchanged) | Recovery transaction reverts `status: "EOD_RUNNING" -> "OPEN"` and logs `FAILED` audit entry so operator can fix and retry | `COB_HOOK_EXECUTION_FAILED` (500) |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.1 O(1) Hash-Chained Audit Log Appender (`appendHashChainedAuditTx`)

```ts
import "server-only";
import { randomUUID } from "node:crypto";
import { epochDoc, getFirebaseAdmin } from "@/lib/firebase-admin";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";

export function buildAuditChainWrites(
  db: FirebaseFirestore.Firestore,
  ctx: ExecutionContext,
  auditHeadSnap: FirebaseFirestore.DocumentSnapshot,
  entry: Omit<CommandAuditLogDoc, "auditSeq" | "auditId" | "prevHash" | "entryHash" | "timestampIso">
): {
  auditLogRef: FirebaseFirestore.DocumentReference;
  auditLogDoc: CommandAuditLogDoc;
  auditHeadRef: FirebaseFirestore.DocumentReference;
  auditHeadDoc: AuditHeadDoc;
} {
  const headData: AuditHeadDoc = auditHeadSnap.exists
    ? (auditHeadSnap.data() as AuditHeadDoc)
    : { lastAuditSeq: 0, lastEntryHash: "GENESIS", updatedAtIso: "" };

  const nextSeq = headData.lastAuditSeq + 1;
  const prevHash = headData.lastEntryHash;
  const auditId = randomUUID().slice(0, 8).toUpperCase();
  const timestampIso = new Date().toISOString();

  const hashMaterial = canonicalizeJson({
    auditSeq: nextSeq,
    commandId: entry.commandId,
    commandKey: entry.commandKey,
    eventType: entry.eventType,
    actorId: entry.actorId,
    businessDate: entry.businessDate,
    payloadSha256: entry.payloadSha256,
    prevHash,
  });
  const entryHash = sha256Hex(hashMaterial);

  const paddedSeq = String(nextSeq).padStart(10, "0");
  const auditLogRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "command_audit_logs",
    `${paddedSeq}_${auditId}`
  );
  const auditHeadRef = epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head");

  const auditLogDoc: CommandAuditLogDoc = {
    auditSeq: nextSeq,
    auditId,
    ...entry,
    prevHash,
    entryHash,
    timestampIso,
  };

  const auditHeadDoc: AuditHeadDoc = {
    lastAuditSeq: nextSeq,
    lastEntryHash: entryHash,
    updatedAtIso: timestampIso,
  };

  return { auditLogRef, auditLogDoc, auditHeadRef, auditHeadDoc };
}
```

### 3.2 `dispatchCommand`, `approveCommand`, and `rejectCommand` (`src/modules/governance/command-pipeline.ts`)

```ts
import "server-only";
import { randomUUID } from "node:crypto";
import { epochDoc, getFirebaseAdmin } from "@/lib/firebase-admin";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { serializeBigInts } from "@/lib/money";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";

function evaluateRequiresApproval(
  config: MakerCheckerConfigDoc | null,
  amountMinor: bigint | undefined
): boolean {
  if (!config || config.policyMode === "DISABLED") return false;
  if (config.policyMode === "ALWAYS_REQUIRED") return true;
  // THRESHOLD_GATED
  const threshold = BigInt(config.thresholdMinor);
  const evalAmt = amountMinor === undefined ? 0n : amountMinor < 0n ? -amountMinor : amountMinor;
  return evalAmt >= threshold;
}

export async function dispatchCommand<TPayload, TResult>(
  ctx: ExecutionContext,
  commandKey: string,
  payload: TPayload,
  opts: DispatchCommandOptions
): Promise<DispatchCommandResult<TResult>> {
  if (ctx.dayStatus === "EOD_RUNNING" && commandKey !== "BUSINESS_DATE:ADVANCE") {
    throw new BankingError(
      "BUSINESS_DAY_EOD_LOCKED",
      409,
      "Cannot dispatch domain commands while End-of-Day COB pipeline is running."
    );
  }
  if (!opts.idempotencyKey || opts.idempotencyKey.trim().length === 0) {
    throw new BankingError("MISSING_IDEMPOTENCY_KEY", 400, "Command dispatch requires an idempotencyKey.");
  }

  const handler = COMMAND_HANDLERS[commandKey];
  if (!handler) {
    throw new BankingError("UNKNOWN_COMMAND_KEY", 400, `No command handler registered for "${commandKey}".`);
  }

  const { db } = getFirebaseAdmin();
  const payloadJson = canonicalizeJson(payload);
  const payloadSha256 = sha256Hex(payloadJson);
  const claimKey = sha256Hex(`${commandKey}::${ctx.officeId}::${opts.idempotencyKey}`);

  const claimRef = epochDoc(db, ctx.tenantId, ctx.epochId, "idempotency_claims", claimKey);
  const configRef = epochDoc(db, ctx.tenantId, ctx.epochId, "maker_checker_configs", commandKey);
  const auditHeadRef = epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head");

  return db.runTransaction(async (tx) => {
    // --- PHASE 1: READ CLAIM, POLICY CONFIG, AND AUDIT HEAD ---
    const [claimSnap, configSnap, auditHeadSnap] = await tx.getAll(claimRef, configRef, auditHeadRef);

    if (claimSnap.exists) {
      const existingClaim = claimSnap.data() as IdempotencyClaimDoc;
      if (existingClaim.requestSha256 !== payloadSha256) {
        throw new BankingError(
          "IDEMPOTENCY_PAYLOAD_MISMATCH",
          409,
          `Idempotency key "${opts.idempotencyKey}" for ${commandKey} was already used with a different payload.`
        );
      }
      if (existingClaim.state === "PROCESSING") {
        throw new BankingError(
          "IDEMPOTENCY_IN_PROGRESS",
          409,
          `Command ${existingClaim.commandId} is currently executing.`
        );
      }
      if (existingClaim.state === "COMPLETED" && existingClaim.responseBodyJson) {
        const parsed = JSON.parse(existingClaim.responseBodyJson) as DispatchCommandResult<TResult>;
        return { ...parsed, idempotentReplay: true };
      }
    }

    const config = configSnap.exists ? (configSnap.data() as MakerCheckerConfigDoc) : null;
    if (config?.executionMode === "MULTI_TX_ORCHESTRATOR") {
      throw new BankingError(
        "USE_DIRECT_ORCHESTRATOR",
        400,
        `Command ${commandKey} is a multi-transaction orchestrator and must be invoked via its dedicated orchestrator entry point.`
      );
    }

    const requiresApproval = evaluateRequiresApproval(config, opts.amountMinor);
    const commandId = `CMD-${ctx.businessDate.replace(/-/g, "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
    const commandRef = epochDoc(db, ctx.tenantId, ctx.epochId, "command_sources", commandId);
    const nowIso = new Date().toISOString();

    if (requiresApproval) {
      // --- STAGE FOR 4-EYES APPROVAL (ZERO DOMAIN WRITES) ---
      const responsePayload: DispatchCommandResult<TResult> = {
        commandId,
        status: "AWAITING_APPROVAL",
        idempotentReplay: false,
      };
      const responseBodyJson = JSON.stringify(responsePayload);

      const cmdDoc: CommandSourceDoc = {
        commandId,
        idempotencyKey: opts.idempotencyKey,
        commandKey,
        payloadJson,
        payloadSha256,
        makerId: ctx.actorId,
        checkerId: null,
        status: "AWAITING_APPROVAL",
        businessDate: ctx.businessDate,
        officeId: ctx.officeId,
        tenantId: ctx.tenantId,
        amountMinor: opts.amountMinor !== undefined ? opts.amountMinor.toString(10) : null,
        assetCode: opts.assetCode ?? null,
        expectedVersion: opts.expectedVersion ?? null,
        resultBodyJson: null,
        rejectionReason: null,
        errorCode: null,
        errorMessage: null,
        submittedAtIso: nowIso,
        resolvedAtIso: null,
        version: 1,
      };

      const claimDoc: IdempotencyClaimDoc = {
        claimKey,
        idempotencyKey: opts.idempotencyKey,
        commandKey,
        officeId: ctx.officeId,
        requestSha256: payloadSha256,
        state: "COMPLETED",
        commandId,
        responseStatus: 202,
        responseBodyJson,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };

      const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
        commandId,
        commandKey,
        eventType: "STAGED_FOR_APPROVAL",
        actorId: ctx.actorId,
        makerId: ctx.actorId,
        checkerId: null,
        officeId: ctx.officeId,
        businessDate: ctx.businessDate,
        payloadSha256,
      });

      tx.set(commandRef, cmdDoc);
      tx.set(claimRef, claimDoc);
      tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
      tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
      return responsePayload;
    }

    // --- DIRECT SINGLE-TX EXECUTION (PHASE 1/2 PREPARE -> PHASE 3 COMMIT) ---
    const prepared = await handler.prepare(tx, ctx, payload, commandId);
    const serializedResult = serializeBigInts(prepared.result) as TResult;
    const responsePayload: DispatchCommandResult<TResult> = {
      commandId,
      status: "PROCESSED",
      idempotentReplay: false,
      result: serializedResult,
    };
    const responseBodyJson = JSON.stringify(responsePayload);

    const cmdDoc: CommandSourceDoc = {
      commandId,
      idempotencyKey: opts.idempotencyKey,
      commandKey,
      payloadJson,
      payloadSha256,
      makerId: ctx.actorId,
      checkerId: null,
      status: "PROCESSED",
      businessDate: ctx.businessDate,
      officeId: ctx.officeId,
      tenantId: ctx.tenantId,
      amountMinor: opts.amountMinor !== undefined ? opts.amountMinor.toString(10) : null,
      assetCode: opts.assetCode ?? null,
      expectedVersion: opts.expectedVersion ?? null,
      resultBodyJson: JSON.stringify(serializedResult),
      rejectionReason: null,
      errorCode: null,
      errorMessage: null,
      submittedAtIso: nowIso,
      resolvedAtIso: nowIso,
      version: 1,
    };

    const claimDoc: IdempotencyClaimDoc = {
      claimKey,
      idempotencyKey: opts.idempotencyKey,
      commandKey,
      officeId: ctx.officeId,
      requestSha256: payloadSha256,
      state: "COMPLETED",
      commandId,
      responseStatus: 200,
      responseBodyJson,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey,
      eventType: "DIRECT_EXECUTED",
      actorId: ctx.actorId,
      makerId: ctx.actorId,
      checkerId: null,
      officeId: ctx.officeId,
      businessDate: ctx.businessDate,
      payloadSha256,
    });

    // PHASE 3: WRITES ONLY
    prepared.commit(tx);
    tx.set(commandRef, cmdDoc);
    tx.set(claimRef, claimDoc);
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
    return responsePayload;
  });
}

export async function approveCommand<TResult = unknown>(
  ctx: ExecutionContext,
  commandId: string
): Promise<{ commandId: string; status: "PROCESSED"; result: TResult }> {
  if (ctx.dayStatus === "EOD_RUNNING") {
    throw new BankingError("BUSINESS_DAY_EOD_LOCKED", 409, "Cannot approve commands while EOD COB is running.");
  }

  const { db } = getFirebaseAdmin();
  const commandRef = epochDoc(db, ctx.tenantId, ctx.epochId, "command_sources", commandId);
  const auditHeadRef = epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head");

  return db.runTransaction(async (tx) => {
    const [cmdSnap, auditHeadSnap] = await tx.getAll(commandRef, auditHeadRef);
    if (!cmdSnap.exists) {
      throw new BankingError("COMMAND_NOT_FOUND", 404, `Command ${commandId} not found.`);
    }

    const cmd = cmdSnap.data() as CommandSourceDoc;
    if (cmd.status !== "AWAITING_APPROVAL") {
      throw new BankingError(
        "COMMAND_NOT_AWAITING_APPROVAL",
        409,
        `Command ${commandId} has status ${cmd.status} and cannot be approved.`
      );
    }

    // STRICT 4-EYES RULE: ZERO SUPER-USER BYPASS
    if (cmd.makerId === ctx.actorId) {
      throw new BankingError(
        "SELF_APPROVAL_FORBIDDEN",
        403,
        `Actor ${ctx.actorId} cannot approve command ${commandId} that they submitted (4-eyes violation).`
      );
    }

    const handler = COMMAND_HANDLERS[cmd.commandKey];
    if (!handler) {
      throw new BankingError("UNKNOWN_COMMAND_KEY", 400, `Handler missing for ${cmd.commandKey}.`);
    }

    const parsedPayload = JSON.parse(cmd.payloadJson) as unknown;
    // PHASE 1 & 2: Domain prepare reads & validates inside this SAME single transaction
    const prepared = await handler.prepare(tx, ctx, parsedPayload, commandId);
    const serializedResult = serializeBigInts(prepared.result) as TResult;
    const nowIso = new Date().toISOString();

    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey: cmd.commandKey,
      eventType: "APPROVED_AND_EXECUTED",
      actorId: ctx.actorId,
      makerId: cmd.makerId,
      checkerId: ctx.actorId,
      officeId: cmd.officeId,
      businessDate: ctx.businessDate,
      payloadSha256: cmd.payloadSha256,
    });

    // PHASE 3: WRITES ONLY
    prepared.commit(tx);
    tx.set(
      commandRef,
      {
        status: "PROCESSED",
        checkerId: ctx.actorId,
        resultBodyJson: JSON.stringify(serializedResult),
        resolvedAtIso: nowIso,
        version: cmd.version + 1,
      },
      { merge: true }
    );
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);

    return { commandId, status: "PROCESSED", result: serializedResult };
  });
}

export async function rejectCommand(
  ctx: ExecutionContext,
  commandId: string,
  reason: string
): Promise<{ commandId: string; status: "REJECTED" }> {
  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0 || trimmedReason.length > 500) {
    throw new BankingError("INVALID_REJECTION_REASON", 400, "Rejection reason must be 1 to 500 characters.");
  }

  const { db } = getFirebaseAdmin();
  const commandRef = epochDoc(db, ctx.tenantId, ctx.epochId, "command_sources", commandId);
  const auditHeadRef = epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head");

  return db.runTransaction(async (tx) => {
    const [cmdSnap, auditHeadSnap] = await tx.getAll(commandRef, auditHeadRef);
    if (!cmdSnap.exists) {
      throw new BankingError("COMMAND_NOT_FOUND", 404, `Command ${commandId} not found.`);
    }
    const cmd = cmdSnap.data() as CommandSourceDoc;
    if (cmd.status !== "AWAITING_APPROVAL") {
      throw new BankingError("COMMAND_NOT_AWAITING_APPROVAL", 409, `Command ${commandId} is not awaiting approval.`);
    }
    if (cmd.makerId === ctx.actorId) {
      throw new BankingError("SELF_APPROVAL_FORBIDDEN", 403, `Maker ${ctx.actorId} cannot reject their own command via checker action.`);
    }

    const nowIso = new Date().toISOString();
    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey: cmd.commandKey,
      eventType: "REJECTED",
      actorId: ctx.actorId,
      makerId: cmd.makerId,
      checkerId: ctx.actorId,
      officeId: cmd.officeId,
      businessDate: ctx.businessDate,
      payloadSha256: cmd.payloadSha256,
    });

    tx.set(
      commandRef,
      {
        status: "REJECTED",
        checkerId: ctx.actorId,
        rejectionReason: trimmedReason,
        resolvedAtIso: nowIso,
        version: cmd.version + 1,
      },
      { merge: true }
    );
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);

    return { commandId, status: "REJECTED" };
  });
}
```

### 3.3 `GL_CLOSURE:CREATE` & `GL_CLOSURE:DELETE` (`{officeId}__LATEST` Rollback)

```ts
export async function prepareCreateGlClosureTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  payload: { officeId: string; closingDate: string; comments?: string }
): Promise<{ result: { closureId: string; latestClosingDate: string }; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  const { db } = getFirebaseAdmin();
  if (payload.closingDate > ctx.businessDate) {
    throw new BankingError(
      "GL_CLOSURE_FUTURE_DATE",
      400,
      `Closing date ${payload.closingDate} cannot exceed current businessDate ${ctx.businessDate}.`
    );
  }

  const closureId = `${payload.officeId}__${payload.closingDate}`;
  const closureRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", closureId);
  const latestRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", `${payload.officeId}__LATEST`);

  const [closureSnap, latestSnap] = await tx.getAll(closureRef, latestRef);
  const latestData: GlClosureLatestSentinelDoc = latestSnap.exists
    ? (latestSnap.data() as GlClosureLatestSentinelDoc)
    : {
        officeId: payload.officeId,
        latestClosingDate: null,
        latestClosureId: null,
        activeClosureDates: [],
        version: 0,
        updatedAtIso: "",
      };

  if (closureSnap.exists && (closureSnap.data() as GlClosureDoc).active) {
    throw new BankingError("GL_CLOSURE_DUPLICATE", 409, `Active closure already exists for ${closureId}.`);
  }
  if (latestData.latestClosingDate && payload.closingDate <= latestData.latestClosingDate) {
    throw new BankingError(
      "GL_CLOSURE_BEFORE_LATEST",
      409,
      `New closing date ${payload.closingDate} must be strictly after latest closure ${latestData.latestClosingDate}.`
    );
  }

  const nowIso = new Date().toISOString();
  const nextDates = [...latestData.activeClosureDates, payload.closingDate].sort();

  const closureDoc: GlClosureDoc = {
    closureId,
    officeId: payload.officeId,
    closingDate: payload.closingDate,
    comments: payload.comments ?? null,
    createdByActorId: ctx.actorId,
    createdAtIso: nowIso,
    active: true,
    reopenedByActorId: null,
    reopenedAtIso: null,
    version: (closureSnap.exists ? (closureSnap.data() as GlClosureDoc).version : 0) + 1,
  };

  const nextLatest: GlClosureLatestSentinelDoc = {
    officeId: payload.officeId,
    latestClosingDate: payload.closingDate,
    latestClosureId: closureId,
    activeClosureDates: nextDates,
    version: latestData.version + 1,
    updatedAtIso: nowIso,
  };

  return {
    result: { closureId, latestClosingDate: payload.closingDate },
    commit: (commitTx) => {
      commitTx.set(closureRef, closureDoc);
      commitTx.set(latestRef, nextLatest);
    },
  };
}

export async function prepareDeleteGlClosureTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  payload: { officeId: string; closingDate: string }
): Promise<{ result: { reopenedClosureId: string; newLatestClosingDate: string | null }; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  const { db } = getFirebaseAdmin();
  const closureId = `${payload.officeId}__${payload.closingDate}`;
  const closureRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", closureId);
  const latestRef = epochDoc(db, ctx.tenantId, ctx.epochId, "gl_closures", `${payload.officeId}__LATEST`);

  const [closureSnap, latestSnap] = await tx.getAll(closureRef, latestRef);
  if (!closureSnap.exists || !(closureSnap.data() as GlClosureDoc).active) {
    throw new BankingError("GL_CLOSURE_NOT_FOUND", 404, `Active GL closure ${closureId} not found.`);
  }
  if (!latestSnap.exists) {
    throw new BankingError("GL_CLOSURE_NOT_FOUND", 404, `Latest closure sentinel missing for ${payload.officeId}.`);
  }

  const latestData = latestSnap.data() as GlClosureLatestSentinelDoc;
  if (latestData.latestClosingDate !== payload.closingDate) {
    throw new BankingError(
      "GL_CLOSURE_NOT_LATEST",
      409,
      `Only the latest closure (${latestData.latestClosingDate}) for office ${payload.officeId} can be deleted.`
    );
  }

  const remainingDates = latestData.activeClosureDates.filter((d) => d !== payload.closingDate).sort();
  const rolledBackDate = remainingDates.length > 0 ? remainingDates[remainingDates.length - 1] : null;
  const rolledBackId = rolledBackDate ? `${payload.officeId}__${rolledBackDate}` : null;
  const nowIso = new Date().toISOString();
  const existingClosure = closureSnap.data() as GlClosureDoc;

  return {
    result: { reopenedClosureId: closureId, newLatestClosingDate: rolledBackDate },
    commit: (commitTx) => {
      commitTx.set(
        closureRef,
        {
          active: false,
          reopenedByActorId: ctx.actorId,
          reopenedAtIso: nowIso,
          version: existingClosure.version + 1,
        },
        { merge: true }
      );
      commitTx.set(latestRef, {
        officeId: payload.officeId,
        latestClosingDate: rolledBackDate,
        latestClosureId: rolledBackId,
        activeClosureDates: remainingDates,
        version: latestData.version + 1,
        updatedAtIso: nowIso,
      });
    },
  };
}
```

### 3.4 Non-Nested 3-Step `advanceBusinessDay()` COB Pipeline (`src/modules/governance/business-date-service.ts`)

```ts
import "server-only";
import { randomUUID } from "node:crypto";
import { getFirebaseAdmin, tenantMetaDoc, epochDoc } from "@/lib/firebase-admin";
import { canonicalizeJson, sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";

export const EOD_COB_HOOKS: EodCobHook[] = [
  // @SLOT:EOD_COB_HOOKS
];

function addCalendarDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Multi-Transaction Direct Orchestrator (BUSINESS_DATE:ADVANCE).
 * Strictly non-nested: Tx 1 (CAS lock) -> Bounded Per-Contract Hooks -> Tx 2 (CAS advance + audit).
 */
export async function advanceBusinessDay(
  ctx: ExecutionContext
): Promise<{
  commandId: string;
  previousBusinessDate: string;
  newBusinessDate: string;
  newCobDate: string;
  newDateEpoch: number;
  hookResults: EodCobHookResult[];
}> {
  const { db } = getFirebaseAdmin();
  const activeRef = tenantMetaDoc(db, ctx.tenantId, "active");
  const commandId = `CMD-COB-${ctx.businessDate.replace(/-/g, "")}-${randomUUID().slice(0, 8).toUpperCase()}`;

  // --- STEP 1 (Tx 1): Atomic CAS OPEN -> EOD_RUNNING ---
  const lockedMeta = await db.runTransaction(async (tx) => {
    const snap = await tx.get(activeRef);
    if (!snap.exists) {
      throw new BankingError("TENANT_NOT_BOOTSTRAPPED", 409, "Tenant meta/active missing.");
    }
    const meta = snap.data() as TenantActiveMetaDoc;
    if (meta.status !== "OPEN") {
      throw new BankingError(
        "BUSINESS_DAY_NOT_OPEN",
        409,
        `Cannot start COB advance: current day status is ${meta.status}.`
      );
    }
    tx.set(
      activeRef,
      { status: "EOD_RUNNING", version: meta.version + 1, updatedAtIso: new Date().toISOString() },
      { merge: true }
    );
    return meta;
  });

  const hookResults: EodCobHookResult[] = [];
  const cobExecutionCtx: ExecutionContext = {
    ...ctx,
    businessDate: lockedMeta.businessDate,
    cobDate: lockedMeta.cobDate,
    dayStatus: "EOD_RUNNING",
  };

  // --- STEP 2 (Between Transactions — Non-Nested): Execute Bounded Idempotent Hooks ---
  try {
    for (const hook of EOD_COB_HOOKS) {
      const res = await hook(cobExecutionCtx);
      hookResults.push(res);
    }
  } catch (hookError: unknown) {
    // Recovery Transaction: Release EOD_RUNNING lock without advancing businessDate
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(activeRef);
      if (snap.exists && (snap.data() as TenantActiveMetaDoc).status === "EOD_RUNNING") {
        const cur = snap.data() as TenantActiveMetaDoc;
        tx.set(
          activeRef,
          { status: "OPEN", version: cur.version + 1, updatedAtIso: new Date().toISOString() },
          { merge: true }
        );
      }
    });
    throw new BankingError(
      "COB_HOOK_EXECUTION_FAILED",
      500,
      hookError instanceof Error ? hookError.message : "EOD COB hook failed; business day lock released."
    );
  }

  // --- STEP 3 (Tx 2): Atomic CAS EOD_RUNNING -> OPEN, Advance Date & Append Audit Chain ---
  const newBusinessDate = addCalendarDaysIso(lockedMeta.businessDate, 1);
  const newCobDate = lockedMeta.businessDate;
  const newDateEpoch = lockedMeta.dateEpoch + 1;
  const auditHeadRef = epochDoc(db, ctx.tenantId, ctx.epochId, "meta", "audit_head");
  const commandRef = epochDoc(db, ctx.tenantId, ctx.epochId, "command_sources", commandId);

  const payloadJson = canonicalizeJson({
    previousBusinessDate: lockedMeta.businessDate,
    newBusinessDate,
    newCobDate,
    newDateEpoch,
    hookResults,
  });
  const payloadSha256 = sha256Hex(payloadJson);

  await db.runTransaction(async (tx) => {
    const [activeSnap, auditHeadSnap] = await tx.getAll(activeRef, auditHeadRef);
    const current = activeSnap.data() as TenantActiveMetaDoc;
    if (current.status !== "EOD_RUNNING") {
      throw new BankingError("EOD_NOT_RUNNING", 409, "Expected EOD_RUNNING status during COB completion.");
    }

    const nowIso = new Date().toISOString();
    tx.set(
      activeRef,
      {
        businessDate: newBusinessDate,
        cobDate: newCobDate,
        dateEpoch: newDateEpoch,
        status: "OPEN",
        version: current.version + 1,
        updatedAtIso: nowIso,
      },
      { merge: true }
    );

    const cmdDoc: CommandSourceDoc = {
      commandId,
      idempotencyKey: `COB-ADVANCE-${lockedMeta.businessDate}-${lockedMeta.dateEpoch}`,
      commandKey: "BUSINESS_DATE:ADVANCE",
      payloadJson,
      payloadSha256,
      makerId: ctx.actorId,
      checkerId: null,
      status: "PROCESSED",
      businessDate: lockedMeta.businessDate,
      officeId: ctx.officeId,
      tenantId: ctx.tenantId,
      amountMinor: null,
      assetCode: null,
      expectedVersion: null,
      resultBodyJson: payloadJson,
      rejectionReason: null,
      errorCode: null,
      errorMessage: null,
      submittedAtIso: nowIso,
      resolvedAtIso: nowIso,
      version: 1,
    };

    const auditWrites = buildAuditChainWrites(db, ctx, auditHeadSnap, {
      commandId,
      commandKey: "BUSINESS_DATE:ADVANCE",
      eventType: "ORCHESTRATOR_COMPLETED",
      actorId: ctx.actorId,
      makerId: ctx.actorId,
      checkerId: null,
      officeId: ctx.officeId,
      businessDate: newBusinessDate,
      payloadSha256,
    });

    tx.set(commandRef, cmdDoc);
    tx.set(auditWrites.auditLogRef, auditWrites.auditLogDoc);
    tx.set(auditWrites.auditHeadRef, auditWrites.auditHeadDoc);
  });

  return {
    commandId,
    previousBusinessDate: lockedMeta.businessDate,
    newBusinessDate,
    newCobDate,
    newDateEpoch,
    hookResults,
  };
}
```

---

## 4. Debit/Credit Posting Table (Governance Delegation) & Error Code Catalog

**Accounting Posting Status:** **Delegated to Domain Handlers (N/A at Pipeline Layer).** The Governance Command Pipeline posts **zero** direct General Ledger entries of its own; instead, it guarantees atomic, idempotent, 4-eyes-approved, hash-chain-audited execution of every `TwoPhaseCommandHandler` (whose `prepare` invokes `prepareJournalEntryTx` from Spec 02). When a command is staged as `AWAITING_APPROVAL` or `REJECTED`, **zero** GL entries and **zero** domain mutations are committed.

### 4.1 Complete Spec 03 Error Code Catalog

| Error Code | HTTP Status | Trigger Condition |
| :--- | :---: | :--- |
| `BUSINESS_DAY_EOD_LOCKED` | `409` | Domain command dispatched or approved while `meta/active.status === "EOD_RUNNING"` |
| `UNKNOWN_COMMAND_KEY` | `400` | `commandKey` is not registered in `COMMAND_HANDLERS` |
| `USE_DIRECT_ORCHESTRATOR` | `400` | Multi-tx orchestrator key (`BUSINESS_DATE:ADVANCE`, `INVESTMENT_POOL:SETTLE_BATCH`) routed through `dispatchCommand` |
| `IDEMPOTENCY_PAYLOAD_MISMATCH` | `409` | Same `(commandKey, officeId, idempotencyKey)` reused with different `payloadSha256` |
| `IDEMPOTENCY_IN_PROGRESS` | `409` | Duplicate request arrives while claim is in `PROCESSING` state |
| `COMMAND_NOT_FOUND` | `404` | `commandId` does not exist in `command_sources` |
| `COMMAND_NOT_AWAITING_APPROVAL` | `409` | `approveCommand` or `rejectCommand` called when `status !== "AWAITING_APPROVAL"` |
| `SELF_APPROVAL_FORBIDDEN` | `403` | `cmd.makerId === ctx.actorId` on approval/rejection (strict 4-eyes enforcement) |
| `INVALID_REJECTION_REASON` | `400` | Rejection reason is empty or exceeds 500 characters |
| `GL_CLOSURE_FUTURE_DATE` | `400` | `GL_CLOSURE:CREATE` specifies `closingDate > ctx.businessDate` |
| `GL_CLOSURE_DUPLICATE` | `409` | Active `GLClosure` already exists for `(officeId, closingDate)` |
| `GL_CLOSURE_BEFORE_LATEST` | `409` | New `closingDate <= latestClosingDate` for `officeId` |
| `GL_CLOSURE_NOT_FOUND` | `404` | `GL_CLOSURE:DELETE` targets non-existent or already-reopened closure |
| `GL_CLOSURE_NOT_LATEST` | `409` | `GL_CLOSURE:DELETE` targets a closure older than `latestClosingDate` |
| `BUSINESS_DAY_NOT_OPEN` | `409` | `advanceBusinessDay` Tx 1 sees `status !== "OPEN"` |
| `EOD_NOT_RUNNING` | `409` | `advanceBusinessDay` Tx 2 sees `status !== "EOD_RUNNING"` |
| `COB_HOOK_EXECUTION_FAILED` | `500` | An EOD hook threw an error; lock rolled back to `OPEN` without advancing date |

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-03-01` — Idempotency Exact Replay vs Payload-Mismatch Collision
- **Pre-State:** `businessDate = "2026-01-15"`, `actorId = "maker_omar"`, `JOURNAL:POST_MANUAL` threshold = `500000n` (`$5,000.00`).
- **Inputs:**
  1. `dispatchCommand(ctx, "JOURNAL:POST_MANUAL", { amountMinor: "100000", glDr: "5230", glCr: "1130" }, { idempotencyKey: "idem-je-001", amountMinor: 100000n })` (`$1,000.00 < $5,000.00` -> direct execution).
  2. Repeat exact same call with `idempotencyKey: "idem-je-001"` and identical payload.
  3. Call with `idempotencyKey: "idem-je-001"` and altered `amountMinor: "100001"` (`$1,000.01`).
- **Expected Post-State & Assertions:**
  1. Call 1 executes directly: `status === "PROCESSED"`, `idempotentReplay === false`, `meta/audit_head.lastAuditSeq === 1`.
  2. Call 2 replays cached response: `status === "PROCESSED"`, `idempotentReplay === true`, identical `commandId`, `meta/audit_head.lastAuditSeq` remains `1` (zero duplicate GL posting).
  3. Call 3 throws `BankingError` with `code === "IDEMPOTENCY_PAYLOAD_MISMATCH"`, `httpStatus === 409`.

### `GV-03-02` — Threshold-Gated Maker-Checker Staging & Strict 4-Eyes Self-Approval Rejection
- **Pre-State:** `MURABAHA_CONTRACT:EXECUTE` threshold = `2500000n` (`$25,000.00`); `actorId = "maker_omar"`.
- **Inputs:**
  1. `maker_omar` dispatches `MURABAHA_CONTRACT:EXECUTE` with `amountMinor = 2500000n` (`$25,000.00`, exact boundary `>=`).
  2. `maker_omar` attempts `approveCommand(ctxOmar, commandId)`.
  3. `checker_sarah` calls `approveCommand(ctxSarah, commandId)`.
- **Expected Post-State & Assertions:**
  1. Step 1 returns `{ status: "AWAITING_APPROVAL", idempotentReplay: false }`; zero `journal_entries` written; `command_audit_logs` seq `N` records `STAGED_FOR_APPROVAL`.
  2. Step 2 throws `BankingError` with `code === "SELF_APPROVAL_FORBIDDEN"`, `httpStatus === 403`; command remains `AWAITING_APPROVAL`.
  3. Step 3 executes `handler.prepare` + `handler.commit` in ONE transaction, sets `status === "PROCESSED"`, `checkerId === "checker_sarah"`, `version === 2`, and appends `APPROVED_AND_EXECUTED` at seq `N + 1` with `prevHash === seqN.entryHash`.

### `GV-03-03` — `TELLER_SHIFT:CLOSE` Signed Variance Threshold Evaluation (`|varianceMinor| >= 5000n`)
- **Pre-State:** `TELLER_SHIFT:CLOSE` policy = `THRESHOLD_GATED`, `thresholdMinor = "5000"` (`$50.00`).
- **Inputs:**
  - Case A: Shortage `varianceMinor = -4999n` (`-$49.99`) -> `|-4999n| = 4999n < 5000n`
  - Case B: Shortage `varianceMinor = -5000n` (`-$50.00`) -> `|-5000n| = 5000n >= 5000n`
  - Case C: Overage `varianceMinor = +7500n` (`+$75.00`) -> `|7500n| = 7500n >= 5000n`
- **Expected Outputs:**
  - Case A executes directly (`status === "PROCESSED"`).
  - Case B and Case C stage for 4-eyes approval (`status === "AWAITING_APPROVAL"`).

### `GV-03-04` — `GL_CLOSURE:CREATE` & `GL_CLOSURE:DELETE` (`{officeId}__LATEST` Atomic Rollback)
- **Pre-State:** `businessDate = "2026-01-15"`, `HO-001__LATEST` absent.
- **Inputs:**
  1. Create closure `2026-01-10` (approved by checker).
  2. Create closure `2026-01-14` (approved by checker).
  3. Attempt `GL_CLOSURE:DELETE` on `2026-01-10` (older than latest).
  4. Execute `GL_CLOSURE:DELETE` on `2026-01-14` (latest).
  5. Execute `GL_CLOSURE:DELETE` on `2026-01-10` (now latest).
- **Expected Post-State & Assertions:**
  1. After Step 1: `HO-001__LATEST.latestClosingDate === "2026-01-10"`, `activeClosureDates === ["2026-01-10"]`.
  2. After Step 2: `HO-001__LATEST.latestClosingDate === "2026-01-14"`, `activeClosureDates === ["2026-01-10", "2026-01-14"]`.
  3. Step 3 throws `GL_CLOSURE_NOT_LATEST` (`409`).
  4. After Step 4: `HO-001__2026-01-14.active === false`; `HO-001__LATEST.latestClosingDate === "2026-01-10"`.
  5. After Step 5: `HO-001__2026-01-10.active === false`; `HO-001__LATEST.latestClosingDate === null`, `activeClosureDates === []`.

### `GV-03-05` — Non-Nested 3-Step `advanceBusinessDay()` COB Pipeline & Hash-Chain Continuity
- **Pre-State:** `meta/active = { businessDate: "2026-01-15", cobDate: "2026-01-14", dateEpoch: 1, status: "OPEN", version: 1 }`; `meta/audit_head = { lastAuditSeq: 4, lastEntryHash: H4 }`; 2 registered COB hooks (`murabahaAccrualHook`, `murabahaOverdueHook`).
- **Inputs:**
  - Case A (Normal COB run): `advanceBusinessDay(ctx)` where both hooks succeed (`processedCount: 3`, `processedCount: 1`).
  - Case B (Simulated mid-COB hook failure on `2026-01-16`): Hook 2 throws `"Transient Firestore timeout"`.
- **Expected Post-State & Assertions:**
  - Case A:
    - Tx 1 transitions `status: "OPEN" -> "EOD_RUNNING"` (`version: 2`).
    - Hooks execute non-nested against `businessDate: "2026-01-15"`.
    - Tx 2 transitions `status: "EOD_RUNNING" -> "OPEN"`, `businessDate: "2026-01-16"`, `cobDate: "2026-01-15"`, `dateEpoch: 2`, `version: 3`.
    - `command_audit_logs` appends seq `5` (`eventType: "ORCHESTRATOR_COMPLETED"`, `prevHash === H4`, `entryHash === H5`); `meta/audit_head.lastAuditSeq === 5`.
  - Case B:
    - Recovery transaction resets `status: "EOD_RUNNING" -> "OPEN"` while keeping `businessDate === "2026-01-16"`, `cobDate === "2026-01-15"`, `dateEpoch === 2` unchanged.
    - Throws `COB_HOOK_EXECUTION_FAILED` (`500`).
