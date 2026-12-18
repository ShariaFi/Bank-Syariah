"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Lock,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Unlock,
  X,
  XCircle,
} from "lucide-react";
import { formatMinor, type AssetCode } from "@/lib/money";
import {
  DEMO_OFFICE_LIST,
  type BusinessDayStatus,
  type DemoActorId,
  type DemoActorRole,
} from "@/lib/registry/app-registry";
import {
  advanceBusinessDayAction,
  approveCommandAction,
  createGlClosureAction,
  deleteGlClosureAction,
  getGovernanceWorkbenchDataAction,
  rejectCommandAction,
  seedMakerCheckerConfigsAction,
  updateMakerCheckerConfigAction,
  verifyAuditHashChainAction,
} from "./actions";

export interface CommandSourceDto {
  commandId: string;
  idempotencyKey: string;
  commandKey: string;
  payloadJson: string;
  payloadSha256: string;
  makerId: string;
  checkerId: string | null;
  status:
    | "AWAITING_APPROVAL"
    | "EXECUTING"
    | "PROCESSED"
    | "REJECTED"
    | "ERROR";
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

export interface CommandAuditLogDto {
  auditSeq: number;
  auditId: string;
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
  prevHash: string;
  entryHash: string;
  timestampIso: string;
}

export interface AuditChainVerificationDto {
  valid: boolean;
  totalEntries: number;
  headAuditSeq: number;
  headEntryHash: string;
  checkedAtIso: string;
  brokenAtSeq: number | null;
  brokenReason: string | null;
}

export interface GlClosureDto {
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

export interface GlClosureLatestSentinelDto {
  officeId: string;
  latestClosingDate: string | null;
  latestClosureId: string | null;
  activeClosureDates: string[];
  version: number;
  updatedAtIso: string;
}

export interface MakerCheckerConfigDto {
  commandKey: string;
  domain: string;
  executionMode: "SINGLE_TX_HANDLER" | "MULTI_TX_ORCHESTRATOR";
  policyMode: "DISABLED" | "ALWAYS_REQUIRED" | "THRESHOLD_GATED";
  thresholdMinor: string;
  thresholdAsset: AssetCode;
  updatedByActorId: string;
  updatedAtIso: string;
  version: number;
}

export interface GovernanceWorkbenchState {
  readonly tenantId: string;
  readonly epochId: string;
  readonly officeId: string;
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly businessDate: string;
  readonly cobDate: string;
  readonly dateEpoch: number;
  readonly dayStatus: BusinessDayStatus;
  readonly commands: CommandSourceDto[];
  readonly pendingCount: number;
  readonly auditLogs: CommandAuditLogDto[];
  readonly auditVerification: AuditChainVerificationDto;
  readonly closures: GlClosureDto[];
  readonly latestByOffice: Record<string, GlClosureLatestSentinelDto>;
  readonly policies: MakerCheckerConfigDto[];
  readonly persistedPolicyCount: number;
  readonly registeredCobHooksCount: number;
}

type WorkbenchTab = "QUEUE" | "AUDIT" | "CLOSURES" | "COB" | "POLICIES";
type QueueFilter = "AWAITING_APPROVAL" | "ALL" | "PROCESSED" | "REJECTED";

interface GovernanceWorkbenchProps {
  initialData: GovernanceWorkbenchState;
  initialError?: string | null;
}

interface FeedbackBanner {
  type: "success" | "error";
  code?: string;
  message: string;
}

function formatMinorDecimalInput(minorStr: string): string {
  try {
    const val = BigInt(minorStr);
    const sign = val < 0n ? "-" : "";
    const abs = val < 0n ? -val : val;
    const whole = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, "0");
    return `${sign}${whole}.${frac}`;
  } catch {
    return "0.00";
  }
}

export function GovernanceWorkbench({
  initialData,
  initialError,
}: GovernanceWorkbenchProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [state, setState] = useState<GovernanceWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("QUEUE");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { type: "error", message: initialError } : null
  );

