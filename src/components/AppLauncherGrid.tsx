"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  APP_CATEGORY_META,
  APP_REGISTRY,
  type AppCategory,
  type DynamicBadgeKey,
} from "@/lib/registry/app-registry";
import { ASSET_SPECS, formatMinor } from "@/lib/money";
import { IconResolver } from "./IconResolver";
import { useShellContext } from "./AppShell";

const ACCENT_ICON_STYLES: Readonly<Record<string, string>> = {
  emerald: "bg-emerald-50 text-emerald-700",
  amber: "bg-amber-50 text-amber-700",
  indigo: "bg-indigo-50 text-indigo-700",
  sky: "bg-sky-50 text-sky-700",
  slate: "bg-slate-100 text-slate-700",
};

interface AppLauncherGridProps {
  badgeMap: Partial<Record<DynamicBadgeKey, number | string>>;
}

export function AppLauncherGrid({ badgeMap }: AppLauncherGridProps) {
  const { openInspector, refreshHealthProbe, health, snapshot } =
    useShellContext();
  const [selectedCategory, setSelectedCategory] = useState<AppCategory | "ALL">(
    "ALL"
  );
  const [searchQuery, setSearchQuery] = useState("");

  const availableCategories = useMemo(() => {
    const present = new Set<AppCategory>(APP_REGISTRY.map((t) => t.category));
    return (Object.keys(APP_CATEGORY_META) as AppCategory[])
      .filter((cat) => present.has(cat))
      .sort((a, b) => APP_CATEGORY_META[a].order - APP_CATEGORY_META[b].order);
  }, []);

  const filteredTiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return APP_REGISTRY.filter((tile) => {
      if (selectedCategory !== "ALL" && tile.category !== selectedCategory) {
        return false;
      }
      if (!query) return true;
      return (
        tile.title.toLowerCase().includes(query) ||
        tile.subtitle.toLowerCase().includes(query) ||
        APP_CATEGORY_META[tile.category].label.toLowerCase().includes(query)
      );
    });
  }, [searchQuery, selectedCategory]);

  const sampleMinorFormats = useMemo(
    () => [
      {
        code: ASSET_SPECS.USD.code,
        scale: ASSET_SPECS.USD.scale,
        unit: "Minor cent (100n)",
        sample: formatMinor(1250050n, "USD"),
      },
      {
        code: ASSET_SPECS.GOLD_G.code,
        scale: ASSET_SPECS.GOLD_G.scale,
        unit: "Milligram (1000n)",
        sample: formatMinor(10125n, "GOLD_G"),
      },
      {
        code: ASSET_SPECS.SPEC_UNIT.code,
        scale: ASSET_SPECS.SPEC_UNIT.scale,
        unit: "Milli-unit (1000n)",
        sample: formatMinor(250500n, "SPEC_UNIT"),
      },
    ],
    []
  );

  return (
    <div className="space-y-8">
      {/* Hero / Workspace Orientation Header */}
      <section className="flex flex-col justify-between gap-6 border-b border-slate-200 pb-8 md:flex-row md:items-end">
        <div className="max-w-2xl space-y-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
            <span>Tenant {snapshot.tenantId}</span>
            <span aria-hidden="true">·</span>
            <span>Epoch {snapshot.epochId}</span>
            <span aria-hidden="true">·</span>
            <span>Business Date {snapshot.businessDate}</span>
            <span aria-hidden="true">·</span>
            <span>COB {snapshot.cobDate}</span>
            <span aria-hidden="true">·</span>
            <span>Day {snapshot.dayStatus}</span>
          </div>
          <h1 className="text-balance text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Islamic Core Banking &amp; Trade Finance
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            Server-enforced minor-unit ledger foundation with isolated epoch
            persistence, signed actor sessions, and modular Odoo-style
            operational workspaces.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => void refreshHealthProbe()}
            disabled={health.status === "loading"}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                health.status === "loading" ? "animate-spin" : ""
              }`}
              aria-hidden="true"
            />
            Probe Firestore
          </button>
          <button
            type="button"
            onClick={openInspector}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 whitespace-nowrap shrink-0"
          >
            Inspect Core Runtime
          </button>
        </div>
      </section>

      {/* Real Firestore Unreachable Diagnostic Notice */}
      {health.status === "error" && (
        <section
          role="status"
          aria-label="Firestore connectivity notice"
          className="rounded-lg border border-amber-200 bg-amber-50/60 p-4"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-3">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <div className="space-y-1 text-xs">
                <div className="font-semibold text-amber-950">
                  Firebase Admin probe reported{" "}
                  <span className="font-mono">{health.errorCode}</span>
                </div>
                <p className="text-amber-900/90 leading-relaxed">
                  {health.message}
                </p>
                <p className="text-slate-700 leading-relaxed">
                  {health.remediation}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void refreshHealthProbe()}
              className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-50 whitespace-nowrap shrink-0 self-start"
            >
              Retry Probe
            </button>
          </div>
        </section>
      )}

      {/* App Launcher Filter Bar */}
      <section aria-labelledby="launcher-heading" className="space-y-4">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3">
            <h2
              id="launcher-heading"
              className="text-base font-semibold tracking-tight text-slate-900"
            >
              Application Launcher
            </h2>
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {filteredTiles.length} of {APP_REGISTRY.length} registered
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Interactive Category Filter */}
            <div
              role="group"
              aria-label="Filter modules by category"
              className="flex items-center gap-1 rounded-lg bg-slate-100 p-1"
            >
              <button
                type="button"
                onClick={() => setSelectedCategory("ALL")}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  selectedCategory === "ALL"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                All Modules
              </button>
              {availableCategories.map((category) => (
                <button
                  key={category}
                  type="button"
                  onClick={() => setSelectedCategory(category)}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    selectedCategory === category
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {APP_CATEGORY_META[category].label}
                </button>
              ))}
            </div>

            {/* Search Input */}
            <div className="relative w-full sm:w-auto">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <label htmlFor="launcher-search" className="sr-only">
                Search applications
              </label>
              <input
                id="launcher-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter modules..."
                className="h-8 w-full sm:w-52 rounded-lg border border-slate-200 bg-white pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 outline-none focus:border-emerald-700 focus:ring-1 focus:ring-emerald-700"
              />
            </div>
          </div>
        </div>

        {/* Odoo App Tile Grid */}
        {filteredTiles.length === 0 ? (
          <div className="rounded-lg border border-slate-200 bg-white px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-900">
              No matching modules found
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Adjust your search query or reset the category filter to view
              registered applications.
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setSelectedCategory("ALL");
              }}
              className="mt-4 rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Reset Filters
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filteredTiles.map((tile) => {
              const badgeValue = tile.dynamicBadgeKey
                ? badgeMap[tile.dynamicBadgeKey]
                : undefined;
              const iconClasses =
                ACCENT_ICON_STYLES[tile.accentColor] ??
                ACCENT_ICON_STYLES.slate;

              const tileInner = (
                <>
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div
                        className={`flex h-10 w-10 items-center justify-center rounded-lg ${iconClasses}`}
                      >
                        <IconResolver name={tile.iconName} className="h-5 w-5" />
                      </div>
                      <ArrowUpRight
                        className="h-4 w-4 text-slate-400 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-slate-700"
                        aria-hidden="true"
                      />
                    </div>
                    <h3 className="mt-4 text-sm font-semibold text-slate-900">
                      {tile.title}
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600">
                      {tile.subtitle}
                    </p>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 text-xs text-slate-500">
                    <span>{APP_CATEGORY_META[tile.category].label}</span>
                    {badgeValue !== undefined && (
                      <span className="font-mono font-medium text-slate-800 tabular-nums">
                        {String(badgeValue)}
                      </span>
                    )}
                  </div>
                </>
              );

              if (tile.href === "/") {
                return (
                  <button
                    key={tile.id}
                    type="button"
                    onClick={openInspector}
                    className="group flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5 text-left transition-colors hover:border-slate-300 hover:bg-slate-50/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
                  >
                    {tileInner}
                  </button>
                );
              }

              return (
                <Link
                  key={tile.id}
                  href={tile.href}
                  className="group flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5 transition-colors hover:border-slate-300 hover:bg-slate-50/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
                >
                  {tileInner}
                </Link>
              );
            })}
          </div>
        )}
      </section>

      {/* Foundation Runtime Contract Reference */}
      <section
        aria-labelledby="foundation-contract-heading"
        className="space-y-4 pt-2"
      >
        <h2
          id="foundation-contract-heading"
          className="text-base font-semibold tracking-tight text-slate-900"
        >
          Runtime Foundation &amp; Precision Contract
        </h2>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Asset Minor-Unit Registry */}
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <h3 className="text-sm font-semibold text-slate-900">
              BigInt Minor-Unit Scales
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Zero IEEE-754 floating point across balances, legs, and commodity
              quantities.
            </p>
            <table className="mt-4 w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="pb-2 font-medium">Asset</th>
                  <th className="pb-2 font-medium">Scale</th>
                  <th className="pb-2 text-right font-medium">Sample</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {sampleMinorFormats.map((item) => (
                  <tr key={item.code}>
                    <td className="py-2 font-medium text-slate-900">
                      {item.code}
                    </td>
                    <td className="py-2 text-slate-600">{item.scale}</td>
                    <td className="py-2 text-right text-slate-900">
                      {item.sample}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Active Session & Epoch */}
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <h3 className="text-sm font-semibold text-slate-900">
              Per-Request Actor &amp; Epoch Context
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Signed HTTP-only cookies bound cleanly to active epoch state.
            </p>
            <dl className="mt-4 divide-y divide-slate-100 text-xs">
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Active Actor</dt>
                <dd className="font-mono font-medium text-slate-900">
                  {snapshot.actorId}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Assigned Role</dt>
                <dd className="font-mono font-medium text-slate-900">
                  {snapshot.role}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Active Office</dt>
                <dd className="font-mono font-medium text-slate-900">
                  {snapshot.officeId}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Active Epoch</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums">
                  {snapshot.epochId} (Day {snapshot.dateEpoch})
                </dd>
              </div>
            </dl>
          </div>

          {/* Persistence & Boundary Guarantees */}
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <h3 className="text-sm font-semibold text-slate-900">
              Server Boundary &amp; Persistence
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              All reads and writes traverse the server-only Firebase Admin
              contract.
            </p>
            <dl className="mt-4 divide-y divide-slate-100 text-xs">
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Client Firestore Rules</dt>
                <dd className="font-mono font-medium text-slate-900">
                  Strict Lockout
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Composite Indexes</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums">
                  0 Required
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Firestore Probe</dt>
                <dd className="font-mono font-medium text-slate-900 tabular-nums">
                  {health.status === "ok"
                    ? `Reachable (${health.latencyMs}ms)`
                    : health.status === "error"
                      ? health.errorCode
                      : "Checking..."}
                </dd>
              </div>
              <div className="flex justify-between py-2">
                <dt className="text-slate-500">Active Database</dt>
                <dd className="max-w-[160px] truncate font-mono text-slate-700">
                  {health.status === "ok" ? health.databaseId : "—"}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </section>
    </div>
  );
}
