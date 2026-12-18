"use client";

import { useMemo, useState, useTransition } from "react";
import {
  AlertOctagon,
  CalendarPlus,
  Coins,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Store,
  TrendingDown,
  TrendingUp,
  Warehouse,
} from "lucide-react";
import { formatMinor, type AssetCode } from "@/lib/money";
import type { InventoryLotOptionDto } from "./ContractsWorkbench";
import type {
  SalamContractDto,
  SalamControlBalancesDto,
  SalamDepositOptionDto,
  SalamSellerOptionDto,
} from "./SalamWorkbenchPanel";
import {
  cancelSalamRefundAction,
  declareSalamDefaultAction,
  extendSalamMaturityAction,
  spotSellSalamInventoryAction,
} from "./actions";

export interface SalamLifecycleContractDto extends SalamContractDto {
  defaultMarkedDate?: string | null;
  defaultReason?: string | null;
}

export interface SalamSpotSaleDto {
  saleId: string;
  officeId: string;
  lotId: string;
  warehouseId: string;
  batchId: string;
  sku: string;
  itemName: string;
  buyerPartyId: string;
  soldQtyMinor: string;
  carryingCostMinor: string;
  saleProceedsMinor: string;
  gainOrLossMinor: string;
  outcome: "GAIN" | "BREAKEVEN" | "LOSS";
  realizedGainMinor: string;
  realizedLossMinor: string;
  fundSourceGlCode: string;
  salamInventoryGlCode: string;
  pnlGlCode: string | null;
  paymentType: "CASH" | "WIRE" | "DEPOSIT_AUTO";
  buyerDepositAccountId: string | null;
  businessDate: string;
  journalEntryId: string;
  note: string | null;
  createdByUserId: string;
  createdAtUtc: string;
}

export interface SalamPartBGlBalancesDto {
  tradingGainGlCode: string;
  tradingGainMinor: string;
  operatingLossGlCode: string;
  operatingLossMinor: string;
  correspondentBankGlCode: string;
  correspondentBankMinor: string;
  cashVaultGlCode: string;
  cashVaultMinor: string;
}

interface SalamLifecyclePanelProps {
  officeId: string;
  businessDate: string;
  salamContracts: SalamLifecycleContractDto[];
  salamSpotSales: SalamSpotSaleDto[];
  salamControlBalances: SalamControlBalancesDto;
  salamPartBBalances: SalamPartBGlBalancesDto;
  inventoryLots: InventoryLotOptionDto[];
  eligibleBuyers: SalamSellerOptionDto[];
  depositAccounts: SalamDepositOptionDto[];
  onRefresh: () => Promise<void>;
  onFeedback: (
    banner: { tone: "success" | "error"; code?: string; message: string } | null
  ) => void;
}

type PaymentOption = "CASH" | "WIRE" | "DEPOSIT_AUTO";

