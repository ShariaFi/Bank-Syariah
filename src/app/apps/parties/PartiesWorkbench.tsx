"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  GitBranch,
  History,
  Plus,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Truck,
  UserCheck,
  Users,
} from "lucide-react";
import { formatMinor } from "@/lib/money";
import {
  createOfficeAction,
  createPartyAction,
  createSupplierAction,
  getPartiesWorkbenchDataAction,
  getUnifiedExposureAction,
  seedDefaultOfficesAction,
  transitionPartyStatusAction,
  verifySupplierAction,
} from "./actions";

export interface OfficeDto {
  officeId: string;
  numericId: number;
  code: string;
  name: string;
  parentOfficeId: string | null;
  hierarchy: string;
  depth: number;
  openingDate: string;
  status: "ACTIVE" | "CLOSED";
  singleObligorLimitMinor: string;
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface PartyStatusAuditDto {
  fromStatus: string | null;
  toStatus: string;
  reason: string;
  changedByUserId: string;
  changedAtUtc: string;
}

export interface SupplierProfileDto {
  verificationStatus: "UNVERIFIED" | "VERIFIED" | "SUSPENDED" | "BLACKLISTED";
  tradeLicenseRef: string;
  settlementBankRef: string;
  allowedCommodityCategories: string[];
  verifiedByUserId: string | null;
  verifiedAtUtc: string | null;
  verificationNotes: string | null;
}

export interface PartyDto {
  partyId: string;
  officeId: string;
  officeHierarchy: string;
  partyType: "CUSTOMER" | "SUPPLIER" | "INVESTOR" | "STAFF";
  legalName: string;
  taxOrIdRef: string;
  solvencyStatus: "SOLVENT" | "INSOLVENT_DISTRESSED";
  kycStatus: "PENDING" | "ACTIVE" | "ON_HOLD" | "CLOSED" | "BLACKLISTED";
  singleObligorOverrideLimitMinor: string | null;
  supplierProfile: SupplierProfileDto | null;
  statusHistory: PartyStatusAuditDto[];
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface UnifiedExposureDto {
  partyId: string;
  officeScopeMode: "EXACT_OFFICE" | "OFFICE_SUBTREE" | "INSTITUTION_WIDE";
  scopeOfficeId: string | null;
  scopeHierarchy: string | null;
  murabahaPrincipalMinor: string;
  murabahaDeferredMarginMinor: string;
  tawidhReceivableMinor: string;
  salamAdvanceMinor: string;
  totalActiveExposureMinor: string;
  proposedAdditionalMinor: string;
  projectedTotalExposureMinor: string;
  effectiveLimitMinor: string;
  remainingHeadroomMinor: string;
  isLimitExceeded: boolean;
  activeMurabahaCount: number;
  activeSalamCount: number;
  activeDepositCount: number;
}

export interface PartiesWorkbenchState {
  tenantId: string;
  epochId: string;
  officeId: string;
  actorId: string;
  role: string;
  businessDate: string;
  dayStatus: string;
  offices: OfficeDto[];
  parties: PartyDto[];
}

interface PartiesWorkbenchProps {
  initialData: PartiesWorkbenchState;
  initialError: string | null;
}

type ActiveTab = "offices" | "clients" | "suppliers";

interface FeedbackBanner {
  tone: "success" | "error";
  code?: string;
  message: string;
}

function formatUsdPlain(minorStr: string): string {
  const formatted = formatMinor(BigInt(minorStr || "0"), "USD");
  // Convert "$123.45" -> "123.45 USD" and "-$123.45" -> "-123.45 USD"
  if (formatted.startsWith("-$")) {
    return `-${formatted.slice(2)} USD`;
  }
  if (formatted.startsWith("$")) {
    return `${formatted.slice(1)} USD`;
  }
  return `${formatted} USD`;
}

function kycStatusStyles(status: PartyDto["kycStatus"]): string {
  switch (status) {
    case "ACTIVE":
      return "bg-emerald-50 text-emerald-800 border-emerald-200";
    case "PENDING":
      return "bg-amber-50 text-amber-800 border-amber-200";
    case "ON_HOLD":
      return "bg-orange-50 text-orange-800 border-orange-200";
    case "CLOSED":
      return "bg-slate-100 text-slate-700 border-slate-300";
    case "BLACKLISTED":
      return "bg-rose-50 text-rose-800 border-rose-200";
  }
}

function supplierVerifStyles(
  status: SupplierProfileDto["verificationStatus"]
): string {
  switch (status) {
    case "VERIFIED":
      return "bg-emerald-50 text-emerald-800 border-emerald-200";
    case "UNVERIFIED":
      return "bg-amber-50 text-amber-800 border-amber-200";
    case "SUSPENDED":
      return "bg-orange-50 text-orange-800 border-orange-200";
    case "BLACKLISTED":
      return "bg-rose-50 text-rose-800 border-rose-200";
  }
}

export function PartiesWorkbench({
  initialData,
  initialError,
}: PartiesWorkbenchProps) {
  const [data, setData] = useState<PartiesWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<ActiveTab>("offices");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { tone: "error", message: initialError } : null
  );
  const [isPending, startTransition] = useTransition();

  // Office Creation Form
  const [officeIdInput, setOfficeIdInput] = useState("SUB-003");
  const [officeNameInput, setOfficeNameInput] = useState("West Trade Sub-Branch");
  const [officeParentInput, setOfficeParentInput] = useState<string>(
    initialData.offices[0]?.officeId ?? "HO-001"
  );
  const [officeOpeningDate, setOfficeOpeningDate] = useState(
    initialData.businessDate || "2026-01-16"
  );
  const [officeLimitUsd, setOfficeLimitUsd] = useState("100000.00");

