"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useTransition,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  Building2,
  Calendar,
  CheckCircle2,
  Database,
  Layers,
  Menu,
  PanelRight,
  RotateCcw,
  UserCheck,
  X,
} from "lucide-react";
import {
  APP_CATEGORY_META,
  DEMO_ACTOR_LIST,
  DEMO_OFFICE_LIST,
  type AppCategory,
  type CoreInspectorSnapshotDto,
  type DemoActorId,
} from "@/lib/registry/app-registry";
import { NAV_ITEMS } from "@/lib/registry/nav-items";
import {
  getInspectorSnapshotAction,
  rotateDemoEpochAction,
  switchDemoActorAction,
  switchDemoOfficeAction,
} from "@/app/actions/session-actions";
import {
  CoreInspectorDrawer,
  type FirebaseHealthState,
} from "./CoreInspectorDrawer";
import { IconResolver } from "./IconResolver";

interface ShellContextValue {
  openInspector: () => void;
  refreshHealthProbe: () => Promise<void>;
  health: FirebaseHealthState;
  snapshot: CoreInspectorSnapshotDto;
}

const ShellContext = createContext<ShellContextValue | null>(null);

export function useShellContext(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error("useShellContext must be used inside AppShell.");
  }
  return ctx;
}

interface AppShellProps {
  initialSnapshot: CoreInspectorSnapshotDto;
  initialFirestoreConnected: boolean;
  initialHealth?: FirebaseHealthState | null;
  children: React.ReactNode;
}