function fmtAsset(
  minorStr: string | bigint | null | undefined,
  asset: AssetCode
): string {
  const val =
    typeof minorStr === "bigint" ? minorStr : BigInt(minorStr || "0");
  return formatMinor(val, asset);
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

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map((n) => Number.parseInt(n, 10));
  if (!y || !m || !d) return isoDate;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function salamStatusBadge(status: string): string {
  switch (status) {
    case "ACTIVE":
      return "border-teal-200 bg-teal-50 text-teal-800";
    case "PARTIALLY_DELIVERED":
      return "border-amber-200 bg-amber-50 text-amber-800";
    case "EXTENDED":
      return "border-indigo-200 bg-indigo-50 text-indigo-800";
    case "FULFILLED":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "DEFAULTED":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "CANCELLED_REFUNDED":
      return "border-slate-300 bg-slate-100 text-slate-700";
    default:
      return "border-slate-200 bg-slate-50 text-slate-700";
  }
}

export function SalamLifecyclePanel({
  officeId,
  businessDate,
  salamContracts,
  salamSpotSales,
  salamControlBalances,
  salamPartBBalances,
  inventoryLots,
  eligibleBuyers,
  depositAccounts,
  onRefresh,
  onFeedback,
}: SalamLifecyclePanelProps) {
  const [isPending, startTransition] = useTransition();

  const salamLots = useMemo(
    () =>
      inventoryLots.filter(
        (l) => l.sourceType === "SALAM_DELIVERY" && l.status === "AVAILABLE"
      ),
    [inventoryLots]
  );

  // Spot Resale Form State
  const [selectedLotId, setSelectedLotId] = useState<string>(
    salamLots[0]?.lotId ?? ""
  );
  const [buyerPartyId, setBuyerPartyId] = useState<string>(
    eligibleBuyers.find((b) => b.partyId === "CUST-001")?.partyId ??
      eligibleBuyers[0]?.partyId ??
      "CUST-001"
  );
  const [spotPaymentType, setSpotPaymentType] = useState<PaymentOption>("CASH");
  const [spotDepositAccountId, setSpotDepositAccountId] = useState<string>(
    depositAccounts[0]?.accountId ?? ""
  );
  const [soldQtyStr, setSoldQtyStr] = useState("1.000");
  const [saleProceedsStr, setSaleProceedsStr] = useState("400.00");
  const [spotNote, setSpotNote] = useState(
    "Spot market resale of bank-owned Salam warehouse commodity"
  );

  // Lifecycle (Extend / Default / Cancel-Refund) Form State
  const defaultLifecycleContractId = useMemo(() => {
    const actionable = salamContracts.find(
      (c) =>
        c.status !== "FULFILLED" &&
        c.status !== "CANCELLED_REFUNDED" &&
        c.status !== "WRITTEN_OFF"
    );
    return actionable?.contractId ?? salamContracts[0]?.contractId ?? "";
  }, [salamContracts]);

  const [selectedContractId, setSelectedContractId] = useState<string>(
    defaultLifecycleContractId
  );
  const [newMaturityDate, setNewMaturityDate] = useState<string>("");
  const [extendReason, setExtendReason] = useState<string>(
    "Approved zero-riba harvest weather extension"
  );
  const [defaultReason, setDefaultReason] = useState<string>(
    "Seller failed to deliver contracted commodity past maturity date"
  );
  const [refundPaymentType, setRefundPaymentType] =
    useState<PaymentOption>("WIRE");
  const [refundDepositAccountId, setRefundDepositAccountId] = useState<string>(
    depositAccounts[0]?.accountId ?? ""
  );
  const [refundReason, setRefundReason] = useState<string>(
    "Mutual cancellation & exact Ras al-Mal refund after seller delivery default"
  );

  const effectiveLotId = useMemo(() => {
    if (salamLots.some((l) => l.lotId === selectedLotId)) {
      return selectedLotId;
    }
    return salamLots[0]?.lotId ?? "";
  }, [salamLots, selectedLotId]);

  const selectedLot = useMemo(
    () => salamLots.find((l) => l.lotId === effectiveLotId) ?? null,
    [salamLots, effectiveLotId]
  );

  const effectiveContractId = useMemo(() => {
    if (salamContracts.some((c) => c.contractId === selectedContractId)) {
      return selectedContractId;
    }
    return defaultLifecycleContractId;
  }, [salamContracts, selectedContractId, defaultLifecycleContractId]);

  const selectedContract = useMemo(
    () =>
      salamContracts.find((c) => c.contractId === effectiveContractId) ?? null,
    [salamContracts, effectiveContractId]
  );

  const effectiveExtendDate = useMemo(() => {
    if (newMaturityDate) return newMaturityDate;
    if (selectedContract) {
      return addDaysIso(selectedContract.maturityDate, 1);
    }
    return addDaysIso(businessDate, 7);
  }, [newMaturityDate, selectedContract, businessDate]);

  const effectiveSpotDepositId = useMemo(() => {
    const buyerOwned = depositAccounts.filter(
      (a) => a.partyId === buyerPartyId
    );
    if (buyerOwned.some((a) => a.accountId === spotDepositAccountId)) {
      return spotDepositAccountId;
    }
    return buyerOwned[0]?.accountId ?? depositAccounts[0]?.accountId ?? "";
  }, [depositAccounts, buyerPartyId, spotDepositAccountId]);

  const effectiveRefundDepositId = useMemo(() => {
    const sellerOwned = selectedContract
      ? depositAccounts.filter(
          (a) => a.partyId === selectedContract.sellerPartyId
        )
      : depositAccounts;
    if (sellerOwned.some((a) => a.accountId === refundDepositAccountId)) {
      return refundDepositAccountId;
    }
    return sellerOwned[0]?.accountId ?? depositAccounts[0]?.accountId ?? "";
  }, [depositAccounts, selectedContract, refundDepositAccountId]);

  // Live BigInt Spot Sale P&L Preview (zero float)
  const spotPreview = useMemo(() => {
    if (!selectedLot) return null;
    const qty = parseSafeDecimalMinor(soldQtyStr, 3);
    const proceeds = parseSafeDecimalMinor(saleProceedsStr, 2);
    if (qty === null || qty <= 0n || proceeds === null || proceeds <= 0n) {
      return null;
    }
    const ownedQty = BigInt(selectedLot.ownedQtyMinor);
    const reservedQty = BigInt(selectedLot.reservedQtyMinor);
    const availQty = ownedQty - reservedQty;
    const totalCost = BigInt(selectedLot.totalCostMinor);
    const exceedsAvail = qty > availQty;
    const isFinalLotUnit = !exceedsAvail && qty === ownedQty;
    const carryingCost =
      !exceedsAvail && ownedQty > 0n
        ? isFinalLotUnit
          ? totalCost
          : (totalCost * qty) / ownedQty
        : null;
    const delta = carryingCost !== null ? proceeds - carryingCost : null;
    const outcome =
      delta === null
        ? null
        : delta > 0n
          ? "GAIN"
          : delta < 0n
            ? "LOSS"
            : "BREAKEVEN";
    return {
      qty,
      proceeds,
      availQty,
      exceedsAvail,
      isFinalLotUnit,
      carryingCost,
      delta,
      outcome,
    };
  }, [selectedLot, soldQtyStr, saleProceedsStr]);

  // Live Contract Remaining Obligation Metrics
  const selectedContractMetrics = useMemo(() => {
    if (!selectedContract) return null;
    const totalAdvance = BigInt(selectedContract.totalAdvanceMinor);
    const settledAdvance = BigInt(selectedContract.settledAdvanceMinor);
    const refundedAdvance = BigInt(selectedContract.refundedAdvanceMinor);
    const contractedQty = BigInt(selectedContract.contractedQtyMinor);
    const deliveredQty = BigInt(selectedContract.deliveredQtyMinor);
    const cancelledQty = BigInt(selectedContract.cancelledQtyMinor);

    const remainingAdvance = totalAdvance - settledAdvance - refundedAdvance;
    const remainingQty = contractedQty - deliveredQty - cancelledQty;
    const isPastMaturity = businessDate > selectedContract.maturityDate;
    const isActiveLifecycle =
      selectedContract.status === "ACTIVE" ||
      selectedContract.status === "PARTIALLY_DELIVERED" ||
      selectedContract.status === "EXTENDED";
    return {
      remainingAdvance,
      remainingQty,
      isPastMaturity,
      isActiveLifecycle,
      canDefault: isActiveLifecycle && isPastMaturity && remainingQty > 0n,
      canCancelRefund:
        selectedContract.status === "DEFAULTED" &&
        remainingAdvance > 0n &&
        remainingQty > 0n,
    };
  }, [selectedContract, businessDate]);

  function handleSpotSale(e: React.FormEvent) {
    e.preventDefault();
    if (!effectiveLotId) return;
    onFeedback(null);
    startTransition(async () => {
      const res = await spotSellSalamInventoryAction({
        lotId: effectiveLotId,
        buyerPartyId,
        soldQtyStr,
        saleProceedsStr,
        paymentType: spotPaymentType,
        buyerDepositAccountId:
          spotPaymentType === "DEPOSIT_AUTO"
            ? effectiveSpotDepositId
            : undefined,
        note: spotNote,
      });
      if (res.ok) {
        await onRefresh();
        const outcomeLabel =
          res.data.outcome === "GAIN"
            ? `Trading Gain +${fmtAsset(res.data.realizedGainMinor, "USD")} (CR ${res.data.pnlGlCode || "4120"})`
            : res.data.outcome === "LOSS"
              ? `Operating Loss -${fmtAsset(res.data.realizedLossMinor, "USD")} (DR ${res.data.pnlGlCode || "5230"})`
              : `Break-Even ($0.00 P&L · Strictly ${res.data.legsCount ?? 2} GL Legs, Zero 0n Leg)`;
        onFeedback({
          tone: "success",
          message: `Salam Spot Sale ${res.data.saleId ?? ""} executed (JE ${res.data.journalEntryId ?? ""}): Sold ${fmtAsset(res.data.soldQtyMinor, "SPEC_UNIT")} unit (Cost ${fmtAsset(res.data.carryingCostMinor, "USD")}) for ${fmtAsset(res.data.saleProceedsMinor, "USD")} -> ${outcomeLabel}.`,
        });
      } else {
        onFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleExtendMaturity(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    onFeedback(null);
    startTransition(async () => {
      const res = await extendSalamMaturityAction({
        contractId: selectedContract.contractId,
        newMaturityDate: effectiveExtendDate,
        reason: extendReason,
      });
      if (res.ok) {
        await onRefresh();
        if (res.data.status === "AWAITING_APPROVAL") {
          onFeedback({
            tone: "success",
            message: `Salam Maturity Extension staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId}: ${selectedContract.contractId} -> ${effectiveExtendDate}). Approve in Governance & COB as CHECKER.`,
          });
        } else {
          onFeedback({
            tone: "success",
            message: `Salam contract ${selectedContract.contractId} maturity extended from ${res.data.previousMaturityDate ?? selectedContract.maturityDate} to ${res.data.newMaturityDate ?? effectiveExtendDate} (Extension #${res.data.extensionCount ?? 1}; Zero GL entry).`,
          });
        }
      } else {
        onFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleDeclareDefault(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    onFeedback(null);
    startTransition(async () => {
      const res = await declareSalamDefaultAction({
        contractId: selectedContract.contractId,
        reason: defaultReason,
      });
      if (res.ok) {
        await onRefresh();
        if (res.data.status === "AWAITING_APPROVAL") {
          onFeedback({
            tone: "success",
            message: `Salam Delivery Default staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId} on ${selectedContract.contractId}). Approve in Governance & COB as CHECKER.`,
          });
        } else {
          onFeedback({
            tone: "success",
            message: `Salam contract ${selectedContract.contractId} transitioned to DEFAULTED on ${res.data.defaultMarkedDate ?? businessDate} (Zero GL entry; Parallel Salam contracts unaffected).`,
          });
        }
      } else {
        onFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCancelRefund(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    onFeedback(null);
    startTransition(async () => {
      const res = await cancelSalamRefundAction({
        contractId: selectedContract.contractId,
        refundPaymentType,
        sellerDepositAccountId:
          refundPaymentType === "DEPOSIT_AUTO"
            ? effectiveRefundDepositId
            : undefined,
        reason: refundReason,
      });
      if (res.ok) {
        await onRefresh();
        if (res.data.status === "AWAITING_APPROVAL") {
          onFeedback({
            tone: "success",
            message: `Salam Cancellation & Capital Refund staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId} on ${selectedContract.contractId} via ${refundPaymentType}). Approve in Governance & COB as CHECKER.`,
          });
        } else {
          onFeedback({
            tone: "success",
            message: `Salam contract ${selectedContract.contractId} CANCELLED_REFUNDED (JE ${res.data.journalEntryId ?? ""}): Refunded exact capital ${fmtAsset(res.data.refundedAdvanceMinor, "USD")} into ${res.data.fundSourceGlCode ?? "FUND_SOURCE"} & unwound ${fmtAsset(res.data.cancelledQtyMinor, "SPEC_UNIT")} unit.`,
          });
        }
      } else {
        onFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  const scb = salamControlBalances;
  const spb = salamPartBBalances;
  const bridgeNonZero =
    BigInt(scb.multiAssetBridgeUsdMinor || "0") !== 0n ||
    BigInt(scb.multiAssetBridgeSpecMinor || "0") !== 0n;

  return (
    <div className="space-y-6">
      {/* Live Salam Part B GL KPI Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <div className="rounded-xl border border-teal-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>Salam Stock ({scb.salamInventoryGlCode || "1420"})</span>
            <Warehouse className="h-3.5 w-3.5 text-teal-700" />
          </div>
          <div
            data-testid="slm-b-gl-1420"
            className="mt-1.5 font-mono text-lg font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(scb.salamInventoryMinor, "USD")}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            {salamLots.length} available SALAM lot(s)
          </div>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>Trading Gain ({spb.tradingGainGlCode || "4120"})</span>
            <TrendingUp className="h-3.5 w-3.5 text-emerald-700" />
          </div>
          <div
            data-testid="slm-b-gl-4120"
            className="mt-1.5 font-mono text-lg font-bold text-emerald-800 tabular-nums"
          >
            {fmtAsset(spb.tradingGainMinor, "USD")}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Realized R &gt; c gain
          </div>
        </div>

        <div className="rounded-xl border border-rose-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>Operating Loss ({spb.operatingLossGlCode || "5230"})</span>
            <TrendingDown className="h-3.5 w-3.5 text-rose-700" />
          </div>
          <div
            data-testid="slm-b-gl-5230"
            className="mt-1.5 font-mono text-lg font-bold text-rose-800 tabular-nums"
          >
            {fmtAsset(spb.operatingLossMinor, "USD")}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Realized R &lt; c loss
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>Salam Advance ({scb.salamAdvanceGlCode || "1220"})</span>
            <Coins className="h-3.5 w-3.5 text-slate-700" />
          </div>
          <div
            data-testid="slm-b-gl-1220"
            className="mt-1.5 font-mono text-lg font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(scb.salamAdvanceMinor, "USD")}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Active Ras al-Mal
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>
              SPEC ({scb.specControlGlCode || "1225"} /{" "}
              {scb.specMemoGlCode || "9210"})
            </span>
            <ShieldCheck className="h-3.5 w-3.5 text-teal-700" />
          </div>
          <div className="mt-1.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
            <span data-testid="slm-b-gl-1225">
              {fmtAsset(scb.specControlMinor, "SPEC_UNIT")}
            </span>{" "}
            /{" "}
            <span data-testid="slm-b-gl-9210">
              {fmtAsset(scb.specMemoMinor, "SPEC_UNIT")}
            </span>
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Off-balance SPEC_UNIT
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>
              Bank ({spb.correspondentBankGlCode || "1140"}) · Bridge (
              {scb.multiAssetBridgeGlCode || "1910"})
            </span>
            <ShieldAlert
              className={`h-3.5 w-3.5 ${bridgeNonZero ? "text-rose-600" : "text-emerald-700"}`}
            />
          </div>
          <div
            data-testid="slm-b-gl-1140"
            className="mt-1.5 font-mono text-base font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(spb.correspondentBankMinor, "USD")}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Bridge:{" "}
            <strong
              data-testid="slm-b-gl-1910"
              className={bridgeNonZero ? "text-rose-700" : "text-emerald-700"}
            >
              {fmtAsset(scb.multiAssetBridgeUsdMinor, "USD")}
            </strong>
          </div>
        </div>
      </div>

      {/* Main 2-Column Action Area */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* LEFT: Spot Resale of Salam Warehouse Stock (1420) */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-6">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div>
              <div className="flex items-center gap-2">
                <Store className="h-4 w-4 text-teal-700" />
                <h2 className="text-sm font-bold text-slate-900">
                  Spot Resale of Salam Warehouse Stock
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-slate-500">
                Consumes SALAM_DELIVERY lots ({scb.salamInventoryGlCode || "1420"})
                with 3-branch P&amp;L and zero 0n journal legs
              </p>
            </div>
            <span className="rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-800">
              IMMEDIATE
            </span>
          </div>

          <form onSubmit={handleSpotSale} className="mt-4 space-y-3.5">
            <div>
              <label
                htmlFor="input-salam-spot-lot"
                className="block text-xs font-semibold text-slate-700"
              >
                Available Salam Inventory Lot (SALAM_DELIVERY Only)
              </label>
              {salamLots.length > 0 ? (
                <select
                  id="input-salam-spot-lot"
                  value={effectiveLotId}
                  onChange={(e) => setSelectedLotId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {salamLots.map((lot) => (
                    <option key={lot.lotId} value={lot.lotId}>
                      {lot.batchId} · {lot.sku} ({fmtAsset(lot.ownedQtyMinor, "SPEC_UNIT")} · Cost {fmtAsset(lot.totalCostMinor, "USD")})
                    </option>
                  ))}
                </select>
              ) : (
                <div className="mt-1 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-2.5 text-xs text-slate-500">
                  No available SALAM_DELIVERY lots in {officeId}. Record a
                  physical delivery on the Salam Advance &amp; Delivery tab first.
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="input-salam-spot-buyer"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Spot Market Buyer
                </label>
                <select
                  id="input-salam-spot-buyer"
                  value={buyerPartyId}
                  onChange={(e) => setBuyerPartyId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {eligibleBuyers.map((b) => (
                    <option key={b.partyId} value={b.partyId}>
                      {b.partyId} — {b.legalName} ({b.partyType})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="input-salam-spot-payment"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Settlement Channel
                </label>
                <select
                  id="input-salam-spot-payment"
                  value={spotPaymentType}
                  onChange={(e) =>
                    setSpotPaymentType(e.target.value as PaymentOption)
                  }
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  <option value="CASH">CASH (Vault 1110)</option>
                  <option value="WIRE">WIRE (Correspondent Bank 1140)</option>
                  <option value="DEPOSIT_AUTO">
                    DEPOSIT_AUTO (Debit Buyer 2110)
                  </option>
                </select>
              </div>
            </div>

            {spotPaymentType === "DEPOSIT_AUTO" && (
              <div>
                <label
                  htmlFor="input-salam-spot-deposit-account"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Buyer USD Deposit Account (Atomic Sub-Ledger Debit)
                </label>
                <select
                  id="input-salam-spot-deposit-account"
                  value={effectiveSpotDepositId}
                  onChange={(e) => setSpotDepositAccountId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {depositAccounts.map((acc) => (
                    <option key={acc.accountId} value={acc.accountId}>
                      {acc.accountNumber} ({acc.partyId}) · Avail{" "}
                      {fmtAsset(acc.availableBalanceMinor, "USD")}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="input-salam-spot-qty"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Quantity Sold (SPEC_UNIT, scale 3)
                </label>
                <input
                  id="input-salam-spot-qty"
                  type="text"
                  value={soldQtyStr}
                  onChange={(e) => setSoldQtyStr(e.target.value)}
                  placeholder="1.000"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                />
              </div>

              <div>
                <label
                  htmlFor="input-salam-spot-proceeds"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Spot Sale Proceeds R (USD)
                </label>
                <input
                  id="input-salam-spot-proceeds"
                  type="text"
                  value={saleProceedsStr}
                  onChange={(e) => setSaleProceedsStr(e.target.value)}
                  placeholder="400.00"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="input-salam-spot-note"
                className="block text-xs font-semibold text-slate-700"
              >
                Resale Note / Deal Ticket
              </label>
              <input
                id="input-salam-spot-note"
                type="text"
                value={spotNote}
                onChange={(e) => setSpotNote(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
              />
            </div>

            {/* Live BigInt P&L Preview */}
            {spotPreview && (
              <div
                data-testid="salam-spot-preview"
                className="rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-600">
                    Carrying Cost c:{" "}
                    <strong className="text-slate-900">
                      {spotPreview.carryingCost !== null
                        ? fmtAsset(spotPreview.carryingCost, "USD")
                        : "Exceeds Available"}
                    </strong>
                    {spotPreview.isFinalLotUnit && (
                      <span className="ml-1.5 rounded bg-teal-100 px-1.5 py-0.5 text-[10px] font-bold text-teal-800">
                        FINAL-UNIT EXACT ABSORPTION
                      </span>
                    )}
                  </span>
                  <span className="text-slate-600">
                    Proceeds R:{" "}
                    <strong className="text-slate-900">
                      {fmtAsset(spotPreview.proceeds, "USD")}
                    </strong>
                  </span>
                </div>

                {spotPreview.outcome && spotPreview.delta !== null && (
                  <div className="mt-2 border-t border-slate-200 pt-2">
                    {spotPreview.outcome === "GAIN" && (
                      <span className="font-bold text-emerald-700">
                        GAIN: +{fmtAsset(spotPreview.delta, "USD")} -&gt; CR{" "}
                        {spb.tradingGainGlCode || "4120"} (3 GL legs)
                      </span>
                    )}
                    {spotPreview.outcome === "BREAKEVEN" && (
                      <span className="font-bold text-sky-700">
                        BREAK-EVEN: $0.00 P&amp;L -&gt; Strictly 2 GL legs (Zero
                        0n leg)
                      </span>
                    )}
                    {spotPreview.outcome === "LOSS" && (
                      <span className="font-bold text-rose-700">
                        LOSS: -{fmtAsset(-spotPreview.delta, "USD")} -&gt; DR{" "}
                        {spb.operatingLossGlCode || "5230"} (3 GL legs)
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              id="btn-salam-spot-sale"
              type="submit"
              disabled={isPending || !effectiveLotId}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-teal-800 px-4 py-2.5 text-xs font-semibold text-white hover:bg-teal-900 disabled:opacity-50"
            >
              <Store className="h-4 w-4" />
              <span>
                {isPending
                  ? "Posting Spot Resale..."
                  : "Execute SALAM_INVENTORY:SPOT_SALE"}
              </span>
            </button>
          </form>
        </div>

        {/* RIGHT: Maturity Extension, Delivery Default & Cancellation Refund */}
        <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-6">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Maturity Extension, Delivery Default &amp; Cancellation Refund
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                AAOIFI FAS 7 Zero-Riba extensions, maturity-gated default, and
                exact Ras al-Mal refund
              </p>
            </div>
            <span className="rounded border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-800">
              4-EYES CHECKER
            </span>
          </div>

          {/* Shared Contract Selector */}
          <div>
            <label
              htmlFor="input-salam-lifecycle-contract"
              className="block text-xs font-semibold text-slate-700"
            >
              Target Salam Contract
            </label>
            {salamContracts.length > 0 ? (
              <select
                id="input-salam-lifecycle-contract"
                value={effectiveContractId}
                onChange={(e) => {
                  setSelectedContractId(e.target.value);
                  setNewMaturityDate("");
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
              >
                {salamContracts.map((c) => {
                  const remQty =
                    BigInt(c.contractedQtyMinor) -
                    BigInt(c.deliveredQtyMinor) -
                    BigInt(c.cancelledQtyMinor);
                  const remAdv =
                    BigInt(c.totalAdvanceMinor) -
                    BigInt(c.settledAdvanceMinor) -
                    BigInt(c.refundedAdvanceMinor);
                  return (
                    <option key={c.contractId} value={c.contractId}>
                      {c.contractId} · {c.status} · Mat {c.maturityDate} · Rem{" "}
                      {fmtAsset(remQty, "SPEC_UNIT")} unit /{" "}
                      {fmtAsset(remAdv, "USD")}
                    </option>
                  );
                })}
              </select>
            ) : (
              <div className="mt-1 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-500">
                No Salam contracts in {officeId}.
              </div>
            )}
          </div>

          {selectedContract && selectedContractMetrics && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${salamStatusBadge(selectedContract.status)}`}
                >
                  {selectedContract.status}
                </span>
                <span>
                  Mat: <strong>{selectedContract.maturityDate}</strong> (Ext #
                  {selectedContract.extensionCount})
                </span>
                <span>
                  Rem:{" "}
                  <strong>
                    {fmtAsset(
                      selectedContractMetrics.remainingQty,
                      "SPEC_UNIT"
                    )}{" "}
                    unit /{" "}
                    {fmtAsset(selectedContractMetrics.remainingAdvance, "USD")}
                  </strong>
                </span>
              </div>
              <span
                className={`font-bold ${selectedContractMetrics.isPastMaturity ? "text-rose-700" : "text-slate-500"}`}
              >
                {selectedContractMetrics.isPastMaturity
                  ? `PAST MATURITY (${businessDate} > ${selectedContract.maturityDate})`
                  : `NOT MATURED (${businessDate} <= ${selectedContract.maturityDate})`}
              </span>
            </div>
          )}

          {/* Sub-Card 1: Extend Maturity */}
          <form
            onSubmit={handleExtendMaturity}
            className="space-y-2.5 rounded-lg border border-slate-200 p-3.5"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <CalendarPlus className="h-3.5 w-3.5 text-indigo-700" />
                <span>1. Extend Delivery Maturity (Zero Fee / Zero GL)</span>
              </div>
              <span className="font-mono text-[10px] text-slate-400">
                EXTEND_MATURITY
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                id="input-salam-extend-date"
                type="date"
                value={effectiveExtendDate}
                onChange={(e) => setNewMaturityDate(e.target.value)}
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-900"
              />
              <input
                id="input-salam-extend-reason"
                type="text"
                value={extendReason}
                onChange={(e) => setExtendReason(e.target.value)}
                placeholder="Extension justification"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
              />
            </div>
            <button
              id="btn-salam-extend-maturity"
              type="submit"
              disabled={isPending || !selectedContract}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-700 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-800 disabled:opacity-50"
            >
              <CalendarPlus className="h-3.5 w-3.5" />
              <span>Dispatch SALAM_CONTRACT:EXTEND_MATURITY</span>
            </button>
          </form>

          {/* Sub-Card 2: Declare Delivery Default */}
          <form
            onSubmit={handleDeclareDefault}
            className="space-y-2.5 rounded-lg border border-slate-200 p-3.5"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <AlertOctagon className="h-3.5 w-3.5 text-rose-700" />
                <span>2. Declare Delivery Default (Past Maturity Gate)</span>
              </div>
              <span className="font-mono text-[10px] text-slate-400">
                DECLARE_DEFAULT
              </span>
            </div>
            <input
              id="input-salam-default-reason"
              type="text"
              value={defaultReason}
              onChange={(e) => setDefaultReason(e.target.value)}
              placeholder="Default reason"
              className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
            />
            <button
              id="btn-salam-declare-default"
              type="submit"
              disabled={isPending || !selectedContract}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-rose-700 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              <span>Dispatch SALAM_CONTRACT:DECLARE_DEFAULT</span>
            </button>
          </form>

          {/* Sub-Card 3: Cancel & Refund Capital */}
          <form
            onSubmit={handleCancelRefund}
            className="space-y-2.5 rounded-lg border border-slate-200 p-3.5"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <RotateCcw className="h-3.5 w-3.5 text-slate-800" />
                <span>3. Cancel &amp; Refund Exact Remaining Capital</span>
              </div>
              <span className="font-mono text-[10px] text-slate-400">
                CANCEL_REFUND
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                id="input-salam-refund-payment"
                value={refundPaymentType}
                onChange={(e) =>
                  setRefundPaymentType(e.target.value as PaymentOption)
                }
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
              >
                <option value="WIRE">WIRE (Correspondent Bank 1140)</option>
                <option value="CASH">CASH (Vault 1110)</option>
                <option value="DEPOSIT_AUTO">
                  DEPOSIT_AUTO (Debit Seller 2110)
                </option>
              </select>
              <input
                id="input-salam-refund-reason"
                type="text"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="Cancellation refund reason"
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
              />
            </div>

            {refundPaymentType === "DEPOSIT_AUTO" && (
              <select
                id="input-salam-refund-deposit-account"
                value={effectiveRefundDepositId}
                onChange={(e) => setRefundDepositAccountId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
              >
                {depositAccounts.map((acc) => (
                  <option key={acc.accountId} value={acc.accountId}>
                    {acc.accountNumber} ({acc.partyId}) · Avail{" "}
                    {fmtAsset(acc.availableBalanceMinor, "USD")}
                  </option>
                ))}
              </select>
            )}

            <button
              id="btn-salam-cancel-refund"
              type="submit"
              disabled={isPending || !selectedContract}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Dispatch SALAM_CONTRACT:CANCEL_REFUND</span>
            </button>
          </form>
        </div>
      </div>

      {/* Salam Spot Sales Ledger Table */}
      <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Salam Spot Resale Ledger ({salamSpotSales.length})
            </h3>
            <p className="text-xs text-slate-500">
              Immutable spot resales of bank-owned Salam warehouse stock with
              exact BigInt P&amp;L recognition
            </p>
          </div>
          <span className="font-mono text-[11px] text-slate-500">
            Office: {officeId}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600 uppercase">
              <tr>
                <th className="px-4 py-2.5">Sale ID</th>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">SKU / Batch</th>
                <th className="px-4 py-2.5">Buyer</th>
                <th className="px-4 py-2.5 text-right">Qty</th>
                <th className="px-4 py-2.5 text-right">Cost Basis</th>
                <th className="px-4 py-2.5 text-right">Proceeds</th>
                <th className="px-4 py-2.5 text-right">P&amp;L Outcome</th>
                <th className="px-4 py-2.5">Journal</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono">
              {salamSpotSales.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="px-4 py-6 text-center font-sans text-xs text-slate-500"
                  >
                    No Salam spot resales recorded in {officeId} yet.
                  </td>
                </tr>
              ) : (
                salamSpotSales.map((s) => (
                  <tr key={s.saleId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 font-semibold text-slate-900">
                      {s.saleId}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {s.businessDate}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-semibold text-slate-900">
                        {s.sku}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {s.batchId || s.lotId}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-slate-700">
                      {s.buyerPartyId} · {s.paymentType}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-900">
                      {fmtAsset(s.soldQtyMinor, "SPEC_UNIT")}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">
                      {fmtAsset(s.carryingCostMinor, "USD")}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-900">
                      {fmtAsset(s.saleProceedsMinor, "USD")}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      {s.outcome === "GAIN" && (
                        <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-bold text-emerald-800">
                          +{fmtAsset(s.realizedGainMinor, "USD")} (
                          {s.pnlGlCode || "4120"})
                        </span>
                      )}
                      {s.outcome === "BREAKEVEN" && (
                        <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] font-bold text-sky-800">
                          $0.00 (2 LEGS)
                        </span>
                      )}
                      {s.outcome === "LOSS" && (
                        <span className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] font-bold text-rose-800">
                          -{fmtAsset(s.realizedLossMinor, "USD")} (
                          {s.pnlGlCode || "5230"})
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-[11px] text-slate-500">
                      {s.journalEntryId}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Salam Contracts Lifecycle Table */}
      <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Salam Lifecycle &amp; Default Monitor ({salamContracts.length})
            </h3>
            <p className="text-xs text-slate-500">
              Parallel Salam contracts remain strictly decoupled from original
              Salam seller defaults under AAOIFI FAS 7
            </p>
          </div>
          <span className="font-mono text-[11px] text-slate-500">
            Biz Date: {businessDate}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600 uppercase">
              <tr>
                <th className="px-4 py-2.5">Contract</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5">Maturity / Ext</th>
                <th className="px-4 py-2.5 text-right">Rem Qty</th>
                <th className="px-4 py-2.5 text-right">Rem Advance</th>
                <th className="px-4 py-2.5 text-right">Refunded</th>
                <th className="px-4 py-2.5">Default / Note</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono">
              {salamContracts.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-6 text-center font-sans text-xs text-slate-500"
                  >
                    No Salam contracts found in {officeId}.
                  </td>
                </tr>
              ) : (
                salamContracts.map((c) => {
                  const remQty =
                    BigInt(c.contractedQtyMinor) -
                    BigInt(c.deliveredQtyMinor) -
                    BigInt(c.cancelledQtyMinor);
                  const remAdv =
                    BigInt(c.totalAdvanceMinor) -
                    BigInt(c.settledAdvanceMinor) -
                    BigInt(c.refundedAdvanceMinor);
                  return (
                    <tr key={c.contractId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5">
                        <div className="font-semibold text-slate-900">
                          {c.contractId}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {c.sku} · {c.salamRole}
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${salamStatusBadge(c.status)}`}
                        >
                          {c.status}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-slate-700">
                        <div>{c.maturityDate}</div>
                        <div className="text-[10px] text-slate-500">
                          Orig {c.originalMaturityDate} · Ext #{c.extensionCount}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-900">
                        {fmtAsset(remQty, "SPEC_UNIT")}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-900">
                        {fmtAsset(remAdv, "USD")}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">
                        {fmtAsset(c.refundedAdvanceMinor, "USD")}
                      </td>
                      <td className="px-4 py-2.5 font-sans text-[11px] text-slate-600">
                        {c.defaultMarkedDate
                          ? `[${c.defaultMarkedDate}] ${c.defaultReason ?? ""}`
                          : c.note ?? "—"}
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
  );
}