  // Client Onboarding Form
  const [clientPartyId, setClientPartyId] = useState("CUST-001");
  const [clientOfficeId, setClientOfficeId] = useState<string>(
    initialData.offices[0]?.officeId ?? "HO-001"
  );
  const [clientType, setClientType] = useState<"CUSTOMER" | "INVESTOR" | "STAFF">(
    "CUSTOMER"
  );
  const [clientLegalName, setClientLegalName] = useState("Al-Falah Trading LLC");
  const [clientTaxId, setClientTaxId] = useState("TAX-CUST-001");
  const [clientSolvency, setClientSolvency] = useState<
    "SOLVENT" | "INSOLVENT_DISTRESSED"
  >("SOLVENT");
  const [clientOverrideLimitUsd, setClientOverrideLimitUsd] = useState("");
  const [clientActivateImmediately, setClientActivateImmediately] =
    useState(false);

  // Selected Client & KYC Lifecycle Transition
  const clients = useMemo(
    () => data.parties.filter((p) => p.partyType !== "SUPPLIER"),
    [data.parties]
  );
  const suppliers = useMemo(
    () => data.parties.filter((p) => p.partyType === "SUPPLIER"),
    [data.parties]
  );

  const [selectedClientId, setSelectedClientId] = useState<string>(
    clients[0]?.partyId ?? ""
  );
  const [transitionTargetStatus, setTransitionTargetStatus] =
    useState<PartyDto["kycStatus"]>("ACTIVE");
  const [transitionReason, setTransitionReason] = useState(
    "KYC documentation verified"
  );
  const [transitionSolvency, setTransitionSolvency] = useState<
    "SOLVENT" | "INSOLVENT_DISTRESSED"
  >("SOLVENT");
  const [transitionTransferOfficeId, setTransitionTransferOfficeId] =
    useState("");

  // Exposure Monitor State
  const [exposureScopeMode, setExposureScopeMode] = useState<
    "INSTITUTION_WIDE" | "OFFICE_SUBTREE" | "EXACT_OFFICE"
  >("INSTITUTION_WIDE");
  const [exposureScopeOfficeId, setExposureScopeOfficeId] = useState<string>(
    initialData.offices[0]?.officeId ?? "HO-001"
  );
  const [exposureProposedUsd, setExposureProposedUsd] = useState("0.00");
  const [exposureResult, setExposureResult] =
    useState<UnifiedExposureDto | null>(null);
  const [exposureLoading, setExposureLoading] = useState(false);

  // Supplier Onboarding & Verification State
  const [supPartyId, setSupPartyId] = useState("SUP-001");
  const [supOfficeId, setSupOfficeId] = useState<string>(
    initialData.offices[0]?.officeId ?? "HO-001"
  );
  const [supLegalName, setSupLegalName] = useState("Crescent Commodities Supply");
  const [supTaxId, setSupTaxId] = useState("TAX-SUP-001");
  const [supTradeLicense, setSupTradeLicense] = useState("TL-88410");
  const [supBankRef, setSupBankRef] = useState("IBAN-AE0019901");
  const [supCategories, setSupCategories] = useState("ELECTRONICS, AGRICULTURE");
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>(
    suppliers[0]?.partyId ?? ""
  );
  const [verifyNotes, setVerifyNotes] = useState(
    "Trade license and settlement IBAN verified"
  );

  const activeOffices = useMemo(
    () => data.offices.filter((o) => o.status === "ACTIVE"),
    [data.offices]
  );

  const effectiveSelectedClientId = useMemo(() => {
    if (clients.some((c) => c.partyId === selectedClientId)) {
      return selectedClientId;
    }
    return clients[0]?.partyId ?? "";
  }, [clients, selectedClientId]);

  const selectedClient = useMemo(
    () => clients.find((c) => c.partyId === effectiveSelectedClientId) ?? null,
    [clients, effectiveSelectedClientId]
  );

  const effectiveSelectedSupplierId = useMemo(() => {
    if (suppliers.some((s) => s.partyId === selectedSupplierId)) {
      return selectedSupplierId;
    }
    return suppliers[0]?.partyId ?? "";
  }, [suppliers, selectedSupplierId]);

  const selectedSupplier = useMemo(
    () =>
      suppliers.find((s) => s.partyId === effectiveSelectedSupplierId) ?? null,
    [suppliers, effectiveSelectedSupplierId]
  );

  const rootOffice = useMemo(
    () => data.offices.find((o) => o.parentOfficeId === null) ?? null,
    [data.offices]
  );

  const activeClientsCount = useMemo(
    () => clients.filter((c) => c.kycStatus === "ACTIVE").length,
    [clients]
  );

  const verifiedSuppliersCount = useMemo(
    () =>
      suppliers.filter((s) => s.supplierProfile?.verificationStatus === "VERIFIED")
        .length,
    [suppliers]
  );

  async function refreshData(selectClient?: string, selectSupplier?: string) {
    const res = await getPartiesWorkbenchDataAction();
    if (res.ok) {
      const next = res.data as unknown as PartiesWorkbenchState;
      setData(next);
      if (next.offices.length > 0) {
        const firstActiveId =
          next.offices.find((o) => o.status === "ACTIVE")?.officeId ??
          next.offices[0].officeId;
        if (!next.offices.some((o) => o.officeId === clientOfficeId)) {
          setClientOfficeId(firstActiveId);
        }
        if (!next.offices.some((o) => o.officeId === supOfficeId)) {
          setSupOfficeId(firstActiveId);
        }
        if (!next.offices.some((o) => o.officeId === officeParentInput)) {
          setOfficeParentInput(firstActiveId);
        }
        if (!next.offices.some((o) => o.officeId === exposureScopeOfficeId)) {
          setExposureScopeOfficeId(firstActiveId);
        }
      }
      if (selectClient) {
        setSelectedClientId(selectClient);
      }
      if (selectSupplier) {
        setSelectedSupplierId(selectSupplier);
      }
    } else {
      setFeedback({ tone: "error", code: res.code, message: res.message });
    }
  }

