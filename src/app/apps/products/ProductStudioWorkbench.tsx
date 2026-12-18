"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  History,
  Layers,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  X,
} from "lucide-react";
import type { AssetCode } from "@/lib/money";
import type {
  BusinessDayStatus,
  DemoActorId,
  DemoActorRole,
} from "@/lib/registry/app-registry";
import {
  getProductRevisionsAction,
  getProductStudioDataAction,
  seedDefaultProductMappingsAction,
  simulateResolveProductGlAction,
  upsertProductMappingAction,
} from "./actions";

export type AccountingRegimeDto =
  | "CASH_BASED"
  | "ACCRUAL_PERIODIC"
  | "ACCRUAL_UPFRONT";

export type ProductDomainTypeDto =
  | "DEPOSIT_WADIAH"
  | "CUSTODY_METAL"
  | "PROCUREMENT"
  | "TELLER_VAULT"
  | "MURABAHA"
  | "SALAM"
  | "INVESTMENT_POOL_SYIRKAH"
  | "MEMBER_SHARES";

export type ProductLifecycleStatusDto =
  | "DRAFT"
  | "ACTIVE"
  | "DEPRECATED"
  | "ARCHIVED";

export type PaymentChannelCodeDto =
  | "CASH_VAULT"
  | "TELLER"
  | "WIRE"
  | "DEPOSIT_AUTO";

export type ChargeOverrideCodeDto =
  | "TAZIR"
  | "TAWIDH"
  | "SERVICE_FEE"
  | "CUSTODY_FEE";

export interface ProductGlMappingDto {
  productCode: string;
  displayName: string;
  domainType: ProductDomainTypeDto;
  primaryAsset: AssetCode;
  supportedAssets: AssetCode[];
  accountingRegime: AccountingRegimeDto;
  status: ProductLifecycleStatusDto;
  roleBindings: Record<string, string | undefined>;
  paymentTypeOverrides: Record<string, string | undefined>;
  chargeOverrides: Record<string, string | undefined>;
  updatedByUserId: string;
  updatedAtUtc: string;
  createdAtUtc: string;
  version: number;
}

export interface ProductValidationIssueDto {
  field: string;
  code: string;
  message: string;
}

export interface ProductValidationSummaryDto {
  productCode: string;
  valid: boolean;
  issues: ProductValidationIssueDto[];
  boundRoleCount: number;
  requiredRoleCount: number;
}

export interface StudioGlAccountDto {
  glCode: string;
  name: string;
  classification: string;
  usage: "HEADER" | "DETAIL";
  normalSide: "DEBIT" | "CREDIT";
  disabled: boolean;
  allowedAssets: string[];
}

export interface ProductRevisionDto {
  revisionId: string;
  productCode: string;
  version: number;
  changedByUserId: string;
  changeReason: string;
  recordedAtUtc: string;
  snapshot: ProductGlMappingDto;
}

export interface ProductStudioWorkbenchState {
  readonly tenantId: string;
  readonly epochId: string;
  readonly officeId: string;
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly businessDate: string;
  readonly dayStatus: BusinessDayStatus;
  readonly allowNeutralComparisonMode: boolean;
  readonly products: ProductGlMappingDto[];
  readonly validations: Record<string, ProductValidationSummaryDto>;
  readonly glAccounts: StudioGlAccountDto[];
}

type StudioTab = "CATALOG" | "EDITOR" | "SIMULATOR";

interface FeedbackBanner {
  type: "success" | "error";
  code?: string;
  message: string;
}

interface SimulationOutput {
  resolved: {
    glCode: string;
    glName: string;
    classification: string;
    normalBalance: string;
    resolutionSource:
      | "CHARGE_OVERRIDE"
      | "PAYMENT_TYPE_OVERRIDE"
      | "BASE_ROLE";
    resolvedFromKey: string;
    productCode: string;
    productVersion: number;
  };
  accountingRegime: string;
  executionPath: "TRANSACTION" | "STANDALONE";
}

const DOMAIN_ROLES_MAP: Readonly<Record<ProductDomainTypeDto, readonly string[]>> =
  {
    DEPOSIT_WADIAH: [
      "FUND_SOURCE",
      "TELLER_CASH",
      "DEPOSIT_CONTROL",
      "HOLD_ESCROW",
      "FEE_INCOME",
    ],
    CUSTODY_METAL: [
      "VAULT_BULLION",
      "CUSTODY_LIABILITY",
      "HOLD_ESCROW",
      "OPENING_CONTRA",
      "FEE_INCOME",
    ],
    PROCUREMENT: [
      "FUND_SOURCE",
      "INVENTORY_ASSET",
      "GOODS_IN_TRANSIT",
      "SUPPLIER_PAYABLE",
    ],
    TELLER_VAULT: [
      "VAULT_CASH",
      "TELLER_CASH",
      "CASH_VARIANCE",
      "CAPITAL_FUNDING_CONTRA",
    ],
    MURABAHA: [
      "FUND_SOURCE",
      "INVENTORY_ASSET",
      "RECEIVABLE_CONTROL",
      "DEFERRED_MARGIN_RECV",
      "OVERDUE_RECEIVABLE",
      "TAWIDH_RECEIVABLE",
      "UNEARNED_MARGIN",
      "OVERPAYMENT_SUSPENSE",
      "RECOGNIZED_MARGIN_INCOME",
      "LOSS_ALLOWANCE",
      "PROVISION_EXPENSE",
      "WRITE_OFF_EXPENSE",
      "BAD_DEBT_RECOVERY",
      "CHARITY_TAZIR_POOL",
      "TAWIDH_RECOVERY_INCOME",
      "FEE_INCOME",
    ],
    SALAM: [
      "FUND_SOURCE",
      "SALAM_ADVANCE",
      "SALAM_SPEC_CONTROL",
      "SALAM_SPEC_MEMO",
      "SALAM_INVENTORY",
      "SALAM_TRADING_GAIN",
      "OPERATING_LOSS_EXPENSE",
      "MULTI_ASSET_BRIDGE",
    ],
    INVESTMENT_POOL_SYIRKAH: [
      "FUND_SOURCE",
      "TEMP_SYIRKAH_POOL",
      "PROFIT_DIST_EXPENSE",
      "DIST_CLEARING",
    ],
    MEMBER_SHARES: [
      "FUND_SOURCE",
      "EQUITY_PAID_IN",
      "EQUITY_DIVIDEND_DEBIT",
      "DIST_CLEARING",
    ],
  };