export function AppShell({
  initialSnapshot,
  initialFirestoreConnected,
  initialHealth = null,
  children,
}: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const initialKey = `${initialSnapshot.epochId}:${initialSnapshot.actorId}:${initialSnapshot.officeId}:${initialSnapshot.businessDate}:${initialSnapshot.recentJournalCount}:${initialSnapshot.pendingApprovalCount}:${initialSnapshot.lastAuditSeq}`;
  const [snapshotOverride, setSnapshotOverride] = useState<{
    baseKey: string;
    data: CoreInspectorSnapshotDto;
  } | null>(null);
  const snapshot =
    snapshotOverride && snapshotOverride.baseKey === initialKey
      ? snapshotOverride.data
      : initialSnapshot;

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [health, setHealth] = useState<FirebaseHealthState>(
    initialHealth ?? { status: "loading" }
  );

  const fetchFirebaseHealth = useCallback(
    async (): Promise<FirebaseHealthState> => {
      try {
        const res = await fetch("/api/health/firebase", {
          method: "GET",
          cache: "no-store",
        });
        const json = (await res.json()) as Record<string, unknown>;
        if (res.ok && json.ok === true) {
          return {
            status: "ok",
            projectId: String(json.projectId ?? ""),
            databaseId: String(json.databaseId ?? "(default)"),
            credentialSource: String(json.credentialSource ?? ""),
            configSource: String(json.configSource ?? ""),
            latencyMs: Number(json.latencyMs ?? 0),
            firestoreReachable: true,
          };
        }
        return {
          status: "error",
          errorCode: String(json.errorCode ?? "FIREBASE_UNREACHABLE"),
          message: String(
            json.message ?? "Firestore probe returned an error status."
          ),
          remediation: String(
            json.remediation ??
              "Verify Firebase Admin credentials and IAM permissions."
          ),
        };
      } catch (err: unknown) {
        return {
          status: "error",
          errorCode: "FIREBASE_UNREACHABLE",
          message:
            err instanceof Error
              ? err.message
              : "Network error calling /api/health/firebase.",
          remediation:
            "Ensure the Next.js server is running and /api/health/firebase is reachable.",
        };
      }
    },
    []
  );

  const refreshHealthProbe = useCallback(async () => {
    setHealth({ status: "loading" });
    const next = await fetchFirebaseHealth();
    setHealth(next);
  }, [fetchFirebaseHealth]);

  const refreshSnapshot = useCallback(async () => {
    const result = await getInspectorSnapshotAction();
    if (result.ok) {
      setSnapshotOverride({
        baseKey: initialKey,
        data: result.data as CoreInspectorSnapshotDto,
      });
    }
  }, [initialKey]);

  const hasInitialHealth = initialHealth !== null;

  useEffect(() => {
    if (hasInitialHealth) return;
    let active = true;
    void fetchFirebaseHealth().then((next) => {
      if (active) {
        setHealth(next);
      }
    });
    return () => {
      active = false;
    };
  }, [fetchFirebaseHealth, hasInitialHealth]);

  const handleActorChange = (nextActorId: DemoActorId) => {
    setActionNotice(null);
    startTransition(async () => {
      const result = await switchDemoActorAction(nextActorId);
      if (result.ok) {
        setSnapshotOverride({
          baseKey: initialKey,
          data: {
            ...snapshot,
            actorId: result.data.actorId,
            role: result.data.role,
            officeId: result.data.officeId,
          },
        });
        router.refresh();
      } else {
        setActionNotice(result.message);
      }
    });
  };

  const handleOfficeChange = (nextOfficeId: string) => {
    setActionNotice(null);
    startTransition(async () => {
      const result = await switchDemoOfficeAction(nextOfficeId);
      if (result.ok) {
        setSnapshotOverride({
          baseKey: initialKey,
          data: {
            ...snapshot,
            actorId: result.data.actorId,
            role: result.data.role,
            officeId: result.data.officeId,
          },
        });
        router.refresh();
      } else {
        setActionNotice(result.message);
      }
    });
  };

  const handleRotateEpoch = useCallback(async () => {
    const result = await rotateDemoEpochAction();
    if (result.ok) {
      await refreshSnapshot();
      router.refresh();
      return {
        ok: true,
        message: `Rotated from ${result.data.previousEpochId} to ${result.data.newEpochId} (business date ${result.data.businessDate}).`,
      };
    }
    return {
      ok: false,
      message: `${result.code}: ${result.message}`,
    };
  }, [refreshSnapshot, router]);

  const groupedNav = useMemo(() => {
    const groups = new Map<AppCategory, typeof NAV_ITEMS[number][]>();
    const sorted = [...NAV_ITEMS].sort((a, b) => a.order - b.order);
    for (const item of sorted) {
      const list = groups.get(item.group) ?? [];
      list.push(item);
      groups.set(item.group, list);
    }
    return Array.from(groups.entries()).sort(
      ([a], [b]) => APP_CATEGORY_META[a].order - APP_CATEGORY_META[b].order
    );
  }, []);

  const currentActorDescriptor = useMemo(
    () =>
      DEMO_ACTOR_LIST.find((a) => a.id === snapshot.actorId) ??
      DEMO_ACTOR_LIST[0],
    [snapshot.actorId]
  );

  const contextValue = useMemo<ShellContextValue>(
    () => ({
      openInspector: () => setInspectorOpen(true),
      refreshHealthProbe,
      health,
      snapshot,
    }),
    [health, refreshHealthProbe, snapshot]
  );

  return (
    <ShellContext.Provider value={contextValue}>
      <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
        {/* Global Odoo-Style Operational Top Bar */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 lg:px-6">
          {/* Brand Zone */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <Link
              href="/"
              className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
            >
              Mizan Core
            </Link>
          </div>

          {/* Operational Context Controls */}
          <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
            {/* Business Date */}
            <div
              className="hidden sm:flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700 whitespace-nowrap shrink-0"
              title={`Business Date (${snapshot.dayStatus}) · Prior COB ${snapshot.cobDate}`}
            >
              <Calendar className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span className="text-slate-500">Biz Date</span>
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {snapshot.businessDate}
              </span>
            </div>

            {/* Office Selector */}
            <div className="hidden md:flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs shrink-0">
              <Building2 className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
              <label htmlFor="office-selector" className="sr-only">
                Active Office
              </label>
              <select
                id="office-selector"
                aria-label="Active Office"
                value={snapshot.officeId}
                disabled={isPending}
                onChange={(e) => handleOfficeChange(e.target.value)}
                className="bg-transparent font-mono text-xs font-medium text-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 rounded cursor-pointer"
              >
                {DEMO_OFFICE_LIST.map((office) => (
                  <option key={office.id} value={office.id}>
                    {office.id}
                  </option>
                ))}
              </select>
            </div>

            {/* Demo Actor / Role Switcher */}
            <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs shrink">
              <UserCheck className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
              <label htmlFor="actor-selector" className="sr-only">
                Demo Actor
              </label>
              <select
                id="actor-selector"
                aria-label="Demo Actor"
                value={snapshot.actorId}
                disabled={isPending}
                onChange={(e) =>
                  handleActorChange(e.target.value as DemoActorId)
                }
                className="max-w-[132px] sm:max-w-none truncate bg-transparent font-mono text-xs font-medium text-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 rounded cursor-pointer"
              >
                {DEMO_ACTOR_LIST.map((actor) => (
                  <option key={actor.id} value={actor.id}>
                    {actor.id} ({actor.role})
                  </option>
                ))}
              </select>
            </div>

            {/* Active Epoch + Quick Reset Trigger */}
            <button
              type="button"
              onClick={() => setInspectorOpen(true)}
              aria-label={`Active epoch ${snapshot.epochId}, open epoch controls`}
              className="hidden xl:inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Layers className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span className="font-mono tabular-nums">{snapshot.epochId}</span>
              <RotateCcw className="h-3 w-3 text-slate-400" aria-hidden="true" />
            </button>

            {/* Firebase Connection Status Indicator (Real Live Telemetry) */}
            <button
              type="button"
              onClick={() => setInspectorOpen(true)}
              aria-label="Firebase connection diagnostics"
              data-testid="firebase-status-button"
              className={`hidden sm:inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                health.status === "ok"
                  ? "border-emerald-200 bg-emerald-50/70 text-emerald-800 hover:bg-emerald-50"
                  : health.status === "error"
                    ? "border-rose-200 bg-rose-50/70 text-rose-800 hover:bg-rose-50"
                    : "border-slate-200 bg-slate-50 text-slate-600"
              }`}
            >
              {health.status === "ok" ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  <span>Firestore</span>
                  <span className="font-mono tabular-nums">{health.latencyMs}ms</span>
                </>
              ) : health.status === "error" ? (
                <>
                  <AlertCircle className="h-3.5 w-3.5 text-rose-700" aria-hidden="true" />
                  <span>Firestore Offline</span>
                </>
              ) : (
                <>
                  <Database className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  <span>
                    {initialFirestoreConnected ? "Checking..." : "Probing..."}
                  </span>
                </>
              )}
            </button>

            {/* Financial Core Inspector Toggle */}
            <button
              type="button"
              onClick={() => setInspectorOpen(true)}
              aria-label="Open Financial Core Inspector"
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-slate-900 px-2.5 sm:px-3 text-xs font-medium text-white transition-colors hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 whitespace-nowrap shrink-0"
            >
              <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Core Inspector</span>
            </button>
          </div>
        </header>

        {actionNotice && (
          <div
            role="alert"
            className="flex items-center justify-between border-b border-rose-200 bg-rose-50 px-6 py-2 text-xs text-rose-800"
          >
            <span>{actionNotice}</span>
            <button
              type="button"
              onClick={() => setActionNotice(null)}
              className="font-medium underline"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="flex flex-1">
          {/* Desktop Left Sidebar */}
          <aside className="hidden w-60 shrink-0 flex-col justify-between border-r border-slate-200 bg-white lg:flex">
            <nav aria-label="Primary modules" className="space-y-6 px-3 py-5">
              {groupedNav.map(([category, items]) => (
                <div key={category}>
                  <div className="px-3 text-xs font-medium text-slate-400">
                    {APP_CATEGORY_META[category].label}
                  </div>
                  <ul className="mt-1.5 space-y-0.5">
                    {items.map((item) => {
                      const active = pathname === item.href;
                      return (
                        <li key={item.id}>
                          <Link
                            href={item.href}
                            className={`flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                              active
                                ? "bg-emerald-50 text-emerald-800"
                                : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                            }`}
                          >
                            <IconResolver
                              name={item.iconName}
                              className={`h-4 w-4 shrink-0 ${
                                active ? "text-emerald-700" : "text-slate-400"
                              }`}
                            />
                            <span className="truncate">{item.label}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </nav>

            {/* Active Session Summary Footer (Unboxed Hairline Top Divider) */}
            <div className="border-t border-slate-200 px-4 py-4 text-xs">
              <div className="font-medium text-slate-900">
                {currentActorDescriptor.displayName}
              </div>
              <div className="mt-0.5 text-slate-500">
                {currentActorDescriptor.title}
              </div>
              <div className="mt-2.5 flex items-center gap-1.5 font-mono text-[11px] text-slate-500 tabular-nums">
                <span>{snapshot.officeId}</span>
                <span aria-hidden="true">·</span>
                <span>{snapshot.epochId}</span>
                <span aria-hidden="true">·</span>
                <span>Day {snapshot.dateEpoch}</span>
              </div>
            </div>
          </aside>

          {/* Mobile Slide-Over Navigation Drawer */}
          <AnimatePresence>
            {mobileNavOpen && (
              <>
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16 }}
                  onClick={() => setMobileNavOpen(false)}
                  className="fixed inset-0 z-40 bg-slate-900/25 lg:hidden"
                  aria-hidden="true"
                />
                <motion.aside
                  role="dialog"
                  aria-modal="true"
                  aria-label="Mobile Navigation"
                  initial={{ x: "-100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "-100%" }}
                  transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                  className="fixed inset-y-0 left-0 z-50 flex w-72 flex-col justify-between border-r border-slate-200 bg-white lg:hidden"
                >
                  <div>
                    <div className="flex h-14 items-center justify-between border-b border-slate-200 px-4">
                      <span className="font-display text-base font-bold text-slate-900">
                        Mizan Core
                      </span>
                      <button
                        type="button"
                        onClick={() => setMobileNavOpen(false)}
                        aria-label="Close navigation menu"
                        className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>

                    {/* Mobile Business Date & Office Controls */}
                    <div className="space-y-3 border-b border-slate-200 px-4 py-4 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">Business Date</span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums">
                          {snapshot.businessDate}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="mobile-office-selector"
                          className="text-slate-500"
                        >
                          Office
                        </label>
                        <select
                          id="mobile-office-selector"
                          value={snapshot.officeId}
                          disabled={isPending}
                          onChange={(e) => handleOfficeChange(e.target.value)}
                          className="rounded border border-slate-200 bg-white px-2 py-1 font-mono text-xs font-medium text-slate-900"
                        >
                          {DEMO_OFFICE_LIST.map((office) => (
                            <option key={office.id} value={office.id}>
                              {office.id} — {office.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <nav aria-label="Mobile modules" className="space-y-5 px-3 py-4">
                      {groupedNav.map(([category, items]) => (
                        <div key={category}>
                          <div className="px-3 text-xs font-medium text-slate-400">
                            {APP_CATEGORY_META[category].label}
                          </div>
                          <ul className="mt-1.5 space-y-0.5">
                            {items.map((item) => {
                              const active = pathname === item.href;
                              return (
                                <li key={item.id}>
                                  <Link
                                    href={item.href}
                                    onClick={() => setMobileNavOpen(false)}
                                    className={`flex items-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium ${
                                      active
                                        ? "bg-emerald-50 text-emerald-800"
                                        : "text-slate-700 hover:bg-slate-50"
                                    }`}
                                  >
                                    <IconResolver
                                      name={item.iconName}
                                      className="h-4 w-4 shrink-0"
                                    />
                                    <span>{item.label}</span>
                                  </Link>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      ))}
                    </nav>
                  </div>

                  <div className="border-t border-slate-200 px-4 py-4 text-xs text-slate-500">
                    <div className="font-medium text-slate-900">
                      {currentActorDescriptor.displayName}
                    </div>
                    <div className="mt-1 font-mono tabular-nums">
                      {snapshot.actorId} · {snapshot.role} · {snapshot.epochId}
                    </div>
                  </div>
                </motion.aside>
              </>
            )}
          </AnimatePresence>

          {/* Main Content Viewport */}
          <main className="flex-1 overflow-x-hidden">
            <motion.div
              key={pathname}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8"
            >
              {children}
            </motion.div>
          </main>
        </div>

        <CoreInspectorDrawer
          open={inspectorOpen}
          onClose={() => setInspectorOpen(false)}
          snapshot={snapshot}
          health={health}
          onRefreshProbe={refreshHealthProbe}
          onRefreshSnapshot={refreshSnapshot}
          onRotateEpoch={handleRotateEpoch}
          isBusy={isPending}
        />
      </div>
    </ShellContext.Provider>
  );
}
