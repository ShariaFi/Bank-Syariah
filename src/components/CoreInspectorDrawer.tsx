"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { CoreInspectorSnapshotDto } from "@/lib/registry/app-registry";

export type FirebaseHealthState =
  | { readonly status: "loading" }
  | {
      readonly status: "ok";
      readonly projectId: string;
      readonly databaseId: string;
      readonly credentialSource: string;
      readonly configSource: string;
      readonly latencyMs: number;
      readonly firestoreReachable: true;
    }
  | {
      readonly status: "error";
      readonly errorCode: string;
      readonly message: string;
      readonly remediation: string;
    };

interface CoreInspectorDrawerProps {
  open: boolean;
  onClose: () => void;
  snapshot: CoreInspectorSnapshotDto;
  health: FirebaseHealthState;
  onRefreshProbe: () => Promise<void>;
  onRefreshSnapshot: () => Promise<void>;
  onRotateEpoch: () => Promise<{ ok: boolean; message: string }>;
  isBusy: boolean;
}

export function CoreInspectorDrawer({
  open,
  onClose,
  snapshot,
  health,
  onRefreshProbe,
  onRefreshSnapshot,
  onRotateEpoch,
  isBusy,
}: CoreInspectorDrawerProps) {
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotationFeedback, setRotationFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const handleConfirmRotate = async () => {
    setRotationFeedback(null);
    const result = await onRotateEpoch();
    setRotationFeedback(result);
    if (result.ok) {
      setConfirmRotate(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="inspector-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 z-40 bg-slate-900/25 backdrop-blur-[1px]"
            aria-hidden="true"
          />

          <motion.aside
            key="inspector-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Financial Core Inspector"
            initial={{ x: "100%", opacity: 0.95 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: "100%", opacity: 0.95 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-slate-900">
                  Financial Core Inspector
                </h2>
                <p className="text-xs text-slate-500">
                  Live execution context, epoch state, and Firestore probe
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Financial Core Inspector"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
              {/* Execution Context & Epoch */}
              <section aria-labelledby="inspector-context-heading">
                <div className="mb-3 flex items-center justify-between">
                  <h3
                    id="inspector-context-heading"
                    className="text-xs font-semibold tracking-wide text-slate-500"
                  >
                    Execution Context
                  </h3>
                  <button
                    type="button"
                    onClick={() => void onRefreshSnapshot()}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isBusy ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    Refresh
                  </button>
                </div>

                <dl className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/50 text-sm">
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Tenant / Active Epoch</dt>
                    <dd className="font-mono text-xs font-medium text-slate-900 tabular-nums">
                      {snapshot.tenantId} / {snapshot.epochId}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Business Date</dt>
                    <dd className="font-mono text-xs font-medium text-slate-900 tabular-nums">
                      {snapshot.businessDate}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Prior COB Date</dt>
                    <dd className="font-mono text-xs text-slate-700 tabular-nums">
                      {snapshot.cobDate}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Date Epoch / Status</dt>
                    <dd className="font-mono text-xs font-medium text-slate-900 tabular-nums">
                      Day {snapshot.dateEpoch} · {snapshot.dayStatus}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Signed Actor / Role</dt>
                    <dd className="font-mono text-xs font-medium text-slate-900">
                      {snapshot.actorId} · {snapshot.role}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between px-4 py-2.5">
                    <dt className="text-slate-500">Active Office</dt>
                    <dd className="font-mono text-xs font-medium text-slate-900">
                      {snapshot.officeId}
                    </dd>
                  </div>
                </dl>
              </section>

              {/* Epoch Ledger Counters */}
              <section aria-labelledby="inspector-counters-heading">
                <h3
                  id="inspector-counters-heading"
                  className="mb-3 text-xs font-semibold tracking-wide text-slate-500"
                >
                  Epoch Ledger Telemetry
                </h3>
                <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-white">
                  <div className="px-3 py-3">
                    <div className="text-xs text-slate-500">Journals</div>
                    <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                      {snapshot.recentJournalCount}
                    </div>
                  </div>
                  <div className="px-3 py-3">
                    <div className="text-xs text-slate-500">Approvals</div>
                    <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                      {snapshot.pendingApprovalCount}
                    </div>
                  </div>
                  <div className="px-3 py-3">
                    <div className="text-xs text-slate-500">Audit Seq</div>
                    <div className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                      {snapshot.lastAuditSeq}
                    </div>
                  </div>
                </div>
                <p className="mt-2 font-mono text-xs text-slate-500">
                  Audit chain head: {snapshot.lastAuditHashPrefix}
                </p>
              </section>

              {/* Firebase Admin Health */}
              <section aria-labelledby="inspector-firebase-heading">
                <div className="mb-3 flex items-center justify-between">
                  <h3
                    id="inspector-firebase-heading"
                    className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-500"
                  >
                    <Database className="h-3.5 w-3.5" aria-hidden="true" />
                    Firebase Admin Connection
                  </h3>
                  <button
                    type="button"
                    onClick={() => void onRefreshProbe()}
                    disabled={health.status === "loading"}
                    className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-emerald-700 transition-colors hover:bg-emerald-50 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${
                        health.status === "loading" ? "animate-spin" : ""
                      }`}
                      aria-hidden="true"
                    />
                    Re-probe
                  </button>
                </div>

                {health.status === "loading" && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
                    Running live Firestore read/write bootstrap probe...
                  </div>
                )}

                {health.status === "ok" && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-4">
                    <div className="flex items-center gap-2 text-sm font-medium text-emerald-800">
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>Firestore Reachable</span>
                      <span className="ml-auto font-mono text-xs tabular-nums">
                        {health.latencyMs}ms
                      </span>
                    </div>
                    <dl className="mt-3 space-y-1.5 text-xs">
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-500">Project ID</dt>
                        <dd className="truncate font-mono text-slate-900">
                          {health.projectId}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-500">Database ID</dt>
                        <dd className="truncate font-mono text-slate-900">
                          {health.databaseId}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-500">Credential</dt>
                        <dd className="truncate font-mono text-slate-700">
                          {health.credentialSource}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-slate-500">Config Source</dt>
                        <dd className="truncate font-mono text-slate-700">
                          {health.configSource}
                        </dd>
                      </div>
                    </dl>
                  </div>
                )}

                {health.status === "error" && (
                  <div className="rounded-lg border border-rose-200 bg-rose-50/50 p-4 text-xs">
                    <div className="flex items-center gap-2 text-sm font-medium text-rose-800">
                      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{health.errorCode}</span>
                    </div>
                    <p className="mt-2 leading-relaxed text-rose-900/90">
                      {health.message}
                    </p>
                    <p className="mt-2 border-t border-rose-200/80 pt-2 leading-relaxed text-slate-700">
                      {health.remediation}
                    </p>
                  </div>
                )}
              </section>

              {/* Non-Destructive Epoch Rotation */}
              <section
                aria-labelledby="inspector-rotation-heading"
                className="rounded-lg border border-slate-200 bg-white p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3
                      id="inspector-rotation-heading"
                      className="text-sm font-semibold text-slate-900"
                    >
                      Non-Destructive Demo Epoch Reset
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600">
                      Archives <span className="font-mono">{snapshot.epochId}</span>{" "}
                      with full audit history intact and activates the next clean
                      epoch at business date 2026-01-15.
                    </p>
                  </div>
                  <ShieldCheck
                    className="h-4 w-4 shrink-0 text-slate-400"
                    aria-hidden="true"
                  />
                </div>

                {!confirmRotate ? (
                  <button
                    type="button"
                    onClick={() => {
                      setRotationFeedback(null);
                      setConfirmRotate(true);
                    }}
                    disabled={isBusy || health.status !== "ok"}
                    className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Reset Demo Epoch
                  </button>
                ) : (
                  <div className="mt-3 space-y-2 rounded-md border border-amber-200 bg-amber-50/70 p-3">
                    <p className="text-xs font-medium text-amber-900">
                      Archive {snapshot.epochId} and rotate to the next epoch?
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleConfirmRotate()}
                        disabled={isBusy}
                        className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-800 disabled:opacity-50"
                      >
                        {isBusy ? "Rotating..." : "Confirm Rotation"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRotate(false)}
                        disabled={isBusy}
                        className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {rotationFeedback && (
                  <p
                    role="status"
                    className={`mt-2.5 text-xs ${
                      rotationFeedback.ok ? "text-emerald-700" : "text-rose-700"
                    }`}
                  >
                    {rotationFeedback.message}
                  </p>
                )}
              </section>
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