const PAYMENT_CHANNELS: readonly PaymentChannelCodeDto[] = [
  "CASH_VAULT",
  "TELLER",
  "WIRE",
  "DEPOSIT_AUTO",
];

const CHARGE_CODES: readonly ChargeOverrideCodeDto[] = [
  "TAZIR",
  "TAWIDH",
  "SERVICE_FEE",
  "CUSTODY_FEE",
];

const ROLE_EXPECTED_CLASS: Readonly<Record<string, string>> = {
  FUND_SOURCE: "ASSET",
  TELLER_CASH: "ASSET",
  VAULT_CASH: "ASSET",
  VAULT_BULLION: "ASSET",
  DEPOSIT_CONTROL: "LIABILITY",
  CUSTODY_LIABILITY: "LIABILITY",
  HOLD_ESCROW: "LIABILITY",
  OPENING_CONTRA: "ASSET",
  FEE_INCOME: "INCOME",
  INVENTORY_ASSET: "ASSET",
  GOODS_IN_TRANSIT: "ASSET",
  SUPPLIER_PAYABLE: "LIABILITY",
  CASH_VARIANCE: "EXPENSE",
  CAPITAL_FUNDING_CONTRA: "EQUITY",
  RECEIVABLE_CONTROL: "ASSET",
  DEFERRED_MARGIN_RECV: "ASSET",
  OVERDUE_RECEIVABLE: "ASSET",
  TAWIDH_RECEIVABLE: "ASSET",
  UNEARNED_MARGIN: "LIABILITY",
  OVERPAYMENT_SUSPENSE: "LIABILITY",
  RECOGNIZED_MARGIN_INCOME: "INCOME",
  LOSS_ALLOWANCE: "ASSET (CONTRA)",
  PROVISION_EXPENSE: "EXPENSE",
  WRITE_OFF_EXPENSE: "EXPENSE",
  BAD_DEBT_RECOVERY: "INCOME",
  CHARITY_TAZIR_POOL: "LIABILITY (2410/2420)",
  TAWIDH_RECOVERY_INCOME: "INCOME",
  SALAM_ADVANCE: "ASSET",
  SALAM_SPEC_CONTROL: "ASSET",
  SALAM_SPEC_MEMO: "OFF_BALANCE_SHEET",
  SALAM_INVENTORY: "ASSET",
  SALAM_TRADING_GAIN: "INCOME",
  OPERATING_LOSS_EXPENSE: "EXPENSE",
  MULTI_ASSET_BRIDGE: "ASSET",
  TEMP_SYIRKAH_POOL: "EQUITY",
  PROFIT_DIST_EXPENSE: "EXPENSE",
  DIST_CLEARING: "LIABILITY",
  EQUITY_PAID_IN: "EQUITY",
  EQUITY_DIVIDEND_DEBIT: "EQUITY",
};

interface ProductStudioWorkbenchProps {
  initialData: ProductStudioWorkbenchState;
  initialError?: string | null;
}