  // Queue state
  const [queueFilter, setQueueFilter] =
    useState<QueueFilter>("AWAITING_APPROVAL");
  const [expandedCommandId, setExpandedCommandId] = useState<string | null>(
    null
  );
  const [rejectTargetId, setRejectTargetId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState(
    "Insufficient supporting documentation"
  );

  // GL Closure form state
  const [closureOfficeId, setClosureOfficeId] = useState<string>(
    initialData.officeId
  );
  const [closureDate, setClosureDate] = useState<string>(initialData.cobDate);
  const [closureComments, setClosureComments] = useState<string>(
    "Period-end accounting lock"
  );

  // COB last run summary
  const [lastCobRun, setLastCobRun] = useState<{
    commandId: string;
    previousBusinessDate: string;
    newBusinessDate: string;
    newCobDate: string;
    newDateEpoch: number;
    hookResults: Array<{
      hookName: string;
      processedCount: number;
      skippedCount: number;
      journalsPosted: number;
    }>;
  } | null>(null);

  // Policy matrix state
  const [policySearch, setPolicySearch] = useState("");
  const [policyDomainFilter, setPolicyDomainFilter] = useState<string>("ALL");
  const [editingPolicyKey, setEditingPolicyKey] = useState<string | null>(null);
  const [editPolicyMode, setEditPolicyMode] =
    useState<MakerCheckerConfigDto["policyMode"]>("THRESHOLD_GATED");
  const [editThresholdDecimal, setEditThresholdDecimal] = useState("5000.00");

  const reloadWorkbench = () => {
    startTransition(async () => {
      const res = await getGovernanceWorkbenchDataAction();
      if (res.ok) {
        setState(res.data as GovernanceWorkbenchState);
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const filteredCommands = useMemo(() => {
    if (queueFilter === "ALL") return state.commands;
    return state.commands.filter((c) => c.status === queueFilter);
  }, [state.commands, queueFilter]);

  const policyDomains = useMemo(() => {
    const set = new Set<string>();
    for (const p of state.policies) {
      set.add(p.domain);
    }
    return Array.from(set);
  }, [state.policies]);

  const filteredPolicies = useMemo(() => {
    const q = policySearch.trim().toLowerCase();
    return state.policies.filter((p) => {
      if (policyDomainFilter !== "ALL" && p.domain !== policyDomainFilter) {
        return false;
      }
      if (!q) return true;
      return (
        p.commandKey.toLowerCase().includes(q) ||
        p.domain.toLowerCase().includes(q) ||
        p.policyMode.toLowerCase().includes(q)
      );
    });
  }, [state.policies, policySearch, policyDomainFilter]);

  const handleApprove = (commandId: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await approveCommandAction(commandId);
      if (res.ok) {
        setFeedback({
          type: "success",
          message: `Approved & atomically executed ${res.data.commandId} (${res.data.status}). Audit hash-chain extended.`,
        });
        reloadWorkbench();
      } else {
        setFeedback({
          type: "error",
          code: res.code,
          message: res.message,
        });
      }
    });
  };

  const handleConfirmReject = (commandId: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await rejectCommandAction(commandId, rejectReason);
      if (res.ok) {
        setRejectTargetId(null);
        setFeedback({
          type: "success",
          message: `Rejected command ${res.data.commandId}. Audit hash-chain extended.`,
        });
        reloadWorkbench();
      } else {
        setFeedback({
          type: "error",
          code: res.code,
          message: res.message,
        });
      }
    });
  };

  const handleVerifyChain = () => {
    setFeedback(null);
    startTransition(async () => {
      const res = await verifyAuditHashChainAction();
      if (res.ok) {
        const v = res.data;
        setState((prev) => ({
          ...prev,
          auditVerification: v,
        }));
        setFeedback(
          v.valid
            ? {
                type: "success",
                message: `SHA-256 hash chain verified across ${v.totalEntries} entries (head seq #${v.headAuditSeq}, hash ${v.headEntryHash.slice(0, 12)}...).`,
              }
            : {
                type: "error",
                code: "AUDIT_CHAIN_TAMPERED",
                message:
                  v.brokenReason ??
                  `Hash chain broken at seq #${v.brokenAtSeq}.`,
              }
        );
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleCreateClosure = (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await createGlClosureAction({
        officeId: closureOfficeId,
        closingDate: closureDate,
        comments: closureComments,
      });
      if (res.ok) {
        setFeedback({
          type: "success",
          message:
            res.data.status === "AWAITING_APPROVAL"
              ? `GL Closure command ${res.data.commandId} staged as AWAITING_APPROVAL (4-eyes required). Switch to Checker to approve.`
              : `GL Closure ${res.data.result?.closureId} created through ${res.data.result?.latestClosingDate}.`,
        });
        reloadWorkbench();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleDeleteClosure = (officeId: string, closingDate: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await deleteGlClosureAction({ officeId, closingDate });
      if (res.ok) {
        setFeedback({
          type: "success",
          message:
            res.data.status === "AWAITING_APPROVAL"
              ? `GL Closure reopen command ${res.data.commandId} staged as AWAITING_APPROVAL (4-eyes required). Switch to Checker to approve.`
              : `GL Closure ${officeId}__${closingDate} reopened; latest pointer rolled back to ${res.data.result?.newLatestClosingDate ?? "NONE"}.`,
        });
        reloadWorkbench();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleAdvanceBusinessDay = () => {
    setFeedback(null);
    startTransition(async () => {
      const res = await advanceBusinessDayAction();
      if (res.ok) {
        setLastCobRun(res.data);
        setClosureDate(res.data.newCobDate);
        setFeedback({
          type: "success",
          message: `COB completed (${res.data.commandId}): Business Date advanced ${res.data.previousBusinessDate} -> ${res.data.newBusinessDate} (Epoch Day ${res.data.newDateEpoch}).`,
        });
        reloadWorkbench();
        router.refresh();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleSeedPolicies = () => {
    setFeedback(null);
    startTransition(async () => {
      const res = await seedMakerCheckerConfigsAction();
      if (res.ok) {
        setFeedback({
          type: "success",
          message: `49-key Maker-Checker matrix ready (${res.data.seededCount} newly seeded, ${res.data.existingCount} existing).`,
        });
        reloadWorkbench();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const startEditPolicy = (policy: MakerCheckerConfigDto) => {
    setEditingPolicyKey(policy.commandKey);
    setEditPolicyMode(policy.policyMode);
    setEditThresholdDecimal(formatMinorDecimalInput(policy.thresholdMinor));
  };

  const handleSavePolicy = (policy: MakerCheckerConfigDto) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await updateMakerCheckerConfigAction({
        commandKey: policy.commandKey,
        policyMode: editPolicyMode,
        thresholdDecimal: editThresholdDecimal,
        thresholdAsset: policy.thresholdAsset,
      });
      if (res.ok) {
        setEditingPolicyKey(null);
        setFeedback({
          type: "success",
          message:
            res.data.status === "AWAITING_APPROVAL"
              ? `Policy change ${res.data.commandId} for ${policy.commandKey} staged as AWAITING_APPROVAL (4-eyes required).`
              : `Updated policy for ${policy.commandKey}.`,
        });
        reloadWorkbench();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  return (
    <div className="space-y-6">
      {/* Header & Breadcrumb Strip */}
      <section className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 md:flex-row md:items-end">
        <div className="space-y-1.5">
          <nav
            aria-label="Breadcrumb"
            className="flex items-center gap-1.5 text-xs text-slate-500"
          >
            <Link href="/" className="hover:text-slate-900">
              App Launcher
            </Link>
            <span aria-hidden="true">/</span>
            <span className="font-medium text-slate-800">
              Governance &amp; COB
            </span>
          </nav>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Governance, 4-Eyes Approval &amp; COB Control
          </h1>
          <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-slate-500 tabular-nums">
            <span>Actor {state.actorId}</span>
            <span aria-hidden="true">·</span>
            <span>Office {state.officeId}</span>
            <span aria-hidden="true">·</span>
            <span>Business Date {state.businessDate}</span>
            <span aria-hidden="true">·</span>
            <span>Day {state.dateEpoch}</span>
            <span aria-hidden="true">·</span>
            <span
              className={
                state.dayStatus === "OPEN"
                  ? "font-semibold text-emerald-700"
                  : "font-semibold text-amber-700"
              }
            >
              {state.dayStatus}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={reloadWorkbench}
            disabled={isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleVerifyChain}
            disabled={isPending}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Verify Audit Chain
          </button>
        </div>
      </section>

      {/* Summary Telemetry Strip (Zero-Pill, High Density) */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
          <p className="text-[11px] font-medium text-slate-500">
            Awaiting 4-Eyes Approval
          </p>
          <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
            {state.pendingCount}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {state.commands.length} total commands in epoch
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
          <p className="text-[11px] font-medium text-slate-500">
            Audit Hash Chain
          </p>
          <p
            className={`mt-1 font-mono text-xl font-semibold tabular-nums ${
              state.auditVerification.valid
                ? "text-emerald-700"
                : "text-red-700"
            }`}
          >
            {state.auditVerification.valid ? "VALID" : "BROKEN"}
          </p>
          <p className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Seq #{state.auditVerification.headAuditSeq} ·{" "}
            {state.auditVerification.headEntryHash.slice(0, 10)}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
          <p className="text-[11px] font-medium text-slate-500">
            Latest GL Closure ({state.officeId})
          </p>
          <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
            {state.latestByOffice[state.officeId]?.latestClosingDate ?? "NONE"}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {
              state.closures.filter(
                (c) => c.officeId === state.officeId && c.active
              ).length
            }{" "}
            active period lock(s)
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
          <p className="text-[11px] font-medium text-slate-500">
            Business Date / COB
          </p>
          <p className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
            {state.businessDate}
          </p>
          <p className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Prior COB {state.cobDate} · {state.persistedPolicyCount}/49 policies
          </p>
        </div>
      </section>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role={feedback.type === "error" ? "alert" : "status"}
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
            feedback.type === "error"
              ? "border-red-200 bg-red-50 text-red-900"
              : "border-emerald-200 bg-emerald-50 text-emerald-900"
          }`}
        >
          <div className="flex items-start gap-2.5">
            {feedback.type === "error" ? (
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-red-600"
                aria-hidden="true"
              />
            ) : (
              <CheckCircle2
                className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                aria-hidden="true"
              />
            )}
            <div className="space-y-0.5">
              {feedback.code && (
                <span className="mr-2 font-mono font-semibold">
                  [{feedback.code}]
                </span>
              )}
              <span>{feedback.message}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notification"
            className="text-slate-500 hover:text-slate-900"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* 5-Tab Navigation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Governance Workbench Tabs"
          className="flex w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 sm:w-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "QUEUE"}
            onClick={() => setActiveTab("QUEUE")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "QUEUE"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Approval Queue ({state.pendingCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "AUDIT"}
            onClick={() => setActiveTab("AUDIT")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "AUDIT"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Audit Verifier ({state.auditLogs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "CLOSURES"}
            onClick={() => setActiveTab("CLOSURES")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "CLOSURES"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            GL Closures ({state.closures.filter((c) => c.active).length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "COB"}
            onClick={() => setActiveTab("COB")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "COB"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Business Date COB
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "POLICIES"}
            onClick={() => setActiveTab("POLICIES")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "POLICIES"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Policy Matrix (49)
          </button>
        </div>

        {activeTab === "QUEUE" && (
          <div className="flex items-center gap-1.5 text-xs">
            {(
              ["AWAITING_APPROVAL", "ALL", "PROCESSED", "REJECTED"] as const
            ).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setQueueFilter(f)}
                className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                  queueFilter === f
                    ? "border-slate-900 bg-slate-900 text-white"
                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {f === "AWAITING_APPROVAL" ? "Pending" : f}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* TAB 1: MAKER-CHECKER APPROVAL QUEUE                               */}
      {/* ================================================================= */}
      {activeTab === "QUEUE" && (
        <section
          role="tabpanel"
          aria-label="Maker-Checker Approval Queue"
          className="rounded-lg border border-slate-200 bg-white"
        >
          {filteredCommands.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm font-semibold text-slate-900">
                {queueFilter === "AWAITING_APPROVAL"
                  ? "No Commands Awaiting 4-Eyes Approval"
                  : "No Matching Commands"}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Threshold-gated manual journals (&ge; $5,000.00), GL closures,
                and policy changes stage here automatically for Checker review.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {filteredCommands.map((cmd) => {
                const isExpanded = expandedCommandId === cmd.commandId;
                const isSameActor = cmd.makerId === state.actorId;
                const formattedAmt =
                  cmd.amountMinor !== null
                    ? formatMinor(
                        BigInt(cmd.amountMinor),
                        cmd.assetCode ?? "USD"
                      )
                    : null;

                return (
                  <div key={cmd.commandId} className="px-4 py-3.5">
                    <div className="flex flex-col justify-between gap-3 md:flex-row md:items-center">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCommandId(
                                isExpanded ? null : cmd.commandId
                              )
                            }
                            className="inline-flex items-center gap-1 font-semibold text-slate-900 hover:text-emerald-700"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            {cmd.commandId}
                          </button>
                          <span className="text-slate-400">·</span>
                          <span className="font-semibold text-slate-800">
                            {cmd.commandKey}
                          </span>
                          <span className="text-slate-400">·</span>
                          <span
                            className={
                              cmd.status === "AWAITING_APPROVAL"
                                ? "font-semibold text-amber-700"
                                : cmd.status === "PROCESSED"
                                  ? "font-semibold text-emerald-700"
                                  : "font-semibold text-red-700"
                            }
                          >
                            {cmd.status}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500 tabular-nums">
                          <span>Maker: {cmd.makerId}</span>
                          {cmd.checkerId && (
                            <>
                              <span>·</span>
                              <span className="text-slate-700">
                                Checker: {cmd.checkerId}
                              </span>
                            </>
                          )}
                          <span>·</span>
                          <span>Office {cmd.officeId}</span>
                          <span>·</span>
                          <span>Biz Date {cmd.businessDate}</span>
                          {formattedAmt && (
                            <>
                              <span>·</span>
                              <span className="font-semibold text-slate-800">
                                {formattedAmt}
                              </span>
                            </>
                          )}
                        </div>

                        {cmd.rejectionReason && (
                          <p className="text-xs text-red-700">
                            Rejected: {cmd.rejectionReason}
                          </p>
                        )}
                      </div>

                      {cmd.status === "AWAITING_APPROVAL" && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {isSameActor && (
                            <span className="font-mono text-[11px] text-amber-700">
                              4-Eyes: Switch Actor
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => handleApprove(cmd.commandId)}
                            disabled={isPending}
                            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-800 disabled:opacity-50"
                          >
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRejectReason(
                                "Insufficient supporting documentation"
                              );
                              setRejectTargetId(cmd.commandId);
                            }}
                            disabled={isPending}
                            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
                          >
                            <XCircle
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            Reject
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Inline Reject Confirmation */}
                    {rejectTargetId === cmd.commandId && (
                      <div className="mt-3 flex flex-col gap-2.5 rounded-md border border-red-200 bg-red-50/70 p-3 sm:flex-row sm:items-center">
                        <label
                          htmlFor={`reject-reason-${cmd.commandId}`}
                          className="text-xs font-medium text-red-900 whitespace-nowrap"
                        >
                          Rejection Reason
                        </label>
                        <input
                          id={`reject-reason-${cmd.commandId}`}
                          type="text"
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          className="h-8 flex-1 rounded border border-red-300 bg-white px-2.5 text-xs text-slate-900"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleConfirmReject(cmd.commandId)}
                            disabled={isPending}
                            className="rounded-md bg-red-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-800 disabled:opacity-50"
                          >
                            Confirm Reject
                          </button>
                          <button
                            type="button"
                            onClick={() => setRejectTargetId(null)}
                            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Expanded Canonical Payload & Hash */}
                    {isExpanded && (
                      <div className="mt-3 space-y-2 rounded-md border border-slate-200 bg-slate-50 p-3">
                        <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-600">
                          <span>
                            Idempotency Key: <strong>{cmd.idempotencyKey}</strong>
                          </span>
                          <span>·</span>
                          <span>
                            SHA-256: <strong>{cmd.payloadSha256.slice(0, 16)}...</strong>
                          </span>
                        </div>
                        <pre className="max-h-56 overflow-auto rounded border border-slate-200 bg-white p-2.5 font-mono text-[11px] text-slate-800">
                          {(() => {
                            try {
                              return JSON.stringify(
                                JSON.parse(cmd.payloadJson),
                                null,
                                2
                              );
                            } catch {
                              return cmd.payloadJson;
                            }
                          })()}
                        </pre>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* ================================================================= */}
      {/* TAB 2: AUDIT HASH-CHAIN VERIFIER                                  */}
      {/* ================================================================= */}
      {activeTab === "AUDIT" && (
        <section
          role="tabpanel"
          aria-label="Audit Hash-Chain Verifier"
          className="space-y-4"
        >
          <div className="flex flex-col justify-between gap-4 rounded-lg border border-slate-200 bg-white p-5 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              {state.auditVerification.valid ? (
                <ShieldCheck
                  className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                  aria-hidden="true"
                />
              ) : (
                <ShieldAlert
                  className="mt-0.5 h-5 w-5 shrink-0 text-red-600"
                  aria-hidden="true"
                />
              )}
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  {state.auditVerification.valid
                    ? "Cryptographic SHA-256 Hash Chain Intact"
                    : "Audit Chain Integrity Failure Detected"}
                </h2>
                <p className="mt-0.5 font-mono text-xs text-slate-500 tabular-nums">
                  Verified {state.auditVerification.totalEntries} append-only
                  record(s) · Head Seq #{state.auditVerification.headAuditSeq} ·
                  Head Hash {state.auditVerification.headEntryHash.slice(0, 20)}
                  {state.auditVerification.headEntryHash.length > 20 ? "..." : ""}
                </p>
                {state.auditVerification.brokenReason && (
                  <p className="mt-1 text-xs font-medium text-red-700">
                    {state.auditVerification.brokenReason}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleVerifyChain}
              disabled={isPending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50 shrink-0"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Recompute SHA-256 Chain
            </button>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <th className="px-3 py-2.5 font-medium">Seq</th>
                  <th className="px-3 py-2.5 font-medium">Command &amp; Action</th>
                  <th className="px-3 py-2.5 font-medium">Event</th>
                  <th className="px-3 py-2.5 font-medium">Maker / Checker</th>
                  <th className="px-3 py-2.5 font-medium">Prev Hash</th>
                  <th className="px-3 py-2.5 font-medium">Entry SHA-256</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {state.auditLogs.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-8 text-center text-xs text-slate-500"
                    >
                      No audit log entries recorded in epoch {state.epochId}{" "}
                      yet.
                    </td>
                  </tr>
                ) : (
                  state.auditLogs.map((log) => (
                    <tr key={`${log.auditSeq}_${log.auditId}`}>
                      <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 tabular-nums">
                        #{log.auditSeq}
                      </td>
                      <td className="px-3 py-2.5 font-mono">
                        <div className="font-semibold text-slate-900">
                          {log.commandKey}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {log.commandId} · {log.businessDate}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700">
                        {log.eventType}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600">
                        {log.makerId}
                        {log.checkerId ? ` -> ${log.checkerId}` : ""}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-500">
                        {log.prevHash === "GENESIS"
                          ? "GENESIS"
                          : `${log.prevHash.slice(0, 12)}...`}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] font-medium text-emerald-800">
                        {log.entryHash.slice(0, 12)}...
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* TAB 3: GL CLOSURES                                                */}
      {/* ================================================================= */}
      {activeTab === "CLOSURES" && (
        <section
          role="tabpanel"
          aria-label="GL Period Closures"
          className="grid grid-cols-1 gap-6 lg:grid-cols-3"
        >
          {/* Left: Create GL Closure Form */}
          <form
            onSubmit={handleCreateClosure}
            className="space-y-4 rounded-lg border border-slate-200 bg-white p-5"
          >
            <div className="border-b border-slate-100 pb-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Create GL Period Closure
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Blocks all journal postings on or before the closing date
                (enforced atomically with 4-eyes approval).
              </p>
            </div>

            <div>
              <label
                htmlFor="closure-office-select"
                className="block text-xs font-medium text-slate-700"
              >
                Office
              </label>
              <select
                id="closure-office-select"
                value={closureOfficeId}
                onChange={(e) => setClosureOfficeId(e.target.value)}
                className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-900"
              >
                {DEMO_OFFICE_LIST.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.id} — {o.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="closure-date-input"
                className="block text-xs font-medium text-slate-700"
              >
                Closing Date (&le; {state.businessDate})
              </label>
              <input
                id="closure-date-input"
                type="date"
                value={closureDate}
                max={state.businessDate}
                onChange={(e) => setClosureDate(e.target.value)}
                required
                className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-900"
              />
            </div>

            <div>
              <label
                htmlFor="closure-comments-input"
                className="block text-xs font-medium text-slate-700"
              >
                Comments
              </label>
              <input
                id="closure-comments-input"
                type="text"
                value={closureComments}
                onChange={(e) => setClosureComments(e.target.value)}
                placeholder="e.g. Prior-day COB lock"
                className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-900"
              />
            </div>

            <button
              type="submit"
              disabled={isPending}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              Stage GL Closure
            </button>
          </form>

          {/* Right 2 cols: Closure Ledger & Latest Pointers */}
          <div className="space-y-4 lg:col-span-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {DEMO_OFFICE_LIST.map((office) => {
                const sentinel = state.latestByOffice[office.id];
                return (
                  <div
                    key={office.id}
                    className="rounded-lg border border-slate-200 bg-white px-3.5 py-3"
                  >
                    <div className="font-mono text-[11px] text-slate-500">
                      {office.id}__LATEST
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                      {sentinel?.latestClosingDate ?? "OPEN (No Lock)"}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                    <th className="px-3.5 py-2.5 font-medium">Office</th>
                    <th className="px-3.5 py-2.5 font-medium">Closing Date</th>
                    <th className="px-3.5 py-2.5 font-medium">Status</th>
                    <th className="px-3.5 py-2.5 font-medium">Comments</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {state.closures.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-8 text-center text-xs text-slate-500"
                      >
                        No GL Closures recorded in epoch {state.epochId}.
                      </td>
                    </tr>
                  ) : (
                    state.closures.map((c) => {
                      const isLatest =
                        c.active &&
                        state.latestByOffice[c.officeId]?.latestClosingDate ===
                          c.closingDate;
                      return (
                        <tr key={c.closureId}>
                          <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-900">
                            {c.officeId}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-slate-800 tabular-nums">
                            {c.closingDate}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-[11px]">
                            <span
                              className={
                                c.active
                                  ? "font-semibold text-amber-700"
                                  : "text-slate-500"
                              }
                            >
                              {c.active
                                ? isLatest
                                  ? "ACTIVE (LATEST)"
                                  : "ACTIVE"
                                : "REOPENED"}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5 text-slate-600">
                            {c.comments ?? "—"}
                          </td>
                          <td className="px-3.5 py-2.5 text-right">
                            {c.active && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleDeleteClosure(c.officeId, c.closingDate)
                                }
                                disabled={isPending}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                              >
                                <Unlock
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                                Delete Closure
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* TAB 4: BUSINESS DATE COB RUNNER                                   */}
      {/* ================================================================= */}
      {activeTab === "COB" && (
        <section
          role="tabpanel"
          aria-label="Business Date COB Runner"
          className="space-y-5"
        >
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <div className="flex flex-col justify-between gap-4 border-b border-slate-100 pb-4 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <CalendarClock
                    className="h-4 w-4 text-emerald-700"
                    aria-hidden="true"
                  />
                  <h2 className="text-sm font-semibold text-slate-900">
                    Non-Nested 3-Step Close-of-Business Engine
                  </h2>
                </div>
                <p className="text-xs text-slate-500">
                  Direct Multi-Transaction Orchestrator (
                  <span className="font-mono">BUSINESS_DATE:ADVANCE</span>) with
                  atomic CAS lock, bounded per-contract EOD hooks, and automatic
                  recovery rollback.
                </p>
              </div>
              <button
                type="button"
                onClick={handleAdvanceBusinessDay}
                disabled={isPending || state.dayStatus !== "OPEN"}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50 shrink-0"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                Advance Business Date (+1 Day)
              </button>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5">
                <div className="font-mono text-[11px] font-semibold text-slate-500">
                  STEP 1 · TX 1 (CAS LOCK)
                </div>
                <p className="mt-1 text-xs font-semibold text-slate-900">
                  OPEN &rarr; EOD_RUNNING
                </p>
                <p className="mt-0.5 text-[11px] text-slate-600">
                  Atomically locks domain command dispatch across the tenant.
                </p>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5">
                <div className="font-mono text-[11px] font-semibold text-slate-500">
                  STEP 2 · NON-NESTED HOOKS
                </div>
                <p className="mt-1 text-xs font-semibold text-slate-900">
                  {state.registeredCobHooksCount} Registered EOD Hook(s)
                </p>
                <p className="mt-0.5 text-[11px] text-slate-600">
                  Executes bounded per-contract accruals &amp; delinquency hooks
                  outside Tx 1.
                </p>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5">
                <div className="font-mono text-[11px] font-semibold text-slate-500">
                  STEP 3 · TX 2 (ADVANCE + AUDIT)
                </div>
                <p className="mt-1 text-xs font-semibold text-slate-900">
                  EOD_RUNNING &rarr; OPEN (+1 Day)
                </p>
                <p className="mt-0.5 text-[11px] text-slate-600">
                  Advances businessDate, updates cobDate, increments dateEpoch,
                  and appends SHA-256 audit link.
                </p>
              </div>
            </div>

            {lastCobRun && (
              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50/70 p-3.5 font-mono text-xs text-emerald-900">
                <div className="font-semibold">
                  Last Run: {lastCobRun.commandId}
                </div>
                <div className="mt-1 text-[11px]">
                  {lastCobRun.previousBusinessDate} &rarr;{" "}
                  {lastCobRun.newBusinessDate} (COB {lastCobRun.newCobDate} ·
                  Epoch Day {lastCobRun.newDateEpoch}) ·{" "}
                  {lastCobRun.hookResults.length} hook(s) executed.
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* TAB 5: 49-KEY MAKER-CHECKER POLICY MATRIX                         */}
      {/* ================================================================= */}
      {activeTab === "POLICIES" && (
        <section
          role="tabpanel"
          aria-label="Maker-Checker Policy Matrix"
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  aria-label="Search command keys"
                  value={policySearch}
                  onChange={(e) => setPolicySearch(e.target.value)}
                  placeholder="Filter 49 command keys..."
                  className="h-8 w-56 rounded-md border border-slate-200 bg-white pl-8 pr-2.5 text-xs text-slate-800 outline-none focus:border-emerald-700"
                />
              </div>

              <select
                aria-label="Filter by domain"
                value={policyDomainFilter}
                onChange={(e) => setPolicyDomainFilter(e.target.value)}
                className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800"
              >
                <option value="ALL">All Domains (49)</option>
                {policyDomains.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={handleSeedPolicies}
              disabled={isPending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              <Database className="h-3.5 w-3.5" aria-hidden="true" />
              Seed 49-Key Policy Matrix ({state.persistedPolicyCount}/49)
            </button>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <th className="px-3.5 py-2.5 font-medium">Command Key</th>
                  <th className="px-3 py-2.5 font-medium">Domain</th>
                  <th className="px-3 py-2.5 font-medium">Execution Mode</th>
                  <th className="px-3 py-2.5 font-medium">Policy Mode</th>
                  <th className="px-3 py-2.5 text-right font-medium">
                    Threshold
                  </th>
                  <th className="px-3 py-2.5 text-right font-medium">Edit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredPolicies.map((p) => {
                  const isEditing = editingPolicyKey === p.commandKey;
                  return (
                    <tr key={p.commandKey}>
                      <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-900">
                        {p.commandKey}
                      </td>
                      <td className="px-3 py-2.5 text-slate-600">{p.domain}</td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-500">
                        {p.executionMode}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px]">
                        {isEditing ? (
                          <select
                            aria-label={`Policy mode for ${p.commandKey}`}
                            value={editPolicyMode}
                            onChange={(e) =>
                              setEditPolicyMode(
                                e.target
                                  .value as MakerCheckerConfigDto["policyMode"]
                              )
                            }
                            className="h-7 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px]"
                          >
                            <option value="DISABLED">DISABLED</option>
                            <option value="ALWAYS_REQUIRED">
                              ALWAYS_REQUIRED
                            </option>
                            <option value="THRESHOLD_GATED">
                              THRESHOLD_GATED
                            </option>
                          </select>
                        ) : (
                          <span
                            className={
                              p.policyMode === "ALWAYS_REQUIRED"
                                ? "font-semibold text-amber-700"
                                : p.policyMode === "THRESHOLD_GATED"
                                  ? "font-semibold text-emerald-700"
                                  : "text-slate-500"
                            }
                          >
                            {p.policyMode}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                        {isEditing ? (
                          <input
                            aria-label={`Threshold for ${p.commandKey}`}
                            type="text"
                            inputMode="decimal"
                            disabled={editPolicyMode !== "THRESHOLD_GATED"}
                            value={
                              editPolicyMode === "THRESHOLD_GATED"
                                ? editThresholdDecimal
                                : "0.00"
                            }
                            onChange={(e) =>
                              setEditThresholdDecimal(e.target.value)
                            }
                            className="h-7 w-24 rounded border border-slate-300 bg-white px-2 text-right font-mono text-[11px] disabled:bg-slate-100"
                          />
                        ) : p.policyMode === "THRESHOLD_GATED" ? (
                          formatMinor(BigInt(p.thresholdMinor), p.thresholdAsset)
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {isEditing ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleSavePolicy(p)}
                              disabled={isPending}
                              className="rounded bg-emerald-700 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-800"
                            >
                              Stage
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingPolicyKey(null)}
                              className="rounded border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => startEditPolicy(p)}
                            disabled={
                              p.executionMode === "MULTI_TX_ORCHESTRATOR"
                            }
                            aria-label={`Configure ${p.commandKey}`}
                            className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30"
                          >
                            <Sliders
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
