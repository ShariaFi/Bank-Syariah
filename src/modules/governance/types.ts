import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import type { AssetCode } from "@/lib/money";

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
  | "SINGLE_TX_HANDLER"
  | "MULTI_TX_ORCHESTRATOR";

export type MakerCheckerPolicyMode =
  | "DISABLED"
  | "ALWAYS_REQUIRED"
  | "THRESHOLD_GATED";

export type AuditEventType =
  | "DIRECT_EXECUTED"
  | "STAGED_FOR_APPROVAL"
  | "APPROVED_AND_EXECUTED"
  | "REJECTED"
  | "ORCHESTRATOR_COMPLETED"
  | "FAILED";

/**
 * Collection 1: tenants/{tenantId}/epochs/{epochId}/idempotency_claims/{sha256ScopeKey}
 * sha256ScopeKey = sha256Hex(`${commandKey}::${officeId}::${idempotencyKey}`)
 */
export interface IdempotencyClaimDoc {
  claimKey: string;
  idempotencyKey: string;
  commandKey: string;
  officeId: string;
  requestSha256: string;
  state: IdempotencyClaimState;
  commandId: string;
  responseStatus: number | null;
  responseBodyJson: string | null;
  createdAtIso: string;
  updatedAtIso: string;
}

/**
 * Collection 2: tenants/{tenantId}/epochs/{epochId}/command_sources/{commandId}
 * Physical DELETE is strictly forbidden across the entire codebase.
 */
export interface CommandSourceDoc {
  commandId: string;
  idempotencyKey: string;
  commandKey: string;
  payloadJson: string;
  payloadSha256: string;
  makerId: string;
  checkerId: string | null;
  status: CommandStatus;
  businessDate: string;
  officeId: string;
  tenantId: string;
  amountMinor: string | null;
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
  auditSeq: number;
  auditId: string;
  commandId: string;
  commandKey: string;
  eventType: AuditEventType;
  actorId: string;
  makerId: string;
  checkerId: string | null;
  officeId: string;
  businessDate: string;
  payloadSha256: string;
  prevHash: string;
  entryHash: string;
  timestampIso: string;
}

/**
 * Sentinel: tenants/{tenantId}/epochs/{epochId}/meta/audit_head
 * Enables O(1) hash-chain extension inside Firestore transactions without scanning command_audit_logs.
 */
export interface AuditHeadDoc {
  lastAuditSeq: number;
  lastEntryHash: string;
  updatedAtIso: string;
}

/**
 * Collection: tenants/{tenantId}/epochs/{epochId}/maker_checker_configs/{commandKey}
 */
export interface MakerCheckerConfigDoc {
  commandKey: string;
  domain: string;
  executionMode: CommandExecutionMode;
  policyMode: MakerCheckerPolicyMode;
  thresholdMinor: string;
  thresholdAsset: AssetCode;
  updatedByActorId: string;
  updatedAtIso: string;
  version: number;
}

/**
 * Collection: tenants/{tenantId}/epochs/{epochId}/gl_closures/{officeId}__{closingDate}
 */
export interface GlClosureDoc {
  closureId: string;
  officeId: string;
  closingDate: string;
  comments: string | null;
  createdByActorId: string;
  createdAtIso: string;
  active: boolean;
  reopenedByActorId: string | null;
  reopenedAtIso: string | null;
  version: number;
}

/**
 * Sentinel: tenants/{tenantId}/epochs/{epochId}/gl_closures/{officeId}__LATEST
 */
export interface GlClosureLatestSentinelDoc {
  officeId: string;
  latestClosingDate: string | null;
  latestClosureId: string | null;
  activeClosureDates: string[];
  version: number;
  updatedAtIso: string;
}

/**
 * Non-Nested 2-Phase Command Handler Contract (src/lib/registry/command-handlers.ts)
 */
export interface TwoPhaseCommandHandler<TPayload = unknown, TResult = unknown> {
  readonly kind?: "TWO_PHASE";
  prepare: (
    tx: Transaction,
    ctx: ExecutionContext,
    payload: TPayload,
    commandId: string,
    dbOverride?: Firestore
  ) => Promise<{
    result: TResult;
    commit: (tx: Transaction) => void;
  }>;
}

/**
 * Multi-Transaction Direct Orchestrator Handler (runs outside single-tx dispatchCommand)
 */
export interface DirectOrchestratorHandler<
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: "DIRECT_ORCHESTRATOR";
  execute: (ctx: ExecutionContext, payload: TPayload) => Promise<TResult>;
}

export interface DispatchCommandOptions {
  idempotencyKey: string;
  amountMinor?: bigint;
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

export interface AuditChainVerificationResult {
  valid: boolean;
  totalEntries: number;
  headAuditSeq: number;
  headEntryHash: string;
  checkedAtIso: string;
  brokenAtSeq: number | null;
  brokenReason: string | null;
}

export interface UpdateMakerCheckerConfigPayload {
  commandKey: string;
  policyMode: MakerCheckerPolicyMode;
  thresholdMinor: string;
  thresholdAsset?: AssetCode;
}