export function ProductStudioWorkbench({
  initialData,
  initialError,
}: ProductStudioWorkbenchProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [state, setState] = useState<ProductStudioWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<StudioTab>("CATALOG");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { type: "error", message: initialError } : null
  );

  // Editor state
  const firstProduct = initialData.products[0] ?? null;
  const [selectedCode, setSelectedCode] = useState<string>(
    firstProduct?.productCode ?? "MRB-RETAIL-01"
  );
  const [editDisplayName, setEditDisplayName] = useState<string>(
    firstProduct?.displayName ?? ""
  );
  const [editRegime, setEditRegime] = useState<AccountingRegimeDto>(
    firstProduct?.accountingRegime ?? "ACCRUAL_PERIODIC"
  );
  const [editStatus, setEditStatus] = useState<ProductLifecycleStatusDto>(
    firstProduct?.status ?? "ACTIVE"
  );
  const [editRoleBindings, setEditRoleBindings] = useState<
    Record<string, string>
  >(
    firstProduct
      ? Object.fromEntries(
          Object.entries(firstProduct.roleBindings).map(([k, v]) => [
            k,
            v ?? "",
          ])
        )
      : {}
  );
  const [editPaymentOverrides, setEditPaymentOverrides] = useState<
    Record<string, string>
  >(
    firstProduct
      ? Object.fromEntries(
          Object.entries(firstProduct.paymentTypeOverrides).map(([k, v]) => [
            k,
            v ?? "",
          ])
        )
      : {}
  );
  const [editChargeOverrides, setEditChargeOverrides] = useState<
    Record<string, string>
  >(
    firstProduct
      ? Object.fromEntries(
          Object.entries(firstProduct.chargeOverrides).map(([k, v]) => [
            k,
            v ?? "",
          ])
        )
      : {}
  );
  const [editChangeReason, setEditChangeReason] = useState<string>(
    "Studio product-to-GL mapping review"
  );
  const [revisions, setRevisions] = useState<ProductRevisionDto[]>([]);
  const [showRevisions, setShowRevisions] = useState<boolean>(false);

  // Simulator state
  const [simProductCode, setSimProductCode] = useState<string>(
    firstProduct?.productCode ?? "MRB-RETAIL-01"
  );
  const [simRole, setSimRole] = useState<string>("FUND_SOURCE");
  const [simPaymentType, setSimPaymentType] = useState<
    PaymentChannelCodeDto | ""
  >("");
  const [simChargeCode, setSimChargeCode] = useState<
    ChargeOverrideCodeDto | ""
  >("");
  const [simAssetCode, setSimAssetCode] = useState<AssetCode | "">("");
  const [simPath, setSimPath] = useState<"TRANSACTION" | "STANDALONE">(
    "TRANSACTION"
  );
  const [simResult, setSimResult] = useState<SimulationOutput | null>(null);
  const [simError, setSimError] = useState<{
    code?: string;
    message: string;
  } | null>(null);

  const glByCode = useMemo(() => {
    const map = new Map<string, StudioGlAccountDto>();
    for (const g of state.glAccounts) {
      map.set(g.glCode, g);
    }
    return map;
  }, [state.glAccounts]);

  const detailGlCount = useMemo(
    () => state.glAccounts.filter((g) => g.usage === "DETAIL").length,
    [state.glAccounts]
  );

  const selectedProduct = useMemo(
    () => state.products.find((p) => p.productCode === selectedCode) ?? null,
    [state.products, selectedCode]
  );

  const simProduct = useMemo(
    () => state.products.find((p) => p.productCode === simProductCode) ?? null,
    [state.products, simProductCode]
  );

  const validProductCount = useMemo(
    () =>
      state.products.filter(
        (p) => state.validations[p.productCode]?.valid === true
      ).length,
    [state.products, state.validations]
  );

  const totalIssuesCount = useMemo(
    () =>
      state.products.reduce(
        (acc, p) => acc + (state.validations[p.productCode]?.issues.length ?? 0),
        0
      ),
    [state.products, state.validations]
  );

  const loadProductIntoEditor = (prod: ProductGlMappingDto) => {
    setSelectedCode(prod.productCode);
    setEditDisplayName(prod.displayName);
    setEditRegime(prod.accountingRegime);
    setEditStatus(prod.status);
    setEditRoleBindings(
      Object.fromEntries(
        Object.entries(prod.roleBindings).map(([k, v]) => [k, v ?? ""])
      )
    );
    setEditPaymentOverrides(
      Object.fromEntries(
        Object.entries(prod.paymentTypeOverrides).map(([k, v]) => [k, v ?? ""])
      )
    );
    setEditChargeOverrides(
      Object.fromEntries(
        Object.entries(prod.chargeOverrides).map(([k, v]) => [k, v ?? ""])
      )
    );
    setShowRevisions(false);
    setRevisions([]);
  };

  const reloadStudio = (preferredCode?: string) => {
    startTransition(async () => {
      const res = await getProductStudioDataAction();
      if (res.ok) {
        const next = res.data as unknown as ProductStudioWorkbenchState;
        setState(next);
        const target =
          next.products.find(
            (p) => p.productCode === (preferredCode ?? selectedCode)
          ) ?? next.products[0];
        if (target) {
          loadProductIntoEditor(target);
          if (
            !next.products.some((p) => p.productCode === simProductCode)
          ) {
            setSimProductCode(target.productCode);
          }
        }
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleSeedProducts = () => {
    setFeedback(null);
    startTransition(async () => {
      const res = await seedDefaultProductMappingsAction();
      if (res.ok) {
        setFeedback({
          type: "success",
          message: `Canonical 8-product matrix ready (${res.data.seededCount} newly seeded, ${res.data.existingCount} existing).`,
        });
        reloadStudio("MRB-RETAIL-01");
        router.refresh();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const handleSaveMapping = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProduct) return;
    setFeedback(null);

    startTransition(async () => {
      const cleanRoles: Record<string, string> = {};
      for (const [k, v] of Object.entries(editRoleBindings)) {
        if (v && v.trim()) cleanRoles[k] = v.trim();
      }
      const cleanPay: Record<string, string> = {};
      for (const [k, v] of Object.entries(editPaymentOverrides)) {
        if (v && v.trim()) cleanPay[k] = v.trim();
      }
      const cleanChg: Record<string, string> = {};
      for (const [k, v] of Object.entries(editChargeOverrides)) {
        if (v && v.trim()) cleanChg[k] = v.trim();
      }

      const res = await upsertProductMappingAction({
        productCode: selectedProduct.productCode,
        displayName: editDisplayName,
        domainType: selectedProduct.domainType,
        primaryAsset: selectedProduct.primaryAsset,
        supportedAssets: selectedProduct.supportedAssets,
        accountingRegime: editRegime,
        status: editStatus,
        roleBindings: cleanRoles as never,
        paymentTypeOverrides: cleanPay as never,
        chargeOverrides: cleanChg as never,
        changeReason: editChangeReason || "Studio mapping update",
        expectedVersion: selectedProduct.version,
      });

      if (res.ok) {
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            type: "success",
            message: `Mapping update ${res.data.commandId} staged as AWAITING_APPROVAL in Governance & COB.`,
          });
        } else {
          setFeedback({
            type: "success",
            message: `Saved ${selectedProduct.productCode} v${res.data.mapping?.version ?? selectedProduct.version + 1} (${res.data.commandId}). Immutable revision recorded.`,
          });
        }
        reloadStudio(selectedProduct.productCode);
        router.refresh();
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });
  };

  const handleLoadRevisions = () => {
    if (!selectedProduct) return;
    startTransition(async () => {
      const res = await getProductRevisionsAction(selectedProduct.productCode);
      if (res.ok) {
        setRevisions(res.data as unknown as ProductRevisionDto[]);
        setShowRevisions(true);
      } else {
        setFeedback({ type: "error", code: res.code, message: res.message });
      }
    });
  };

  const runSimulation = (override?: {
    productCode?: string;
    role?: string;
    paymentType?: PaymentChannelCodeDto | "";
    chargeCode?: ChargeOverrideCodeDto | "";
    assetCode?: AssetCode | "";
    executionPath?: "TRANSACTION" | "STANDALONE";
  }) => {
    const productCode = override?.productCode ?? simProductCode;
    const role = override?.role ?? simRole;
    const paymentType =
      override?.paymentType !== undefined
        ? override.paymentType
        : simPaymentType;
    const chargeCode =
      override?.chargeCode !== undefined ? override.chargeCode : simChargeCode;
    const assetCode =
      override?.assetCode !== undefined ? override.assetCode : simAssetCode;
    const executionPath = override?.executionPath ?? simPath;

    setSimProductCode(productCode);
    setSimRole(role);
    setSimPaymentType(paymentType);
    setSimChargeCode(chargeCode);
    setSimAssetCode(assetCode);
    setSimPath(executionPath);
    setSimError(null);
    setSimResult(null);

    startTransition(async () => {
      const res = await simulateResolveProductGlAction({
        productCode,
        role: role as never,
        paymentType,
        chargeCode,
        assetCode,
        executionPath,
      });
      if (res.ok) {
        setSimResult(res.data);
      } else {
        setSimError({ code: res.code, message: res.message });
      }
    });
  };

  const editorRolesList = useMemo(() => {
    if (!selectedProduct) return [];
    const base = DOMAIN_ROLES_MAP[selectedProduct.domainType] ?? [];
    const extra = Object.keys(editRoleBindings).filter(
      (r) => !base.includes(r)
    );
    return [...base, ...extra];
  }, [selectedProduct, editRoleBindings]);

  const simulatorRoleOptions = useMemo(() => {
    if (!simProduct) return Object.keys(ROLE_EXPECTED_CLASS);
    const domainRoles = DOMAIN_ROLES_MAP[simProduct.domainType] ?? [];
    return Array.from(
      new Set([
        ...domainRoles,
        ...Object.keys(simProduct.roleBindings),
      ])
    );
  }, [simProduct]);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Link href="/" className="hover:text-slate-900">
              App Launcher
            </Link>
            <span>/</span>
            <span className="font-medium text-slate-900">
              Product GL Studio
            </span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">
            Dynamic Product-to-GL Mapping Studio
          </h1>
          <p className="font-mono text-xs text-slate-500">
            Epoch {state.epochId} · Actor {state.actorId} · Business Date{" "}
            {state.businessDate} · Neutral Comparison{" "}
            <span
              className={
                state.allowNeutralComparisonMode
                  ? "font-semibold text-amber-700"
                  : "font-semibold text-emerald-700"
              }
            >
              {state.allowNeutralComparisonMode ? "ENABLED" : "OFF (SHARIAH LOCK)"}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => reloadStudio()}
            disabled={isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`}
            />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleSeedProducts}
            disabled={isPending}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-emerald-800 disabled:opacity-50"
          >
            <Database className="h-3.5 w-3.5" />
            Seed 8 Products ({state.products.length}/8)
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">
            Configured Products
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums">
            {state.products.length} / 8
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {state.products.filter((p) => p.status === "ACTIVE").length} active
            for posting
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">
            COA Binding Health
          </div>
          <div
            className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
              state.products.length > 0 && totalIssuesCount === 0
                ? "text-emerald-700"
                : state.products.length === 0
                  ? "text-slate-600"
                  : "text-rose-700"
            }`}
          >
            {state.products.length === 0
              ? "UNSEEDED"
              : totalIssuesCount === 0
                ? "ALL VALID"
                : `${totalIssuesCount} ISSUE(S)`}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {validProductCount} of {state.products.length} products valid
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">
            Shariah Regime Lock
          </div>
          <div
            className={`mt-1.5 font-mono text-xl font-semibold ${
              state.allowNeutralComparisonMode
                ? "text-amber-700"
                : "text-emerald-700"
            }`}
          >
            {state.allowNeutralComparisonMode ? "NEUTRAL" : "ENFORCED"}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Blocks Murabaha upfront accrual
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">
            Active COA Targets
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-slate-950 tabular-nums">
            {detailGlCount} DETAIL
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {state.glAccounts.length} total accounts in epoch
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="alert"
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
            feedback.type === "error"
              ? "border-rose-200 bg-rose-50 text-rose-900"
              : "border-emerald-200 bg-emerald-50 text-emerald-900"
          }`}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            {feedback.type === "error" ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            )}
            <div className="min-w-0 flex-1 space-y-0.5 break-words">
              {feedback.code && (
                <span className="mr-2 font-mono font-semibold break-all">
                  [{feedback.code}]
                </span>
              )}
              <span>{feedback.message}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-slate-500 hover:text-slate-800"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Tab Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="tablist"
          aria-label="Product GL Studio tabs"
          className="flex w-full flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 sm:w-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "CATALOG"}
            onClick={() => setActiveTab("CATALOG")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "CATALOG"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Product Catalog ({state.products.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "EDITOR"}
            onClick={() => {
              if (selectedProduct) loadProductIntoEditor(selectedProduct);
              setActiveTab("EDITOR");
            }}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "EDITOR"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Role-to-GL Matrix Editor
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "SIMULATOR"}
            onClick={() => setActiveTab("SIMULATOR")}
            className={`flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap sm:flex-none sm:px-3.5 ${
              activeTab === "SIMULATOR"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Live Resolution Simulator
          </button>
        </div>
      </div>

      {/* TAB 1: PRODUCT CATALOG */}
      {activeTab === "CATALOG" && (
        <div className="space-y-4">
          {state.products.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <Layers className="mx-auto h-8 w-8 text-slate-400" />
              <h2 className="mt-3 text-sm font-semibold text-slate-900">
                No Product-to-GL Mappings Seeded Yet
              </h2>
              <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
                Seed the 8 canonical Islamic banking products (Wadiah, Gold
                Custody, Procurement, Teller Ops, Murabaha, Salam, Mudharabah
                Pool, Member Shares) against the 70-account COA.
              </p>
              <button
                type="button"
                onClick={handleSeedProducts}
                disabled={isPending}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <Database className="h-3.5 w-3.5" />
                Seed 8 Canonical Products
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {state.products.map((prod) => {
                const val = state.validations[prod.productCode];
                const isValid = val?.valid ?? false;
                const payCount = Object.keys(
                  prod.paymentTypeOverrides ?? {}
                ).length;
                const chgCount = Object.keys(prod.chargeOverrides ?? {}).length;

                return (
                  <div
                    key={prod.productCode}
                    className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-slate-300"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-slate-950">
                              {prod.productCode}
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700">
                              v{prod.version}
                            </span>
                            <span
                              className={`font-mono text-[11px] font-semibold ${
                                prod.status === "ACTIVE"
                                  ? "text-emerald-700"
                                  : prod.status === "DEPRECATED"
                                    ? "text-amber-700"
                                    : "text-slate-500"
                              }`}
                            >
                              {prod.status}
                            </span>
                          </div>
                          <h3 className="mt-0.5 text-sm font-medium text-slate-800">
                            {prod.displayName}
                          </h3>
                        </div>

                        <div
                          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] font-semibold ${
                            isValid
                              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                              : "border-rose-200 bg-rose-50 text-rose-800"
                          }`}
                        >
                          {isValid ? (
                            <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                          ) : (
                            <ShieldAlert className="h-3.5 w-3.5 text-rose-600" />
                          )}
                          {isValid ? "VALID" : `${val?.issues.length ?? 1} ERR`}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 px-3 py-2.5 text-xs sm:grid-cols-3">
                        <div>
                          <div className="text-[11px] text-slate-500">
                            Domain
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] font-medium text-slate-900">
                            {prod.domainType}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500">
                            Accounting Rule
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] font-medium text-slate-900">
                            {prod.accountingRegime}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500">
                            Assets
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] font-medium text-slate-900">
                            {prod.supportedAssets.join(", ")}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-600">
                        <span>
                          Roles:{" "}
                          <strong className="text-slate-900">
                            {val?.boundRoleCount ??
                              Object.keys(prod.roleBindings).length}
                          </strong>{" "}
                          (req {val?.requiredRoleCount ?? 0})
                        </span>
                        <span>
                          Channel Overrides:{" "}
                          <strong className="text-slate-900">{payCount}</strong>
                        </span>
                        <span>
                          Charge Overrides:{" "}
                          <strong className="text-slate-900">{chgCount}</strong>
                        </span>
                      </div>

                      {!isValid && val?.issues && val.issues.length > 0 && (
                        <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800">
                          {val.issues[0].field}: {val.issues[0].message}
                        </div>
                      )}
                    </div>

                    <div className="mt-4 flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
                      <button
                        type="button"
                        onClick={() => {
                          setSimProductCode(prod.productCode);
                          const defaultRole =
                            Object.keys(prod.roleBindings)[0] ?? "FUND_SOURCE";
                          setSimRole(defaultRole);
                          setSimPaymentType("");
                          setSimChargeCode("");
                          setSimAssetCode("");
                          setSimResult(null);
                          setSimError(null);
                          setActiveTab("SIMULATOR");
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Play className="h-3 w-3" />
                        Simulate
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          loadProductIntoEditor(prod);
                          setActiveTab("EDITOR");
                        }}
                        className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                      >
                        <Sliders className="h-3 w-3" />
                        Edit Matrix
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: ROLE-TO-GL MATRIX EDITOR */}
      {activeTab === "EDITOR" && (
        <div className="space-y-5">
          {state.products.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
              Seed the 8 canonical products first to edit their role-to-GL
              matrices.
            </div>
          ) : (
            <>
              {/* Product Selector Bar */}
              <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-3">
                  <label
                    htmlFor="editor-product-select"
                    className="text-xs font-medium text-slate-600"
                  >
                    Editing Product
                  </label>
                  <select
                    id="editor-product-select"
                    value={selectedCode}
                    onChange={(e) => {
                      const found = state.products.find(
                        (p) => p.productCode === e.target.value
                      );
                      if (found) loadProductIntoEditor(found);
                    }}
                    className="w-full max-w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none sm:w-auto"
                  >
                    {state.products.map((p) => (
                      <option key={p.productCode} value={p.productCode}>
                        {p.productCode} — {p.displayName} (v{p.version})
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleLoadRevisions}
                  disabled={isPending || !selectedProduct}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <History className="h-3.5 w-3.5" />
                  Revision History
                </button>
              </div>

              {selectedProduct && (
                <form onSubmit={handleSaveMapping} className="space-y-5">
                  {/* Product Metadata & Shariah Regime Card */}
                  <div className="rounded-xl border border-slate-200 bg-white p-5">
                    <h2 className="text-sm font-semibold text-slate-950">
                      Product Configuration &amp; Accounting Regime
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Updates execute atomically through{" "}
                      <span className="font-mono">PRODUCT_MAPPING:UPSERT</span>{" "}
                      with optimistic version locking (v
                      {selectedProduct.version}) and immutable revision
                      snapshots.
                    </p>

                    <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <div className="sm:col-span-2">
                        <label
                          htmlFor="edit-display-name"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Display Name
                        </label>
                        <input
                          id="edit-display-name"
                          type="text"
                          value={editDisplayName}
                          onChange={(e) => setEditDisplayName(e.target.value)}
                          className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="edit-accounting-regime"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Accounting Rule (Regime)
                        </label>
                        <select
                          id="edit-accounting-regime"
                          value={editRegime}
                          onChange={(e) =>
                            setEditRegime(e.target.value as AccountingRegimeDto)
                          }
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                        >
                          <option value="CASH_BASED">CASH_BASED</option>
                          <option value="ACCRUAL_PERIODIC">
                            ACCRUAL_PERIODIC
                          </option>
                          <option value="ACCRUAL_UPFRONT">
                            ACCRUAL_UPFRONT
                          </option>
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="edit-lifecycle-status"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Lifecycle Status
                        </label>
                        <select
                          id="edit-lifecycle-status"
                          value={editStatus}
                          onChange={(e) =>
                            setEditStatus(
                              e.target.value as ProductLifecycleStatusDto
                            )
                          }
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                        >
                          <option value="DRAFT">DRAFT</option>
                          <option value="ACTIVE">ACTIVE</option>
                          <option value="DEPRECATED">DEPRECATED</option>
                          <option value="ARCHIVED">ARCHIVED</option>
                        </select>
                      </div>
                    </div>

                    {selectedProduct.domainType === "MURABAHA" &&
                      editRegime === "ACCRUAL_UPFRONT" &&
                      !state.allowNeutralComparisonMode && (
                        <div className="mt-3 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700" />
                          <span>
                            Shariah Guard Active: Submitting{" "}
                            <span className="font-mono font-semibold">
                              ACCRUAL_UPFRONT
                            </span>{" "}
                            on Murabaha while{" "}
                            <span className="font-mono">
                              allowNeutralComparisonMode=false
                            </span>{" "}
                            will be rejected server-side with{" "}
                            <span className="font-mono font-semibold">
                              MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN
                            </span>
                            .
                          </span>
                        </div>
                      )}

                    <div className="mt-4">
                      <label
                        htmlFor="edit-change-reason"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Change Reason (Audit Trail)
                      </label>
                      <input
                        id="edit-change-reason"
                        type="text"
                        value={editChangeReason}
                        onChange={(e) => setEditChangeReason(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Base Role-to-GL Bindings Table */}
                  <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                    <div className="border-b border-slate-200 bg-slate-50 px-5 py-3">
                      <h3 className="text-xs font-semibold text-slate-900">
                        Base Role-to-GL Bindings ({editorRolesList.length} Roles)
                      </h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-white text-[11px] font-medium text-slate-500">
                            <th className="px-5 py-2.5">Logical Role</th>
                            <th className="px-4 py-2.5">Expected Class</th>
                            <th className="px-4 py-2.5">Mapped GL Account</th>
                            <th className="px-4 py-2.5">GL Metadata</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {editorRolesList.map((roleName) => {
                            const glCode = editRoleBindings[roleName] ?? "";
                            const glInfo = glByCode.get(glCode);
                            return (
                              <tr key={roleName} className="hover:bg-slate-50/70">
                                <td className="px-5 py-2.5 font-mono font-semibold text-slate-900">
                                  {roleName}
                                </td>
                                <td className="px-4 py-2.5 font-mono text-[11px] text-slate-600">
                                  {ROLE_EXPECTED_CLASS[roleName] ?? "DETAIL"}
                                </td>
                                <td className="px-4 py-2.5">
                                  <select
                                    aria-label={`GL mapping for ${roleName}`}
                                    value={glCode}
                                    onChange={(e) =>
                                      setEditRoleBindings((prev) => ({
                                        ...prev,
                                        [roleName]: e.target.value,
                                      }))
                                    }
                                    className="w-full max-w-xs rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                                  >
                                    <option value="">— Unbound —</option>
                                    {state.glAccounts.map((g) => (
                                      <option key={g.glCode} value={g.glCode}>
                                        {g.glCode} · {g.name} [
                                        {g.usage === "HEADER"
                                          ? "HEADER"
                                          : g.classification}
                                        {g.disabled ? " · DISABLED" : ""}]
                                      </option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-4 py-2.5 font-mono text-[11px] text-slate-500">
                                  {glInfo ? (
                                    <span>
                                      {glInfo.usage} · {glInfo.normalSide} · [
                                      {glInfo.allowedAssets.join(",")}]
                                    </span>
                                  ) : (
                                    <span className="text-slate-400">
                                      Not bound
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Payment Channel & Charge Overrides */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                      <h3 className="text-xs font-semibold text-slate-900">
                        Tier 2 · Payment Channel Overrides
                      </h3>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        Overrides FUND_SOURCE / cash roles by settlement rail
                        (DEPOSIT_AUTO targets Liability 2110).
                      </p>
                      <div className="mt-3 space-y-2.5">
                        {PAYMENT_CHANNELS.map((ch) => (
                          <div
                            key={ch}
                            className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <label
                              htmlFor={`pay-override-${ch}`}
                              className="font-mono text-xs font-medium text-slate-800"
                            >
                              {ch}
                            </label>
                            <select
                              id={`pay-override-${ch}`}
                              value={editPaymentOverrides[ch] ?? ""}
                              onChange={(e) =>
                                setEditPaymentOverrides((prev) => ({
                                  ...prev,
                                  [ch]: e.target.value,
                                }))
                              }
                              className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 sm:w-64"
                            >
                              <option value="">— Use Base Role —</option>
                              {state.glAccounts.map((g) => (
                                <option key={g.glCode} value={g.glCode}>
                                  {g.glCode} · {g.name} ({g.usage})
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-white p-5">
                      <h3 className="text-xs font-semibold text-slate-900">
                        Tier 1 · Charge Overrides (Highest Precedence)
                      </h3>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        Takes top precedence over payment channels &amp; base
                        roles. TAZIR is Shariah-locked to Liability 2410/2420.
                      </p>
                      <div className="mt-3 space-y-2.5">
                        {CHARGE_CODES.map((cc) => (
                          <div
                            key={cc}
                            className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <label
                              htmlFor={`chg-override-${cc}`}
                              className="font-mono text-xs font-medium text-slate-800"
                            >
                              {cc}
                            </label>
                            <select
                              id={`chg-override-${cc}`}
                              value={editChargeOverrides[cc] ?? ""}
                              onChange={(e) =>
                                setEditChargeOverrides((prev) => ({
                                  ...prev,
                                  [cc]: e.target.value,
                                }))
                              }
                              className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 sm:w-64"
                            >
                              <option value="">— No Override —</option>
                              {state.glAccounts.map((g) => (
                                <option key={g.glCode} value={g.glCode}>
                                  {g.glCode} · {g.name} ({g.usage})
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Save Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-5 py-3.5">
                    <div className="font-mono text-xs text-slate-500">
                      Command:{" "}
                      <span className="font-semibold text-slate-900">
                        PRODUCT_MAPPING:UPSERT
                      </span>{" "}
                      · Optimistic Lock v{selectedProduct.version}
                    </div>
                    <button
                      type="submit"
                      disabled={isPending}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                    >
                      <Save className="h-3.5 w-3.5" />
                      Save Product Mapping
                    </button>
                  </div>
                </form>
              )}

              {/* Revision History Drawer */}
              {showRevisions && (
                <div className="rounded-xl border border-slate-200 bg-white p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-900">
                      Immutable Revisions — {selectedCode} ({revisions.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => setShowRevisions(false)}
                      className="text-xs text-slate-500 hover:text-slate-900"
                    >
                      Close
                    </button>
                  </div>
                  <div className="mt-3 divide-y divide-slate-100">
                    {revisions.map((rev) => (
                      <div
                        key={rev.revisionId}
                        className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                      >
                        <div>
                          <span className="font-mono font-semibold text-slate-900">
                            v{rev.version}
                          </span>{" "}
                          <span className="font-mono text-[11px] text-slate-500">
                            ({rev.snapshot.accountingRegime} ·{" "}
                            {rev.snapshot.status})
                          </span>
                          <p className="text-xs text-slate-600">
                            {rev.changeReason}
                          </p>
                        </div>
                        <div className="font-mono text-[11px] text-slate-500">
                          {rev.changedByUserId} ·{" "}
                          {rev.recordedAtUtc.slice(0, 19).replace("T", " ")}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: LIVE RESOLUTION SIMULATOR */}
      {activeTab === "SIMULATOR" && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left: Simulator Controls */}
          <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 lg:col-span-5">
            <div>
              <h2 className="text-sm font-semibold text-slate-950">
                Live Precedence Resolution Simulator
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Executes server-side{" "}
                <span className="font-mono">resolveProductGl</span> &amp;{" "}
                <span className="font-mono">resolveProductRule</span> against
                live Firestore COA state.
              </p>
            </div>

            {/* Quick Presets */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-500">
                Canonical Smoke Presets
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    runSimulation({
                      productCode: "MRB-RETAIL-01",
                      role: "CHARITY_TAZIR_POOL",
                      paymentType: "DEPOSIT_AUTO",
                      chargeCode: "TAZIR",
                      assetCode: "",
                      executionPath: "TRANSACTION",
                    })
                  }
                  disabled={isPending}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-800 hover:bg-slate-100"
                >
                  MRB + TAZIR → 2410
                </button>
                <button
                  type="button"
                  onClick={() =>
                    runSimulation({
                      productCode: "MRB-RETAIL-01",
                      role: "FUND_SOURCE",
                      paymentType: "DEPOSIT_AUTO",
                      chargeCode: "",
                      assetCode: "",
                      executionPath: "TRANSACTION",
                    })
                  }
                  disabled={isPending}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-800 hover:bg-slate-100"
                >
                  MRB + DEPOSIT_AUTO → 2110
                </button>
                <button
                  type="button"
                  onClick={() =>
                    runSimulation({
                      productCode: "PROC-STD",
                      role: "FUND_SOURCE",
                      paymentType: "WIRE",
                      chargeCode: "",
                      assetCode: "",
                      executionPath: "STANDALONE",
                    })
                  }
                  disabled={isPending}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-800 hover:bg-slate-100"
                >
                  PROC-STD + WIRE → 1140
                </button>
                <button
                  type="button"
                  onClick={() =>
                    runSimulation({
                      productCode: "GLD-CUST-01",
                      role: "VAULT_BULLION",
                      paymentType: "",
                      chargeCode: "",
                      assetCode: "GOLD_G",
                      executionPath: "STANDALONE",
                    })
                  }
                  disabled={isPending}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] text-slate-800 hover:bg-slate-100"
                >
                  GLD-CUST-01 + GOLD_G → 1110
                </button>
              </div>
            </div>

            <div className="space-y-3 pt-1">
              <div>
                <label
                  htmlFor="sim-product"
                  className="block text-xs font-medium text-slate-700"
                >
                  Product Code
                </label>
                <select
                  id="sim-product"
                  value={simProductCode}
                  onChange={(e) => {
                    const nextCode = e.target.value;
                    setSimProductCode(nextCode);
                    const found = state.products.find(
                      (p) => p.productCode === nextCode
                    );
                    if (found) {
                      const roles = Object.keys(found.roleBindings);
                      if (!roles.includes(simRole) && roles[0]) {
                        setSimRole(roles[0]);
                      }
                    }
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {state.products.map((p) => (
                    <option key={p.productCode} value={p.productCode}>
                      {p.productCode} ({p.domainType})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="sim-role"
                  className="block text-xs font-medium text-slate-700"
                >
                  Logical Role
                </label>
                <select
                  id="sim-role"
                  value={simRole}
                  onChange={(e) => setSimRole(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {simulatorRoleOptions.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="sim-payment-type"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Payment Type (Tier 2)
                  </label>
                  <select
                    id="sim-payment-type"
                    value={simPaymentType}
                    onChange={(e) =>
                      setSimPaymentType(
                        e.target.value as PaymentChannelCodeDto | ""
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                  >
                    <option value="">None</option>
                    {PAYMENT_CHANNELS.map((ch) => (
                      <option key={ch} value={ch}>
                        {ch}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="sim-charge-code"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Charge Code (Tier 1)
                  </label>
                  <select
                    id="sim-charge-code"
                    value={simChargeCode}
                    onChange={(e) =>
                      setSimChargeCode(
                        e.target.value as ChargeOverrideCodeDto | ""
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                  >
                    <option value="">None</option>
                    {CHARGE_CODES.map((cc) => (
                      <option key={cc} value={cc}>
                        {cc}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="sim-asset"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Asset Override
                  </label>
                  <select
                    id="sim-asset"
                    value={simAssetCode}
                    onChange={(e) =>
                      setSimAssetCode(e.target.value as AssetCode | "")
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                  >
                    <option value="">Product / Role Default</option>
                    <option value="USD">USD</option>
                    <option value="GOLD_G">GOLD_G</option>
                    <option value="SPEC_UNIT">SPEC_UNIT</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="sim-path"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Execution Path
                  </label>
                  <select
                    id="sim-path"
                    value={simPath}
                    onChange={(e) =>
                      setSimPath(e.target.value as "TRANSACTION" | "STANDALONE")
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                  >
                    <option value="TRANSACTION">Firestore Transaction</option>
                    <option value="STANDALONE">Standalone Read</option>
                  </select>
                </div>
              </div>

              <button
                type="button"
                onClick={() => runSimulation()}
                disabled={isPending || state.products.length === 0}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                Run Live GL Resolution
              </button>
            </div>
          </div>

          {/* Right: Resolution Trace & Output */}
          <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 lg:col-span-7">
            <h3 className="text-sm font-semibold text-slate-950">
              3-Tier Precedence Trace &amp; Resolved Target GL
            </h3>

            {/* 3-Tier Visual Hierarchy */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  {
                    tier: "CHARGE_OVERRIDE",
                    label: "Tier 1 · Charge Override",
                    desc: "TAZIR / TAWIDH / Fees",
                  },
                  {
                    tier: "PAYMENT_TYPE_OVERRIDE",
                    label: "Tier 2 · Payment Channel",
                    desc: "WIRE / DEPOSIT_AUTO / TELLER",
                  },
                  {
                    tier: "BASE_ROLE",
                    label: "Tier 3 · Base Role",
                    desc: "Default roleBindings[role]",
                  },
                ] as const
              ).map((step) => {
                const isWinner =
                  simResult?.resolved.resolutionSource === step.tier;
                return (
                  <div
                    key={step.tier}
                    className={`rounded-lg border p-3 transition-colors ${
                      isWinner
                        ? "border-emerald-300 bg-emerald-50"
                        : "border-slate-200 bg-slate-50"
                    }`}
                  >
                    <div
                      className={`font-mono text-[11px] font-semibold ${
                        isWinner ? "text-emerald-800" : "text-slate-700"
                      }`}
                    >
                      {step.label}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      {step.desc}
                    </div>
                  </div>
                );
              })}
            </div>

            {simError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-900"
              >
                <div className="font-mono font-semibold">
                  [{simError.code ?? "RESOLUTION_ERROR"}]
                </div>
                <p className="mt-1">{simError.message}</p>
              </div>
            )}

            {simResult ? (
              <div className="space-y-4 rounded-xl border border-emerald-200 bg-emerald-50/40 p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-5 w-5 text-emerald-700" />
                    <span className="font-mono text-lg font-bold text-slate-950">
                      {simResult.resolved.glCode}
                    </span>
                    <ArrowRight className="h-4 w-4 text-slate-400" />
                    <span className="text-sm font-semibold text-slate-900">
                      {simResult.resolved.glName}
                    </span>
                  </div>
                  <span className="rounded bg-emerald-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-900">
                    {simResult.resolved.resolutionSource}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-x-5 gap-y-3 border-t border-emerald-200/70 pt-3 text-xs sm:grid-cols-3">
                  <div className="min-w-0">
                    <div className="text-[11px] text-slate-500">
                      Resolved From Key
                    </div>
                    <div className="mt-0.5 break-all font-mono font-medium text-slate-900">
                      {simResult.resolved.resolvedFromKey}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">
                      Classification
                    </div>
                    <div className="mt-0.5 font-mono font-medium text-slate-900">
                      {simResult.resolved.classification} (
                      {simResult.resolved.normalBalance})
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">
                      Accounting Rule
                    </div>
                    <div className="mt-0.5 font-mono font-medium text-slate-900">
                      {simResult.accountingRegime}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">
                      Product Version
                    </div>
                    <div className="mt-0.5 font-mono font-medium text-slate-900">
                      {simResult.resolved.productCode} · v
                      {simResult.resolved.productVersion}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">
                      Execution Mode
                    </div>
                    <div className="mt-0.5 font-mono font-medium text-slate-900">
                      {simResult.executionPath}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              !simError && (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-6 py-10 text-center text-xs text-slate-500">
                  Select a preset or choose product, role, payment type, and
                  charge code, then click{" "}
                  <strong className="text-slate-700">
                    Run Live GL Resolution
                  </strong>
                  .
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
