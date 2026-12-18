"use client";

import { useMemo, useState, useTransition } from "react";
import {
  CheckCircle2,
  PackageCheck,
  ShieldAlert,
  ShieldCheck,
  Sprout,
  Truck,
  Warehouse,
} from "lucide-react";
import { formatMinor, type AssetCode } from "@/lib/money";
import {
  executeSalamAdvanceAction,
  fulfillSalamDeliveryAction,
} from "./actions";

export interface SalamContractDto {
  contractId: string;
  contractNumber: string;
  contractType: "SALAM";
  salamRole: "BANK_AS_BUYER" | "BANK_AS_SELLER_PARALLEL";
  productCode: "SLM-AGRI-01";
  officeId: string;
  officeHierarchy: string;
  sellerPartyId: string;
  buyerPartyId: string;
  parallelSourceContractId: string | null;
  sku: string;
  itemName: string;
  commodityGradeSpec: string;
  warehouseId: string;
  assetCode: "USD";
  specAssetCode: "SPEC_UNIT";
  paymentType: "CASH" | "WIRE" | "DEPOSIT_AUTO";
  sellerDepositAccountId: string | null;
  totalAdvanceMinor: string;
  settledAdvanceMinor: string;
  refundedAdvanceMinor: string;
  outstandingAdvanceMinor: string;
  contractedQtyMinor: string;
  deliveredQtyMinor: string;
  cancelledQtyMinor: string;
  impliedUnitCostMinor: string;
  originationDate: string;
  maturityDate: string;
  originalMaturityDate: string;
  extensionCount: number;
  status: string;
  advanceJournalId: string;
  deliveryCount: number;
  lastDeliveryDate: string | null;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface SalamDeliveryDto {
  deliveryId: string;
  contractId: string;
  officeId: string;
  seqNo: number;
  deliveryMode: "PARTIAL" | "FINAL";
  businessDate: string;
  sku: string;
  itemName: string;
  warehouseId: string;
  batchId: string;
  lotId: string;
  deliveredQtyMinor: string;
  costTransferMinor: string;
  remainingQtyAfterMinor: string;
  remainingAdvanceAfterMinor: string;
  qualityInspectionRef: string;
  journalEntryId: string;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
}

export interface SalamControlBalancesDto {
  salamAdvanceGlCode: string;
  salamAdvanceMinor: string;
  salamInventoryGlCode: string;
  salamInventoryMinor: string;
  specControlGlCode: string;
  specControlMinor: string;
  specMemoGlCode: string;
  specMemoMinor: string;
  multiAssetBridgeGlCode: string;
  multiAssetBridgeUsdMinor: string;
  multiAssetBridgeSpecMinor: string;
}

export interface SalamSellerOptionDto {
  partyId: string;
  legalName: string;
  partyType: string;
}

export interface SalamDepositOptionDto {
  accountId: string;
  accountNumber: string;
  partyId: string;
  availableBalanceMinor: string;
}

interface SalamWorkbenchPanelProps {
  officeId: string;
  businessDate: string;
  defaultMaturityDate: string;
  salamContracts: SalamContractDto[];
  salamDeliveries: SalamDeliveryDto[];
  salamControlBalances: SalamControlBalancesDto;
  eligibleSellers: SalamSellerOptionDto[];
  depositAccounts: SalamDepositOptionDto[];
  onRefresh: () => Promise<void>;
  onFeedback: (fb: {
    tone: "success" | "error";
    code?: string;
    message: string;
  }) => void;
}

function fmt(minor: string | bigint | undefined | null, asset: AssetCode): string {
  const v = typeof minor === "bigint" ? minor : BigInt(minor || "0");
  return formatMinor(v, asset);
}

function parseSafeDecimalMinor(raw: string, decimals: number): bigint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const re = new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`);
  if (!re.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const factor = 10n ** BigInt(decimals);
  return BigInt(whole) * factor + BigInt(frac.padEnd(decimals, "0"));
}

function formatDecimalInput(minor: bigint, decimals: number): string {
  const factor = 10n ** BigInt(decimals);
  const whole = minor / factor;
  const frac = (minor % factor).toString(10).padStart(decimals, "0");
  return `${whole.toString(10)}.${frac}`;
}

function salamStatusBadge(status: string): string {
  switch (status) {
    case "ACTIVE":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "PARTIALLY_DELIVERED":
      return "border-amber-200 bg-amber-50 text-amber-800";
    case "FULFILLED":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "DEFAULTED":
    case "WRITTEN_OFF":
      return "border-rose-200 bg-rose-50 text-rose-800";
    default:
      return "border-slate-300 bg-slate-100 text-slate-700";
  }
}

export function SalamWorkbenchPanel({
  officeId,
  businessDate,
  defaultMaturityDate,
  salamContracts,
  salamDeliveries,
  salamControlBalances,
  eligibleSellers,
  depositAccounts,
  onRefresh,
  onFeedback,
}: SalamWorkbenchPanelProps) {
  const [isPending, startTransition] = useTransition();

  // Default to CUST-001 if present so the 3-minute smoke test works seamlessly
  const defaultSeller = useMemo(() => {
    const cust = eligibleSellers.find((p) => p.partyId === "CUST-001");
    return cust?.partyId ?? eligibleSellers[0]?.partyId ?? "";
  }, [eligibleSellers]);

  // Execute Salam Advance form state
  const [sellerPartyId, setSellerPartyId] = useState<string>(defaultSeller);
  const [paymentType, setPaymentType] = useState<
    "CASH" | "WIRE" | "DEPOSIT_AUTO"
  >("WIRE");
  const [sellerDepositAccountId, setSellerDepositAccountId] =
    useState<string>("");
  const [sku, setSku] = useState<string>("SKU-RICE-PREM");
  const [itemName, setItemName] = useState<string>("Premium White Rice (kg)");
  const [warehouseId, setWarehouseId] = useState<string>("WH-MAIN");
  const [commodityGradeSpec, setCommodityGradeSpec] = useState<string>(
    "AAOIFI Grade A Long Grain White Rice, Moisture <= 14%"
  );
  const [advanceAmountStr, setAdvanceAmountStr] = useState<string>("1000.00");
  const [contractedQtyStr, setContractedQtyStr] = useState<string>("3.000");
  const [maturityDate, setMaturityDate] = useState<string>(defaultMaturityDate);

  // Fulfill Physical Delivery form state
  const [selectedSalamId, setSelectedSalamId] = useState<string>("");
  const [deliveryQtyStr, setDeliveryQtyStr] = useState<string>("1.000");
  const [qualityInspectionRef, setQualityInspectionRef] =
    useState<string>("QC-SALAM-001");

  const effectiveSellerId =
    sellerPartyId && eligibleSellers.some((p) => p.partyId === sellerPartyId)
      ? sellerPartyId
      : defaultSeller;

  const sellerDeposits = useMemo(
    () => depositAccounts.filter((a) => a.partyId === effectiveSellerId),
    [depositAccounts, effectiveSellerId]
  );

  const effectiveDepositId =
    sellerDepositAccountId &&
    sellerDeposits.some((d) => d.accountId === sellerDepositAccountId)
      ? sellerDepositAccountId
      : (sellerDeposits[0]?.accountId ?? "");

  const effectiveSalamId = useMemo(() => {
    if (
      selectedSalamId &&
      salamContracts.some((c) => c.contractId === selectedSalamId)
    ) {
      return selectedSalamId;
    }
    const deliverable = salamContracts.find((c) =>
      ["ACTIVE", "PARTIALLY_DELIVERED", "EXTENDED"].includes(c.status)
    );
    return deliverable?.contractId ?? salamContracts[0]?.contractId ?? "";
  }, [selectedSalamId, salamContracts]);

  const selectedContract = useMemo(
    () =>
      salamContracts.find((c) => c.contractId === effectiveSalamId) ?? null,
    [salamContracts, effectiveSalamId]
  );

  // Exact BigInt live preview for Salam Advance
  const advancePreview = useMemo(() => {
    const p = parseSafeDecimalMinor(advanceAmountStr, 2);
    const q = parseSafeDecimalMinor(contractedQtyStr, 3);
    if (!p || !q || p <= 0n || q <= 0n) return null;
    const unitCostMinor = (p * 1000n) / q;
    return {
      totalAdvanceMinor: p,
      contractedQtyMinor: q,
      unitCostMinor,
    };
  }, [advanceAmountStr, contractedQtyStr]);

  // Exact BigInt live preview for Physical Delivery
  const deliveryPreview = useMemo(() => {
    if (!selectedContract) return null;
    const remainingQty =
      BigInt(selectedContract.contractedQtyMinor) -
      BigInt(selectedContract.deliveredQtyMinor) -
      BigInt(selectedContract.cancelledQtyMinor);
    const remainingAdvance =
      BigInt(selectedContract.totalAdvanceMinor) -
      BigInt(selectedContract.settledAdvanceMinor) -
      BigInt(selectedContract.refundedAdvanceMinor);
    const reqQty = parseSafeDecimalMinor(deliveryQtyStr, 3);
    if (!reqQty || reqQty <= 0n) {
      return {
        remainingQty,
        remainingAdvance,
        overDelivery: false,
        isFinal: false,
        costTransferMinor: null as bigint | null,
      };
    }
    if (reqQty > remainingQty) {
      return {
        remainingQty,
        remainingAdvance,
        overDelivery: true,
        isFinal: false,
        costTransferMinor: null as bigint | null,
      };
    }
    const isFinal = reqQty === remainingQty;
    const costTransferMinor = isFinal
      ? remainingAdvance
      : remainingQty > 0n
        ? (remainingAdvance * reqQty) / remainingQty
        : 0n;
    return {
      remainingQty,
      remainingAdvance,
      overDelivery: false,
      isFinal,
      costTransferMinor,
    };
  }, [selectedContract, deliveryQtyStr]);

  const handleExecuteAdvance = (e: React.FormEvent) => {
    e.preventDefault();
    startTransition(async () => {
      const res = await executeSalamAdvanceAction({
        sellerPartyId: effectiveSellerId,
        sku,
        itemName,
        commodityGradeSpec,
        warehouseId,
        totalAdvanceStr: advanceAmountStr,
        contractedQtyStr,
        maturityDate,
        paymentType,
        sellerDepositAccountId:
          paymentType === "DEPOSIT_AUTO" ? effectiveDepositId : undefined,
      });

      if (!res.ok) {
        onFeedback({
          tone: "error",
          code: res.code,
          message: res.message,
        });
        return;
      }

      if (res.data.status === "AWAITING_APPROVAL") {
        onFeedback({
          tone: "success",
          message: `Salam upfront advance staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId}). Switch to CHECKER and approve in Governance & COB.`,
        });
      } else {
        if (res.data.contractId) {
          setSelectedSalamId(res.data.contractId);
        }
        onFeedback({
          tone: "success",
          message: `Salam contract ${res.data.contractId} originated (JE ${res.data.journalEntryId}): ${fmt(res.data.totalAdvanceMinor, "USD")} upfront advance for ${fmt(res.data.contractedQtyMinor, "SPEC_UNIT")}.`,
        });
      }
      await onRefresh();
    });
  };

  const handleFulfillDelivery = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedContract) return;
    startTransition(async () => {
      const res = await fulfillSalamDeliveryAction({
        contractId: selectedContract.contractId,
        deliveredQtyStr: deliveryQtyStr,
        qualityInspectionRef,
      });

      if (!res.ok) {
        onFeedback({
          tone: "error",
          code: res.code,
          message: res.message,
        });
        return;
      }

      onFeedback({
        tone: "success",
        message: `Salam ${res.data.deliveryMode} delivery ${res.data.deliveryId} capitalized into Warehouse Stock ${salamControlBalances.salamInventoryGlCode || "1420"} (Lot ${res.data.lotId}, JE ${res.data.journalEntryId}): ${fmt(res.data.deliveredQtyMinor, "SPEC_UNIT")} -> ${fmt(res.data.costTransferMinor, "USD")}. Remaining obligation: ${fmt(res.data.remainingQtyAfterMinor, "SPEC_UNIT")} (${fmt(res.data.remainingAdvanceAfterMinor, "USD")}).`,
      });
      await onRefresh();
    });
  };

  const sb = salamControlBalances;
  const bridgeUsd = BigInt(sb.multiAssetBridgeUsdMinor || "0");
  const bridgeSpec = BigInt(sb.multiAssetBridgeSpecMinor || "0");
  const bridgeIsZero = bridgeUsd === 0n && bridgeSpec === 0n;

  return (
    <div className="space-y-6">
      {/* AAOIFI FAS 7 Controls Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50/70 px-4 py-3 text-xs text-teal-950">
        <div className="flex items-center gap-2">
          <Sprout className="h-4 w-4 shrink-0 text-teal-700" />
          <span className="font-semibold">
            SLM-AGRI-01 · AAOIFI FAS 7 Salam Controls Active:
          </span>
          <span className="font-mono text-[11px] text-teal-900">
            100% Upfront Capital (Ras al-Mal) · Direct{" "}
            {sb.salamInventoryGlCode || "1420"} Capitalization · Zero{" "}
            {sb.multiAssetBridgeGlCode || "1910"} Bridge Stranding
          </span>
        </div>
        <span className="rounded border border-teal-300 bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-teal-800">
          ADVANCE 4-EYES: ALWAYS REQUIRED
        </span>
      </div>

      {/* Live Salam GL Control Cards (Dynamically Resolved from SLM-AGRI-01) */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Salam Advance ({sb.salamAdvanceGlCode || "1220"})</span>
            <Sprout className="h-4 w-4 text-teal-700" />
          </div>
          <div
            data-testid="slm-gl-1220"
            className="mt-2 font-mono text-lg font-bold text-slate-900 tabular-nums"
          >
            {fmt(sb.salamAdvanceMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Outstanding USD advance
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Salam Stock ({sb.salamInventoryGlCode || "1420"})</span>
            <Warehouse className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="slm-gl-1420"
            className="mt-2 font-mono text-lg font-bold text-emerald-900 tabular-nums"
          >
            {fmt(sb.salamInventoryMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Delivered warehouse lots
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Spec Control ({sb.specControlGlCode || "1225"})</span>
            <PackageCheck className="h-4 w-4 text-teal-700" />
          </div>
          <div
            data-testid="slm-gl-1225"
            className="mt-2 font-mono text-lg font-bold text-slate-900 tabular-nums"
          >
            {fmt(sb.specControlMinor, "SPEC_UNIT")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Undelivered SPEC_UNIT
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Spec Memo ({sb.specMemoGlCode || "9210"})</span>
            <Truck className="h-4 w-4 text-teal-700" />
          </div>
          <div
            data-testid="slm-gl-9210"
            className="mt-2 font-mono text-lg font-bold text-slate-900 tabular-nums"
          >
            {fmt(sb.specMemoMinor, "SPEC_UNIT")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Off-balance contra memo
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Bridge ({sb.multiAssetBridgeGlCode || "1910"})</span>
            {bridgeIsZero ? (
              <ShieldCheck className="h-4 w-4 text-emerald-700" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-rose-600" />
            )}
          </div>
          <div
            data-testid="slm-gl-1910"
            className={`mt-2 font-mono text-lg font-bold tabular-nums ${
              bridgeIsZero ? "text-emerald-800" : "text-rose-700"
            }`}
          >
            {fmt(bridgeUsd, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            {bridgeIsZero
              ? "ZERO bridge stranding"
              : `SPEC: ${fmt(bridgeSpec, "SPEC_UNIT")}`}
          </div>
        </div>
      </div>

      {/* Two-Column Action Forms */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Form 1: Execute Salam Upfront Advance */}
        <form
          onSubmit={handleExecuteAdvance}
          className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                1. Execute Salam Upfront Advance
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                100% capital paid upfront (USD) + off-balance SPEC_UNIT delivery
                obligation.
              </p>
            </div>
            <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-800">
              4-EYES CHECKER
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="input-salam-seller"
                className="block text-xs font-semibold text-slate-700"
              >
                Seller Party (Active)
              </label>
              <select
                id="input-salam-seller"
                value={effectiveSellerId}
                onChange={(e) => setSellerPartyId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
              >
                {eligibleSellers.map((p) => (
                  <option key={p.partyId} value={p.partyId}>
                    {p.partyId} — {p.legalName} ({p.partyType})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="input-salam-payment-type"
                className="block text-xs font-semibold text-slate-700"
              >
                Funding Channel
              </label>
              <select
                id="input-salam-payment-type"
                value={paymentType}
                onChange={(e) =>
                  setPaymentType(
                    e.target.value as "CASH" | "WIRE" | "DEPOSIT_AUTO"
                  )
                }
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
              >
                <option value="WIRE">WIRE (Correspondent 1140)</option>
                <option value="CASH">CASH (Main Vault 1110)</option>
                <option value="DEPOSIT_AUTO">
                  DEPOSIT_AUTO (Seller Wadiah 2110)
                </option>
              </select>
            </div>
          </div>

          {paymentType === "DEPOSIT_AUTO" && (
            <div>
              <label
                htmlFor="input-salam-deposit-account"
                className="block text-xs font-semibold text-slate-700"
              >
                Seller USD Wadiah Account (Credited Atomically)
              </label>
              <select
                id="input-salam-deposit-account"
                value={effectiveDepositId}
                onChange={(e) => setSellerDepositAccountId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
              >
                {sellerDeposits.length === 0 ? (
                  <option value="">
                    No active USD deposit account for {effectiveSellerId}
                  </option>
                ) : (
                  sellerDeposits.map((acc) => (
                    <option key={acc.accountId} value={acc.accountId}>
                      {acc.accountNumber} ({acc.accountId}) · Bal{" "}
                      {fmt(acc.availableBalanceMinor, "USD")}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="input-salam-sku"
                className="block text-xs font-semibold text-slate-700"
              >
                Commodity SKU
              </label>
              <input
                id="input-salam-sku"
                type="text"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="input-salam-item-name"
                className="block text-xs font-semibold text-slate-700"
              >
                Commodity Name
              </label>
              <input
                id="input-salam-item-name"
                type="text"
                value={itemName}
                onChange={(e) => setItemName(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="input-salam-warehouse"
                className="block text-xs font-semibold text-slate-700"
              >
                Target Warehouse
              </label>
              <input
                id="input-salam-warehouse"
                type="text"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="input-salam-grade-spec"
              className="block text-xs font-semibold text-slate-700"
            >
              AAOIFI FAS 7 Commodity Grade Specification
            </label>
            <input
              id="input-salam-grade-spec"
              type="text"
              value={commodityGradeSpec}
              onChange={(e) => setCommodityGradeSpec(e.target.value)}
              required
              className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-900"
            />
          </div>

          <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="input-salam-advance"
                className="block text-xs font-semibold text-slate-700"
              >
                Upfront Capital P (USD)
              </label>
              <input
                id="input-salam-advance"
                type="text"
                value={advanceAmountStr}
                onChange={(e) => setAdvanceAmountStr(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="input-salam-qty"
                className="block text-xs font-semibold text-slate-700"
              >
                Contracted Qty (SPEC_UNIT)
              </label>
              <input
                id="input-salam-qty"
                type="text"
                value={contractedQtyStr}
                onChange={(e) => setContractedQtyStr(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
            <div>
              <label
                htmlFor="input-salam-maturity"
                className="block text-xs font-semibold text-slate-700"
              >
                Delivery Maturity Date
              </label>
              <input
                id="input-salam-maturity"
                type="date"
                value={maturityDate}
                onChange={(e) => setMaturityDate(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
          </div>

          {advancePreview && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-700">
              <div className="flex justify-between">
                <span>Implied Unit Cost (per 1.000 unit):</span>
                <strong className="text-slate-900">
                  {fmt(advancePreview.unitCostMinor, "USD")}
                </strong>
              </div>
              <div className="mt-1 flex justify-between">
                <span>USD Legs:</span>
                <span>
                  DR {sb.salamAdvanceGlCode || "1220"} / CR{" "}
                  {paymentType === "WIRE"
                    ? "1140"
                    : paymentType === "DEPOSIT_AUTO"
                      ? "2110"
                      : "1110"}{" "}
                  = {fmt(advancePreview.totalAdvanceMinor, "USD")}
                </span>
              </div>
              <div className="mt-1 flex justify-between">
                <span>SPEC_UNIT Legs:</span>
                <span>
                  DR {sb.specControlGlCode || "1225"} / CR{" "}
                  {sb.specMemoGlCode || "9210"} ={" "}
                  {fmt(advancePreview.contractedQtyMinor, "SPEC_UNIT")}
                </span>
              </div>
            </div>
          )}

          <button
            id="btn-salam-execute-advance"
            type="submit"
            disabled={isPending}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Sprout className="h-3.5 w-3.5" />
            <span>
              {isPending
                ? "Submitting Advance..."
                : "Dispatch SALAM_CONTRACT:EXECUTE_ADVANCE"}
            </span>
          </button>
        </form>

        {/* Form 2: Fulfill Physical Delivery into 1420 */}
        <form
          onSubmit={handleFulfillDelivery}
          className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                2. Physical Delivery Fulfillment into Warehouse Stock (1420)
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Partial or final physical receipt capitalizes directly into{" "}
                {sb.salamInventoryGlCode || "1420"} with zero rounding leak.
              </p>
            </div>
            <span className="shrink-0 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-800">
              ZERO 1910 BRIDGE
            </span>
          </div>

          <div>
            <label
              htmlFor="input-salam-delivery-contract"
              className="block text-xs font-semibold text-slate-700"
            >
              Target Salam Contract
            </label>
            <select
              id="input-salam-delivery-contract"
              value={effectiveSalamId}
              onChange={(e) => setSelectedSalamId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
            >
              {salamContracts.length === 0 ? (
                <option value="">No Salam contracts in {officeId} yet</option>
              ) : (
                salamContracts.map((c) => {
                  const remQ =
                    BigInt(c.contractedQtyMinor) -
                    BigInt(c.deliveredQtyMinor) -
                    BigInt(c.cancelledQtyMinor);
                  const remP =
                    BigInt(c.totalAdvanceMinor) -
                    BigInt(c.settledAdvanceMinor) -
                    BigInt(c.refundedAdvanceMinor);
                  return (
                    <option key={c.contractId} value={c.contractId}>
                      {c.contractId} · {c.sellerPartyId} · {c.sku} [{c.status}] ·
                      Rem {fmt(remQ, "SPEC_UNIT")} ({fmt(remP, "USD")})
                    </option>
                  );
                })
              )}
            </select>
          </div>

          {selectedContract && deliveryPreview && (
            <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11px]">
              <div>
                <span className="text-slate-500">Status: </span>
                <strong className="text-slate-900">
                  {selectedContract.status}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Warehouse: </span>
                <strong className="text-slate-900">
                  {selectedContract.warehouseId}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Remaining Qty: </span>
                <strong className="text-slate-900">
                  {fmt(deliveryPreview.remainingQty, "SPEC_UNIT")}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Remaining Advance: </span>
                <strong className="text-slate-900">
                  {fmt(deliveryPreview.remainingAdvance, "USD")}
                </strong>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="flex items-center justify-between">
                <label
                  htmlFor="input-salam-delivery-qty"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Delivered Qty (SPEC_UNIT)
                </label>
                {selectedContract &&
                  deliveryPreview &&
                  deliveryPreview.remainingQty > 0n && (
                    <button
                      type="button"
                      onClick={() =>
                        setDeliveryQtyStr(
                          formatDecimalInput(deliveryPreview.remainingQty, 3)
                        )
                      }
                      className="font-mono text-[10px] font-semibold text-teal-700 hover:underline"
                    >
                      Fill Remaining
                    </button>
                  )}
              </div>
              <input
                id="input-salam-delivery-qty"
                type="text"
                value={deliveryQtyStr}
                onChange={(e) => setDeliveryQtyStr(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>

            <div>
              <label
                htmlFor="input-salam-inspection-ref"
                className="block text-xs font-semibold text-slate-700"
              >
                Quality Inspection Ref
              </label>
              <input
                id="input-salam-inspection-ref"
                type="text"
                value={qualityInspectionRef}
                onChange={(e) => setQualityInspectionRef(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
              />
            </div>
          </div>

          {deliveryPreview && (
            <div
              className={`rounded-lg border p-3 font-mono text-[11px] ${
                deliveryPreview.remainingQty === 0n
                  ? "border-sky-200 bg-sky-50/70 text-sky-900"
                  : deliveryPreview.overDelivery
                    ? "border-rose-200 bg-rose-50 text-rose-900"
                    : "border-emerald-200 bg-emerald-50/70 text-emerald-950"
              }`}
            >
              {deliveryPreview.remainingQty === 0n && selectedContract ? (
                <div>
                  Contract {selectedContract.contractId} is{" "}
                  <strong>{selectedContract.status}</strong> — 0.000 unit
                  remaining. All physical goods have been capitalized into{" "}
                  {sb.salamInventoryGlCode || "1420"}.
                </div>
              ) : deliveryPreview.overDelivery ? (
                <div>
                  Over-delivery guard: requested quantity exceeds remaining
                  obligation ({fmt(deliveryPreview.remainingQty, "SPEC_UNIT")}).
                </div>
              ) : deliveryPreview.costTransferMinor !== null ? (
                <>
                  <div className="flex justify-between font-semibold">
                    <span>
                      Mode:{" "}
                      {deliveryPreview.isFinal
                        ? "FINAL DELIVERY (Exact Residual Absorption)"
                        : "PARTIAL DELIVERY (Pro-Rata BigInt)"}
                    </span>
                    <span>{fmt(deliveryPreview.costTransferMinor, "USD")}</span>
                  </div>
                  <div className="mt-1 text-slate-700">
                    USD: DR {sb.salamInventoryGlCode || "1420"} / CR{" "}
                    {sb.salamAdvanceGlCode || "1220"} ={" "}
                    {fmt(deliveryPreview.costTransferMinor, "USD")}
                  </div>
                  <div className="mt-0.5 text-slate-700">
                    SPEC: DR {sb.specMemoGlCode || "9210"} / CR{" "}
                    {sb.specControlGlCode || "1225"} = {deliveryQtyStr} SPEC_UNIT
                  </div>
                </>
              ) : (
                <div>Enter a positive SPEC_UNIT quantity to preview costing.</div>
              )}
            </div>
          )}

          <button
            id="btn-salam-fulfill-delivery"
            type="submit"
            disabled={
              isPending ||
              !selectedContract ||
              !deliveryPreview ||
              deliveryPreview.remainingQty <= 0n ||
              deliveryPreview.overDelivery ||
              deliveryPreview.costTransferMinor === null
            }
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>
              {isPending
                ? "Capitalizing Delivery..."
                : "Dispatch SALAM_CONTRACT:FULFILL_DELIVERY"}
            </span>
          </button>
        </form>
      </div>

      {/* Salam Contracts Register */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-100 px-5 py-3.5">
          <h3 className="text-sm font-bold text-slate-900">
            Salam Contracts Register ({salamContracts.length})
          </h3>
          <p className="text-xs text-slate-500">
            Office {officeId} · As of {businessDate} · Click a contract to select
            for delivery.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-xs">
            <thead className="bg-slate-50 font-mono text-[10px] tracking-wider text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-2.5 text-left">Contract ID</th>
                <th className="px-4 py-2.5 text-left">Seller</th>
                <th className="px-4 py-2.5 text-left">Commodity / Warehouse</th>
                <th className="px-4 py-2.5 text-right">Advance P</th>
                <th className="px-4 py-2.5 text-right">Settled / Rem USD</th>
                <th className="px-4 py-2.5 text-right">Delivered / Total Qty</th>
                <th className="px-4 py-2.5 text-left">Maturity</th>
                <th className="px-4 py-2.5 text-left">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {salamContracts.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="px-4 py-6 text-center text-xs text-slate-500"
                  >
                    No Salam contracts executed in {officeId} yet.
                  </td>
                </tr>
              ) : (
                salamContracts.map((c) => {
                  const remUsd =
                    BigInt(c.totalAdvanceMinor) -
                    BigInt(c.settledAdvanceMinor) -
                    BigInt(c.refundedAdvanceMinor);
                  const isSelected = c.contractId === effectiveSalamId;
                  return (
                    <tr
                      key={c.contractId}
                      onClick={() => setSelectedSalamId(c.contractId)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? "bg-teal-50/50" : "hover:bg-slate-50"
                      }`}
                    >
                      <td className="px-4 py-3 font-mono">
                        <div className="font-bold text-slate-900">
                          {c.contractId}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {c.paymentType} · {c.advanceJournalId}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700">
                        {c.sellerPartyId}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">
                          {c.sku} · {c.itemName}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {c.warehouseId} · {c.commodityGradeSpec}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-slate-900 tabular-nums">
                        {fmt(c.totalAdvanceMinor, "USD")}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        <div className="text-emerald-700">
                          {fmt(c.settledAdvanceMinor, "USD")}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Rem {fmt(remUsd, "USD")}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        <div className="font-semibold text-slate-900">
                          {fmt(c.deliveredQtyMinor, "SPEC_UNIT")}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          of {fmt(c.contractedQtyMinor, "SPEC_UNIT")}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700">
                        {c.maturityDate}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${salamStatusBadge(c.status)}`}
                        >
                          {c.status}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Physical Delivery Receipts Log */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-100 px-5 py-3.5">
          <h3 className="text-sm font-bold text-slate-900">
            Physical Delivery Receipts ({salamDeliveries.length})
          </h3>
          <p className="text-xs text-slate-500">
            Immutable warehouse capitalization log — every delivery creates a
            SALAM_DELIVERY lot in {sb.salamInventoryGlCode || "1420"}.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-xs">
            <thead className="bg-slate-50 font-mono text-[10px] tracking-wider text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-2.5 text-left">Delivery ID</th>
                <th className="px-4 py-2.5 text-left">Contract</th>
                <th className="px-4 py-2.5 text-left">Date</th>
                <th className="px-4 py-2.5 text-left">Mode</th>
                <th className="px-4 py-2.5 text-right">Delivered Qty</th>
                <th className="px-4 py-2.5 text-right">Capitalized (1420)</th>
                <th className="px-4 py-2.5 text-left">
                  Inventory Lot / QC Ref
                </th>
                <th className="px-4 py-2.5 text-left">Journal Entry</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {salamDeliveries.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="px-4 py-6 text-center text-xs text-slate-500"
                  >
                    No Salam physical deliveries recorded yet.
                  </td>
                </tr>
              ) : (
                salamDeliveries.map((d) => (
                  <tr key={d.deliveryId} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-mono font-bold text-slate-900">
                      {d.deliveryId}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-700">
                      {d.contractId}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-700">
                      {d.businessDate}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${
                          d.deliveryMode === "FINAL"
                            ? "border-sky-200 bg-sky-50 text-sky-800"
                            : "border-amber-200 bg-amber-50 text-amber-800"
                        }`}
                      >
                        {d.deliveryMode}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-semibold text-slate-900 tabular-nums">
                      {fmt(d.deliveredQtyMinor, "SPEC_UNIT")}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-emerald-800 tabular-nums">
                      {fmt(d.costTransferMinor, "USD")}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-700">
                      <div>{d.lotId}</div>
                      <div className="text-[10px] text-slate-500">
                        QC: {d.qualityInspectionRef}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-700">
                      {d.journalEntryId}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