  async function loadExposure(
    partyId: string,
    mode: "INSTITUTION_WIDE" | "OFFICE_SUBTREE" | "EXACT_OFFICE",
    officeId: string,
    proposedUsd: string
  ) {
    if (!partyId) {
      setExposureResult(null);
      return;
    }
    setExposureLoading(true);
    try {
      const res = await getUnifiedExposureAction({
        partyId,
        mode,
        officeId: mode === "INSTITUTION_WIDE" ? undefined : officeId,
        proposedAdditionalUsd: proposedUsd,
      });
      if (res.ok) {
        setExposureResult(res.data as unknown as UnifiedExposureDto);
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    } finally {
      setExposureLoading(false);
    }
  }

  useEffect(() => {
    if (!effectiveSelectedClientId) {
      return;
    }
    let cancelled = false;
    void getUnifiedExposureAction({
      partyId: effectiveSelectedClientId,
      mode: exposureScopeMode,
      officeId:
        exposureScopeMode === "INSTITUTION_WIDE"
          ? undefined
          : exposureScopeOfficeId,
      proposedAdditionalUsd: "0.00",
    }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setExposureResult(res.data as unknown as UnifiedExposureDto);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [effectiveSelectedClientId, exposureScopeMode, exposureScopeOfficeId]);

  const displayedExposure =
    effectiveSelectedClientId &&
    exposureResult?.partyId === effectiveSelectedClientId
      ? exposureResult
      : null;

  function handleSeedOffices() {
    setFeedback(null);
    startTransition(async () => {
      const res = await seedDefaultOfficesAction();
      if (res.ok) {
        await refreshData();
        setFeedback({
          tone: "success",
          message: `Seeded ${res.data.seededCount} default office(s) (${res.data.existingCount} already existed). Total offices: ${res.data.totalCount}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCreateOffice(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await createOfficeAction({
        officeId: officeIdInput,
        name: officeNameInput,
        parentOfficeId: officeParentInput === "__ROOT__" ? null : officeParentInput,
        openingDate: officeOpeningDate,
        singleObligorLimitUsd: officeLimitUsd,
      });
      if (res.ok) {
        await refreshData();
        setFeedback({
          tone: "success",
          message: `Office ${res.data.office?.officeId ?? officeIdInput} created at hierarchy ${res.data.office?.hierarchy ?? ""} (cmd ${res.data.commandId}).`,
        });
        setOfficeIdInput("");
        setOfficeNameInput("");
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCreateClient(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await createPartyAction({
        partyId: clientPartyId.trim() || undefined,
        officeId: clientOfficeId,
        partyType: clientType,
        legalName: clientLegalName,
        taxOrIdRef: clientTaxId,
        solvencyStatus: clientSolvency,
        singleObligorOverrideLimitUsd: clientOverrideLimitUsd,
        activateImmediately: clientActivateImmediately,
      });
      if (res.ok) {
        const createdId = res.data.party?.partyId;
        await refreshData(createdId);
        if (createdId) {
          await loadExposure(
            createdId,
            exposureScopeMode,
            exposureScopeOfficeId,
            exposureProposedUsd
          );
        }
        setFeedback({
          tone: "success",
          message: `Client ${createdId ?? ""} onboarded with status ${res.data.party?.kycStatus ?? "PENDING"} (cmd ${res.data.commandId}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleTransitionClient(
    party: PartyDto,
    targetStatus: PartyDto["kycStatus"],
    reasonOverride?: string
  ) {
    setFeedback(null);
    const reasonText = reasonOverride ?? transitionReason;
    startTransition(async () => {
      const res = await transitionPartyStatusAction({
        partyId: party.partyId,
        targetStatus,
        reason: reasonText,
        solvencyStatus: transitionSolvency,
        transferToOfficeId: transitionTransferOfficeId || undefined,
        expectedVersion: party.version,
      });
      if (res.ok) {
        await refreshData(party.partyId);
        await loadExposure(
          party.partyId,
          exposureScopeMode,
          exposureScopeOfficeId,
          exposureProposedUsd
        );
        setFeedback({
          tone: "success",
          message: `Party ${party.partyId} transitioned ${party.kycStatus} → ${res.data.party?.kycStatus ?? targetStatus} (v${res.data.party?.version ?? party.version + 1}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCreateSupplier(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await createSupplierAction({
        partyId: supPartyId.trim() || undefined,
        officeId: supOfficeId,
        legalName: supLegalName,
        taxOrIdRef: supTaxId,
        tradeLicenseRef: supTradeLicense,
        settlementBankRef: supBankRef,
        allowedCommodityCategories: supCategories,
      });
      if (res.ok) {
        const createdId = res.data.party?.partyId;
        await refreshData(undefined, createdId);
        setFeedback({
          tone: "success",
          message: `Supplier ${createdId ?? ""} onboarded as UNVERIFIED (created by ${data.actorId}). Switch actor for 4-eyes verification.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleVerifySupplier(
    supplier: PartyDto,
    targetStatus: SupplierProfileDto["verificationStatus"]
  ) {
    setFeedback(null);
    startTransition(async () => {
      const res = await verifySupplierAction({
        partyId: supplier.partyId,
        targetVerificationStatus: targetStatus,
        verificationNotes: verifyNotes,
        requireFourEyes: true,
        expectedVersion: supplier.version,
      });
      if (res.ok) {
        await refreshData(undefined, supplier.partyId);
        setFeedback({
          tone: "success",
          message: `Supplier ${supplier.partyId} updated to ${res.data.party?.supplierProfile?.verificationStatus ?? targetStatus} (KYC: ${res.data.party?.kycStatus ?? ""}) by ${data.actorId}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22 }}
      className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-6"
    >
      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-700">
            <Building2 className="h-4 w-4" />
            <span>Master Data &amp; Obligor Risk</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            Parties, Suppliers &amp; Multi-Branch Offices
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Dot-encoded office hierarchy, client KYC state machine, 4-eyes
            supplier verification, and unified single-obligor exposure controls.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            id="btn-seed-offices"
            type="button"
            disabled={isPending}
            onClick={handleSeedOffices}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-800 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Seed HO-001 &amp; BR_02</span>
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(() => refreshData())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Active Offices</span>
            <GitBranch className="h-4 w-4 text-emerald-700" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
            {activeOffices.length}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Root: {rootOffice ? `${rootOffice.officeId} (${rootOffice.hierarchy})` : "Unseeded"}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Active Clients</span>
            <Users className="h-4 w-4 text-emerald-700" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
            {activeClientsCount}
            <span className="ml-1 text-sm font-normal text-slate-400">
              / {clients.length}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            KYC-approved obligors &amp; investors
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Verified Suppliers</span>
            <Truck className="h-4 w-4 text-emerald-700" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
            {verifiedSuppliersCount}
            <span className="ml-1 text-sm font-normal text-slate-400">
              / {suppliers.length}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Procurement-eligible (4-eyes checked)
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Head Office Limit</span>
            <Scale className="h-4 w-4 text-emerald-700" />
          </div>
          <div className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums">
            {rootOffice
              ? formatMinor(BigInt(rootOffice.singleObligorLimitMinor), "USD")
              : "$500,000.00"}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Actor: <span className="font-mono">{data.actorId}</span> ({data.role})
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="alert"
          data-testid="parties-feedback"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
            feedback.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-rose-200 bg-rose-50 text-rose-900"
          }`}
        >
          {feedback.tone === "success" ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
          )}
          <div className="min-w-0 flex-1 break-words">
            {feedback.code && (
              <span className="mr-2 font-mono text-xs font-bold uppercase">
                [{feedback.code}]
              </span>
            )}
            <span>{feedback.message}</span>
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div
        role="tablist"
        className="flex w-full flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-slate-50 p-1 sm:inline-flex sm:w-auto"
      >
        <button
          id="tab-offices"
          role="tab"
          type="button"
          aria-selected={activeTab === "offices"}
          onClick={() => setActiveTab("offices")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "offices"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Building2 className="h-3.5 w-3.5" />
          <span>Office Hierarchy ({data.offices.length})</span>
        </button>

        <button
          id="tab-clients"
          role="tab"
          type="button"
          aria-selected={activeTab === "clients"}
          onClick={() => setActiveTab("clients")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "clients"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <UserCheck className="h-3.5 w-3.5" />
          <span>Clients &amp; Exposure ({clients.length})</span>
        </button>

        <button
          id="tab-suppliers"
          role="tab"
          type="button"
          aria-selected={activeTab === "suppliers"}
          onClick={() => setActiveTab("suppliers")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "suppliers"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Truck className="h-3.5 w-3.5" />
          <span>Verified Suppliers ({suppliers.length})</span>
        </button>
      </div>

      {/* TAB 1: OFFICE HIERARCHY TREE */}
      {activeTab === "offices" && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white lg:col-span-2">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Dot-Encoded Branch Hierarchy
                </h2>
                <p className="text-xs text-slate-500">
                  Trailing-dot materialized paths guarantee exact prefix
                  isolation (e.g. .1.2. never matches .1.20.).
                </p>
              </div>
            </div>

            {data.offices.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-sm font-medium text-slate-700">
                  No offices seeded in epoch{" "}
                  <span className="font-mono">{data.epochId}</span>.
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Click &ldquo;Seed HO-001 &amp; BR_02&rdquo; above to bootstrap
                  the Head Office and East Branch hierarchy.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {data.offices.map((office) => {
                  const indentPx = Math.min(office.depth * 24, 96);
                  const descendantsCount = data.offices.filter(
                    (o) =>
                      o.officeId !== office.officeId &&
                      o.hierarchy.startsWith(office.hierarchy)
                  ).length;

                  return (
                    <div
                      key={office.officeId}
                      data-testid={`office-row-${office.officeId}`}
                      className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div
                        className="flex items-start gap-2.5"
                        style={{ paddingLeft: `${indentPx}px` }}
                      >
                        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 font-mono text-xs font-bold text-slate-700">
                          {office.numericId}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-bold text-slate-900">
                              {office.officeId}
                            </span>
                            <span className="text-sm font-medium text-slate-700">
                              {office.name}
                            </span>
                            <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-800">
                              {office.hierarchy}
                            </span>
                            {office.parentOfficeId === null && (
                              <span className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-slate-600">
                                ROOT
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                            <span>Depth {office.depth}</span>
                            <span>Opened {office.openingDate}</span>
                            {office.parentOfficeId && (
                              <span>
                                Parent:{" "}
                                <span className="font-mono">
                                  {office.parentOfficeId}
                                </span>
                              </span>
                            )}
                            <span>{descendantsCount} child branch(es)</span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-4 sm:justify-end">
                        <div className="text-right">
                          <div className="text-[11px] uppercase tracking-wide text-slate-400">
                            Obligor Cap
                          </div>
                          <div className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                            {formatUsdPlain(office.singleObligorLimitMinor)}
                          </div>
                        </div>
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${
                            office.status === "ACTIVE"
                              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                              : "border-slate-300 bg-slate-100 text-slate-600"
                          }`}
                        >
                          {office.status}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Create Office Form */}
          <form
            onSubmit={handleCreateOffice}
            className="h-fit space-y-3.5 rounded-xl border border-slate-200 bg-white p-5"
          >
            <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
              <Plus className="h-4 w-4 text-emerald-700" />
              <h2 className="text-sm font-bold text-slate-900">
                Create Branch Office
              </h2>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">
                Office Code
              </label>
              <input
                id="input-office-id"
                type="text"
                required
                value={officeIdInput}
                onChange={(e) => setOfficeIdInput(e.target.value)}
                placeholder="e.g. BR-003 or SUB_05"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">
                Branch Name
              </label>
              <input
                id="input-office-name"
                type="text"
                required
                value={officeNameInput}
                onChange={(e) => setOfficeNameInput(e.target.value)}
                placeholder="Branch display name"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">
                Parent Office
              </label>
              <select
                id="input-office-parent"
                value={officeParentInput}
                onChange={(e) => setOfficeParentInput(e.target.value)}
                className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
              >
                {activeOffices.length === 0 && (
                  <option value="__ROOT__">(Root Head Office)</option>
                )}
                {activeOffices.map((o) => (
                  <option key={o.officeId} value={o.officeId}>
                    {o.officeId} — {o.name} ({o.hierarchy})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">
                  Opening Date
                </label>
                <input
                  id="input-office-date"
                  type="date"
                  required
                  value={officeOpeningDate}
                  onChange={(e) => setOfficeOpeningDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">
                  Obligor Cap (USD)
                </label>
                <input
                  id="input-office-limit"
                  type="text"
                  required
                  value={officeLimitUsd}
                  onChange={(e) => setOfficeLimitUsd(e.target.value)}
                  placeholder="150000.00"
                  className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <button
              id="btn-create-office"
              type="submit"
              disabled={isPending}
              className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              Dispatch OFFICE:CREATE
            </button>
          </form>
        </div>
      )}

      {/* TAB 2: CLIENT KYC & UNIFIED EXPOSURE MONITOR */}
      {activeTab === "clients" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Onboard Client Form */}
            <form
              onSubmit={handleCreateClient}
              className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-emerald-700" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Onboard Client Party
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  PARTY:CREATE
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Party ID (optional)
                  </label>
                  <input
                    id="input-client-id"
                    type="text"
                    value={clientPartyId}
                    onChange={(e) => setClientPartyId(e.target.value)}
                    placeholder="CUST-001"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Owning Branch
                  </label>
                  <select
                    id="input-client-office"
                    value={clientOfficeId}
                    onChange={(e) => setClientOfficeId(e.target.value)}
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {activeOffices.map((o) => (
                      <option key={o.officeId} value={o.officeId}>
                        {o.officeId} — {o.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Legal Name
                  </label>
                  <input
                    id="input-client-name"
                    type="text"
                    required
                    value={clientLegalName}
                    onChange={(e) => setClientLegalName(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Tax / National ID
                  </label>
                  <input
                    id="input-client-tax"
                    type="text"
                    required
                    value={clientTaxId}
                    onChange={(e) => setClientTaxId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Party Type
                  </label>
                  <select
                    id="input-client-type"
                    value={clientType}
                    onChange={(e) =>
                      setClientType(
                        e.target.value as "CUSTOMER" | "INVESTOR" | "STAFF"
                      )
                    }
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    <option value="CUSTOMER">CUSTOMER</option>
                    <option value="INVESTOR">INVESTOR</option>
                    <option value="STAFF">STAFF</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Solvency
                  </label>
                  <select
                    id="input-client-solvency"
                    value={clientSolvency}
                    onChange={(e) =>
                      setClientSolvency(
                        e.target.value as "SOLVENT" | "INSOLVENT_DISTRESSED"
                      )
                    }
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    <option value="SOLVENT">SOLVENT</option>
                    <option value="INSOLVENT_DISTRESSED">
                      INSOLVENT_DISTRESSED
                    </option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Limit Override (USD)
                  </label>
                  <input
                    id="input-client-limit"
                    type="text"
                    value={clientOverrideLimitUsd}
                    onChange={(e) => setClientOverrideLimitUsd(e.target.value)}
                    placeholder="Branch default"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={clientActivateImmediately}
                  onChange={(e) => setClientActivateImmediately(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>Activate immediately (otherwise starts PENDING)</span>
              </label>

              <button
                id="btn-create-client"
                type="submit"
                disabled={isPending || activeOffices.length === 0}
                className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
              >
                Dispatch PARTY:CREATE
              </button>
            </form>

            {/* Unified Client Exposure Monitor */}
            <div
              data-testid="unified-exposure-panel"
              className="flex flex-col justify-between space-y-4 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2">
                    <Scale className="h-4 w-4 text-emerald-700" />
                    <h2 className="text-sm font-bold text-slate-900">
                      Unified Client Exposure Monitor
                    </h2>
                  </div>
                  {displayedExposure && (
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${
                        displayedExposure.isLimitExceeded
                          ? "border-rose-200 bg-rose-50 text-rose-800"
                          : "border-emerald-200 bg-emerald-50 text-emerald-800"
                      }`}
                    >
                      {displayedExposure.isLimitExceeded
                        ? "LIMIT EXCEEDED"
                        : "WITHIN LIMIT"}
                    </span>
                  )}
                </div>

                <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">
                      Client
                    </label>
                    <select
                      id="exposure-party-select"
                      value={effectiveSelectedClientId}
                      onChange={(e) => setSelectedClientId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                    >
                      {clients.length === 0 && (
                        <option value="">No clients</option>
                      )}
                      {clients.map((c) => (
                        <option key={c.partyId} value={c.partyId}>
                          {c.partyId} ({c.kycStatus})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">
                      Office Scope
                    </label>
                    <select
                      id="exposure-scope-select"
                      value={exposureScopeMode}
                      onChange={(e) =>
                        setExposureScopeMode(
                          e.target.value as
                            | "INSTITUTION_WIDE"
                            | "OFFICE_SUBTREE"
                            | "EXACT_OFFICE"
                        )
                      }
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    >
                      <option value="INSTITUTION_WIDE">INSTITUTION_WIDE</option>
                      <option value="OFFICE_SUBTREE">OFFICE_SUBTREE</option>
                      <option value="EXACT_OFFICE">EXACT_OFFICE</option>
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">
                      Proposed Add (USD)
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        id="exposure-proposed-input"
                        type="text"
                        value={exposureProposedUsd}
                        onChange={(e) => setExposureProposedUsd(e.target.value)}
                        className="w-full min-w-0 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-900"
                      />
                      <button
                        type="button"
                        disabled={!effectiveSelectedClientId || exposureLoading}
                        onClick={() =>
                          void loadExposure(
                            effectiveSelectedClientId,
                            exposureScopeMode,
                            exposureScopeOfficeId,
                            exposureProposedUsd
                          )
                        }
                        className="shrink-0 rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                      >
                        Calc
                      </button>
                    </div>
                  </div>
                </div>

                {exposureScopeMode !== "INSTITUTION_WIDE" && (
                  <div className="mt-2.5">
                    <select
                      value={exposureScopeOfficeId}
                      onChange={(e) => setExposureScopeOfficeId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                    >
                      {data.offices.map((o) => (
                        <option key={o.officeId} value={o.officeId}>
                          Scope: {o.officeId} ({o.hierarchy})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {!displayedExposure ? (
                  <div className="mt-4 rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                    {exposureLoading
                      ? "Computing exact BigInt exposure..."
                      : "Create or select a client to inspect real-time unified obligor exposure."}
                  </div>
                ) : (
                  <div className="mt-4 space-y-3">
                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                        <div className="text-[11px] text-slate-500">
                          Murabaha Principal (1210/1230)
                        </div>
                        <div
                          data-testid="exp-murabaha-principal"
                          className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums"
                        >
                          {formatUsdPlain(displayedExposure.murabahaPrincipalMinor)}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                        <div className="text-[11px] text-slate-500">
                          Deferred Margin (1215)
                        </div>
                        <div
                          data-testid="exp-murabaha-margin"
                          className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums"
                        >
                          {formatUsdPlain(
                            displayedExposure.murabahaDeferredMarginMinor
                          )}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                        <div className="text-[11px] text-slate-500">
                          Ta&apos;widh Receivable (1240)
                        </div>
                        <div
                          data-testid="exp-tawidh"
                          className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums"
                        >
                          {formatUsdPlain(displayedExposure.tawidhReceivableMinor)}
                        </div>
                      </div>
                      <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                        <div className="text-[11px] text-slate-500">
                          Salam Advance (1220)
                        </div>
                        <div
                          data-testid="exp-salam"
                          className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums"
                        >
                          {formatUsdPlain(displayedExposure.salamAdvanceMinor)}
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <div>
                          <div className="text-[11px] font-medium text-slate-600">
                            Total Active Exposure
                          </div>
                          <div
                            data-testid="exp-total-active"
                            className="font-mono text-sm font-bold text-slate-900 tabular-nums"
                          >
                            {formatUsdPlain(
                              displayedExposure.totalActiveExposureMinor
                            )}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] font-medium text-slate-600">
                            Effective Obligor Limit
                          </div>
                          <div
                            data-testid="exp-effective-limit"
                            className="font-mono text-sm font-bold text-slate-900 tabular-nums"
                          >
                            {formatUsdPlain(displayedExposure.effectiveLimitMinor)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] font-medium text-slate-600">
                            Remaining Headroom
                          </div>
                          <div
                            data-testid="exp-headroom"
                            className={`font-mono text-sm font-bold tabular-nums ${
                              displayedExposure.isLimitExceeded
                                ? "text-rose-700"
                                : "text-emerald-800"
                            }`}
                          >
                            {formatUsdPlain(
                              displayedExposure.remainingHeadroomMinor
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-3 border-t border-emerald-200/60 pt-2 font-mono text-[11px] text-slate-600">
                        <span>
                          Active Murabaha: {displayedExposure.activeMurabahaCount}
                        </span>
                        <span>
                          Active Salam: {displayedExposure.activeSalamCount}
                        </span>
                        <span>
                          Active Deposits: {displayedExposure.activeDepositCount}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Client KYC Lifecycle Controls & Directory */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Client Directory &amp; KYC State Machine
                </h2>
                <p className="text-xs text-slate-500">
                  Select a client to execute KYC transitions (PENDING → ACTIVE →
                  ON_HOLD → CLOSED / BLACKLISTED) or inspect status history.
                </p>
              </div>
            </div>

            {selectedClient && (
              <div className="border-b border-slate-200 bg-slate-50/70 px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-bold text-slate-900">
                      {selectedClient.partyId}
                    </span>
                    <span className="text-sm font-medium text-slate-700">
                      {selectedClient.legalName}
                    </span>
                    <span
                      data-testid="selected-client-kyc-status"
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${kycStatusStyles(
                        selectedClient.kycStatus
                      )}`}
                    >
                      {selectedClient.kycStatus}
                    </span>
                    <span className="font-mono text-xs text-slate-500">
                      v{selectedClient.version} · {selectedClient.officeId} (
                      {selectedClient.officeHierarchy})
                    </span>
                  </div>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-5">
                  <select
                    id="transition-target-status"
                    value={transitionTargetStatus}
                    onChange={(e) =>
                      setTransitionTargetStatus(
                        e.target.value as PartyDto["kycStatus"]
                      )
                    }
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                  >
                    <option value="ACTIVE">Target: ACTIVE</option>
                    <option value="ON_HOLD">Target: ON_HOLD</option>
                    <option value="CLOSED">Target: CLOSED</option>
                    <option value="BLACKLISTED">Target: BLACKLISTED</option>
                  </select>

                  <input
                    id="transition-reason"
                    type="text"
                    value={transitionReason}
                    onChange={(e) => setTransitionReason(e.target.value)}
                    placeholder="Audit reason (min 3 chars)"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 md:col-span-2"
                  />

                  <select
                    value={transitionTransferOfficeId}
                    onChange={(e) =>
                      setTransitionTransferOfficeId(e.target.value)
                    }
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900"
                  >
                    <option value="">Keep Branch ({selectedClient.officeId})</option>
                    {activeOffices
                      .filter((o) => o.officeId !== selectedClient.officeId)
                      .map((o) => (
                        <option key={o.officeId} value={o.officeId}>
                          Transfer → {o.officeId}
                        </option>
                      ))}
                  </select>

                  <button
                    id="btn-apply-kyc-transition"
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      handleTransitionClient(
                        selectedClient,
                        transitionTargetStatus
                      )
                    }
                    className="rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
                  >
                    Apply Transition
                  </button>
                </div>

                {/* Quick Transition Shortcuts & Solvency */}
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold text-slate-500">
                    Quick actions:
                  </span>
                  <button
                    id="btn-quick-activate"
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      handleTransitionClient(
                        selectedClient,
                        "ACTIVE",
                        "KYC approved and activated"
                      )
                    }
                    className="rounded border border-emerald-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
                  >
                    Set ACTIVE
                  </button>
                  <button
                    id="btn-quick-hold"
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      handleTransitionClient(
                        selectedClient,
                        "ON_HOLD",
                        "Compliance KYC refresh hold"
                      )
                    }
                    className="rounded border border-orange-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-orange-800 hover:bg-orange-50 disabled:opacity-50"
                  >
                    Place ON_HOLD
                  </button>
                  <button
                    id="btn-quick-close"
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      handleTransitionClient(
                        selectedClient,
                        "CLOSED",
                        "Client account closed with zero exposure"
                      )
                    }
                    className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    Close Account
                  </button>
                  <button
                    id="btn-quick-blacklist"
                    type="button"
                    disabled={isPending}
                    onClick={() =>
                      handleTransitionClient(
                        selectedClient,
                        "BLACKLISTED",
                        "Sanctions / compliance permanent block"
                      )
                    }
                    className="rounded border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-800 hover:bg-rose-50 disabled:opacity-50"
                  >
                    Blacklist (Terminal)
                  </button>
                  <div className="ml-auto flex items-center gap-1.5">
                    <span className="text-[11px] text-slate-500">Solvency:</span>
                    <select
                      value={transitionSolvency}
                      onChange={(e) =>
                        setTransitionSolvency(
                          e.target.value as "SOLVENT" | "INSOLVENT_DISTRESSED"
                        )
                      }
                      className="rounded border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-800"
                    >
                      <option value="SOLVENT">SOLVENT</option>
                      <option value="INSOLVENT_DISTRESSED">
                        INSOLVENT_DISTRESSED
                      </option>
                    </select>
                  </div>
                </div>

                {/* Status History Trail */}
                {selectedClient.statusHistory.length > 0 && (
                  <div className="mt-3 border-t border-slate-200 pt-2.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      <History className="h-3.5 w-3.5" />
                      <span>
                        Immutable Status History ({selectedClient.statusHistory.length})
                      </span>
                    </div>
                    <div className="mt-1.5 space-y-1">
                      {selectedClient.statusHistory.map((h, idx) => (
                        <div
                          key={`${h.changedAtUtc}-${idx}`}
                          className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-600"
                        >
                          <span className="font-semibold text-slate-800">
                            {h.fromStatus ?? "(NEW)"} → {h.toStatus}
                          </span>
                          <span className="font-sans text-slate-600">
                            {h.reason}
                          </span>
                          <span className="text-slate-400">
                            by {h.changedByUserId}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Party ID</th>
                    <th className="px-4 py-2.5">Legal Name</th>
                    <th className="px-4 py-2.5">Type</th>
                    <th className="px-4 py-2.5">Branch</th>
                    <th className="px-4 py-2.5">Solvency</th>
                    <th className="px-4 py-2.5">KYC Status</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {clients.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No clients onboarded yet. Use the form above to dispatch{" "}
                        <span className="font-mono">PARTY:CREATE</span>.
                      </td>
                    </tr>
                  ) : (
                    clients.map((c) => {
                      const isSelected = c.partyId === effectiveSelectedClientId;
                      return (
                        <tr
                          key={c.partyId}
                          data-testid={`client-row-${c.partyId}`}
                          className={
                            isSelected ? "bg-emerald-50/40" : "hover:bg-slate-50"
                          }
                        >
                          <td className="px-4 py-3 font-mono font-bold text-slate-900">
                            {c.partyId}
                          </td>
                          <td className="px-4 py-3 font-medium text-slate-800">
                            <div>{c.legalName}</div>
                            <div className="font-mono text-[11px] text-slate-400">
                              {c.taxOrIdRef}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono text-slate-700">
                            {c.partyType}
                          </td>
                          <td className="px-4 py-3 font-mono text-slate-700">
                            {c.officeId}{" "}
                            <span className="text-slate-400">
                              {c.officeHierarchy}
                            </span>
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-slate-700">
                            {c.solvencyStatus}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${kycStatusStyles(
                                c.kycStatus
                              )}`}
                            >
                              {c.kycStatus}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedClientId(c.partyId);
                                setTransitionSolvency(c.solvencyStatus);
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                                isSelected
                                  ? "border-emerald-700 bg-emerald-700 text-white"
                                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                              }`}
                            >
                              {isSelected ? "Selected" : "Inspect"}
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: VERIFIED SUPPLIERS */}
      {activeTab === "suppliers" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Onboard Supplier Form */}
            <form
              onSubmit={handleCreateSupplier}
              className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-emerald-700" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Onboard Commodity Supplier
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  SUPPLIER:CREATE
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Supplier ID (optional)
                  </label>
                  <input
                    id="input-supplier-id"
                    type="text"
                    value={supPartyId}
                    onChange={(e) => setSupPartyId(e.target.value)}
                    placeholder="SUP-001"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Owning Branch
                  </label>
                  <select
                    id="input-supplier-office"
                    value={supOfficeId}
                    onChange={(e) => setSupOfficeId(e.target.value)}
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {activeOffices.map((o) => (
                      <option key={o.officeId} value={o.officeId}>
                        {o.officeId} — {o.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Supplier Legal Name
                  </label>
                  <input
                    id="input-supplier-name"
                    type="text"
                    required
                    value={supLegalName}
                    onChange={(e) => setSupLegalName(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Tax / Registration Ref
                  </label>
                  <input
                    id="input-supplier-tax"
                    type="text"
                    required
                    value={supTaxId}
                    onChange={(e) => setSupTaxId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Trade License Ref
                  </label>
                  <input
                    id="input-supplier-license"
                    type="text"
                    required
                    value={supTradeLicense}
                    onChange={(e) => setSupTradeLicense(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Settlement Bank Ref / IBAN
                  </label>
                  <input
                    id="input-supplier-bank"
                    type="text"
                    required
                    value={supBankRef}
                    onChange={(e) => setSupBankRef(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">
                  Allowed Commodity Categories (comma-separated)
                </label>
                <input
                  id="input-supplier-categories"
                  type="text"
                  required
                  value={supCategories}
                  onChange={(e) => setSupCategories(e.target.value)}
                  placeholder="ELECTRONICS, AGRICULTURE, VEHICLES"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              <button
                id="btn-create-supplier"
                type="submit"
                disabled={isPending || activeOffices.length === 0}
                className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
              >
                Dispatch SUPPLIER:CREATE
              </button>
            </form>

            {/* 4-Eyes Verification Console */}
            <div className="flex flex-col justify-between space-y-4 rounded-xl border border-slate-200 bg-white p-5">
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-emerald-700" />
                    <h2 className="text-sm font-bold text-slate-900">
                      4-Eyes Supplier Verification Console
                    </h2>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">
                    SUPPLIER:VERIFY
                  </span>
                </div>

                {!selectedSupplier ? (
                  <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                    Onboard a supplier to run 4-eyes compliance verification for
                    Murabaha procurement eligibility.
                  </div>
                ) : (
                  <>
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-bold text-slate-900">
                          {selectedSupplier.partyId} — {selectedSupplier.legalName}
                        </span>
                        <span
                          data-testid="selected-supplier-verif-status"
                          className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${supplierVerifStyles(
                            selectedSupplier.supplierProfile
                              ?.verificationStatus ?? "UNVERIFIED"
                          )}`}
                        >
                          {selectedSupplier.supplierProfile
                            ?.verificationStatus ?? "UNVERIFIED"}
                        </span>
                      </div>
                      <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] text-slate-600">
                        <div>
                          Creator: <strong>{selectedSupplier.createdByUserId}</strong>
                        </div>
                        <div>
                          Active Actor: <strong>{data.actorId}</strong>
                        </div>
                        <div>
                          KYC Status: <strong>{selectedSupplier.kycStatus}</strong>
                        </div>
                        <div>
                          Verified By:{" "}
                          <strong>
                            {selectedSupplier.supplierProfile?.verifiedByUserId ??
                              "—"}
                          </strong>
                        </div>
                      </div>
                      {selectedSupplier.createdByUserId === data.actorId &&
                        selectedSupplier.supplierProfile?.verificationStatus ===
                          "UNVERIFIED" && (
                          <div className="mt-2 flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                              4-Eyes Guard Active: Current actor ({data.actorId})
                              created this supplier. Switch actor in the top bar
                              (e.g. checker_sarah) to verify, or click Verify to
                              confirm SELF_APPROVAL_FORBIDDEN enforcement.
                            </span>
                          </div>
                        )}
                    </div>

                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-slate-700">
                        Verification / Compliance Notes
                      </label>
                      <input
                        id="input-verify-notes"
                        type="text"
                        value={verifyNotes}
                        onChange={(e) => setVerifyNotes(e.target.value)}
                        placeholder="Trade license and bank settlement verification notes"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <button
                        id="btn-verify-supplier"
                        type="button"
                        disabled={isPending}
                        onClick={() =>
                          handleVerifySupplier(selectedSupplier, "VERIFIED")
                        }
                        className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
                      >
                        Verify Supplier
                      </button>
                      <button
                        id="btn-suspend-supplier"
                        type="button"
                        disabled={isPending}
                        onClick={() =>
                          handleVerifySupplier(selectedSupplier, "SUSPENDED")
                        }
                        className="rounded-lg border border-orange-300 bg-orange-50 px-3 py-2 text-xs font-semibold text-orange-900 transition hover:bg-orange-100 disabled:opacity-50"
                      >
                        Suspend
                      </button>
                      <button
                        id="btn-blacklist-supplier"
                        type="button"
                        disabled={isPending}
                        onClick={() =>
                          handleVerifySupplier(selectedSupplier, "BLACKLISTED")
                        }
                        className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-900 transition hover:bg-rose-100 disabled:opacity-50"
                      >
                        Blacklist
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Supplier Directory Table */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Registered Commodity Suppliers
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Supplier ID</th>
                    <th className="px-4 py-2.5">Legal Name &amp; License</th>
                    <th className="px-4 py-2.5">Settlement Bank</th>
                    <th className="px-4 py-2.5">Categories</th>
                    <th className="px-4 py-2.5">KYC</th>
                    <th className="px-4 py-2.5">Verification</th>
                    <th className="px-4 py-2.5 text-right">Select</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {suppliers.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No suppliers registered yet. Onboard a supplier above to
                        begin 4-eyes verification.
                      </td>
                    </tr>
                  ) : (
                    suppliers.map((s) => {
                      const isSelected =
                        s.partyId === effectiveSelectedSupplierId;
                      const verif =
                        s.supplierProfile?.verificationStatus ?? "UNVERIFIED";
                      return (
                        <tr
                          key={s.partyId}
                          data-testid={`supplier-row-${s.partyId}`}
                          className={
                            isSelected ? "bg-emerald-50/40" : "hover:bg-slate-50"
                          }
                        >
                          <td className="px-4 py-3 font-mono font-bold text-slate-900">
                            {s.partyId}
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-medium text-slate-800">
                              {s.legalName}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">
                              {s.supplierProfile?.tradeLicenseRef} · {s.officeId}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono text-slate-700">
                            {s.supplierProfile?.settlementBankRef}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-slate-600">
                            {s.supplierProfile?.allowedCommodityCategories.join(
                              ", "
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${kycStatusStyles(
                                s.kycStatus
                              )}`}
                            >
                              {s.kycStatus}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${supplierVerifStyles(
                                verif
                              )}`}
                            >
                              {verif}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedSupplierId(s.partyId)}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                                isSelected
                                  ? "border-emerald-700 bg-emerald-700 text-white"
                                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                              }`}
                            >
                              {isSelected ? "Selected" : "Manage"}
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </motion.div>
  );
}
