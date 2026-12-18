"use client";

import { useMemo, useState, useTransition } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Banknote,
  Boxes,
  CheckCircle2,
  ClipboardCheck,
  PackageCheck,
  Plus,
  RefreshCw,
  Store,
  Warehouse,
} from "lucide-react";
import { formatMinor } from "@/lib/money";
import {
  approvePurchaseOrderAction,
  cancelPurchaseOrderAction,
  createPurchaseOrderAction,
  getProcurementWorkbenchDataAction,
  receiveGoodsAction,
  settleSupplierAction,
} from "./actions";

export interface PurchaseOrderDto {
  poId: string;
  officeId: string;
  productCode: "PROC-STD";
  supplierPartyId: string;
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  orderedQtyMinor: string;
  receivedQtyMinor: string;
  rejectedQtyMinor: string;
  unitCostMinor: string;
  orderedTotalCostMinor: string;
  receivedTotalCostMinor: string;
  settledAmountMinor: string;
  status:
    | "DRAFT"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "PARTIALLY_RECEIVED"
    | "RECEIVED"
    | "SETTLED"
    | "REJECTED"
    | "CANCELLED";
  grnIds: string[];
  settlementIds: string[];
  createdByUserId: string;
  approvedByUserId: string | null;
  approvedAtUtc: string | null;
  cancelOrRejectReason: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface GoodsReceiptNoteDto {
  grnId: string;
  poId: string;
  officeId: string;
  warehouseId: string;
  lotId: string;
  sku: string;
  batchId: string;
  acceptedQtyMinor: string;
  rejectedQtyMinor: string;
  rejectionReason: string | null;
  receiptCostMinor: string;
  journalId: string | null;
  reversed: boolean;
  reversalJournalId: string | null;
  receivedByUserId: string;
  receivedAtUtc: string;
}

export interface SupplierSettlementDto {
  settlementId: string;
  poId: string;
  officeId: string;
  supplierPartyId: string;
  paymentType: "CASH_VAULT" | "WIRE";
  amountMinor: string;
  journalId: string;
  reversed: boolean;
  reversalJournalId: string | null;
  settledByUserId: string;
  settledAtUtc: string;
}

export interface InventoryLotDto {
  lotId: string;
  officeId: string;
  warehouseId: string;
  sku: string;
  batchId: string;
  itemName: string;
  sourceType: "PROCUREMENT" | "SALAM_DELIVERY";
  sourceGlRole: "INVENTORY_ASSET" | "SALAM_INVENTORY";
  ownedQtyMinor: string;
  reservedQtyMinor: string;
  totalCostMinor: string;
  weightedAvgUnitCostMinor: string;
  status: "AVAILABLE" | "DEPLETED" | "QUARANTINED";
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface VerifiedSupplierOptionDto {
  partyId: string;
  legalName: string;
  officeId: string;
  tradeLicenseRef: string;
  categories: string[];
}

export interface ControlBalancesDto {
  inventoryGlCode: string;
  inventoryBalanceMinor: string;
  gitGlCode: string;
  gitBalanceMinor: string;
  payableGlCode: string;
  payableBalanceMinor: string;
  wireGlCode: string;
  wireBalanceMinor: string;
  vaultGlCode: string;
  vaultBalanceMinor: string;
}

export interface ProcurementWorkbenchState {
  tenantId: string;
  epochId: string;
  officeId: string;
  actorId: string;
  role: string;
  businessDate: string;
  dayStatus: string;
  purchaseOrders: PurchaseOrderDto[];
  grns: GoodsReceiptNoteDto[];
  settlements: SupplierSettlementDto[];
  lots: InventoryLotDto[];
  verifiedSuppliers: VerifiedSupplierOptionDto[];
  controlBalances: ControlBalancesDto;
}

interface Props {
  initialData: ProcurementWorkbenchState;
  initialError: string | null;
}

type ActiveTab = "pos" | "grn" | "lots";

interface FeedbackBanner {
  tone: "success" | "error";
  code?: string;
  message: string;
}

function formatUsd(minorStr: string): string {
  return formatMinor(BigInt(minorStr || "0"), "USD");
}

function formatQty(minorStr: string): string {
  return formatMinor(BigInt(minorStr || "0"), "SPEC_UNIT");
}

function poStatusStyle(status: PurchaseOrderDto["status"]): string {
  switch (status) {
    case "SETTLED":
      return "border-emerald-300 bg-emerald-50 text-emerald-900";
    case "RECEIVED":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "PARTIALLY_RECEIVED":
      return "border-teal-200 bg-teal-50 text-teal-800";
    case "APPROVED":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "PENDING_APPROVAL":
      return "border-amber-200 bg-amber-50 text-amber-800";
    case "DRAFT":
      return "border-slate-300 bg-slate-100 text-slate-700";
    case "REJECTED":
    case "CANCELLED":
      return "border-rose-200 bg-rose-50 text-rose-800";
  }
}

export function ProcurementWorkbench({ initialData, initialError }: Props) {
  const [data, setData] = useState<ProcurementWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<ActiveTab>("pos");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { tone: "error", message: initialError } : null
  );
  const [isPending, startTransition] = useTransition();

  // Create PO Form
  const [poIdInput, setPoIdInput] = useState("PO-2026-001");
  const [supplierInput, setSupplierInput] = useState(
    initialData.verifiedSuppliers[0]?.partyId ?? "SUP-001"
  );
  const [skuInput, setSkuInput] = useState("LAPTOP-PRO-16");
  const [batchInput, setBatchInput] = useState("BATCH-2026-A");
  const [itemNameInput, setItemNameInput] = useState(
    "Commercial Workstation Laptop 16-inch"
  );
  const [warehouseInput, setWarehouseInput] = useState("WH-MAIN-01");
  const [orderedQtyInput, setOrderedQtyInput] = useState("10.000");
  const [unitCostInput, setUnitCostInput] = useState("500.00");
  const [submitImmediately, setSubmitImmediately] = useState(true);

  // Selected PO for lifecycle & settlement
  const [selectedPoId, setSelectedPoId] = useState<string>(
    initialData.purchaseOrders[0]?.poId ?? ""
  );
  const [decisionReason, setDecisionReason] = useState(
    "Supplier pricing & stock availability confirmed"
  );

  // Settlement Form
  const [settleAmountInput, setSettleAmountInput] = useState("5000.00");
  const [settleChannelInput, setSettleChannelInput] = useState<
    "WIRE" | "CASH_VAULT"
  >("WIRE");

  // GRN Form
  const [grnPoId, setGrnPoId] = useState<string>(
    initialData.purchaseOrders.find(
      (p) => p.status === "APPROVED" || p.status === "PARTIALLY_RECEIVED"
    )?.poId ?? ""
  );
  const [grnAcceptedInput, setGrnAcceptedInput] = useState("6.000");
  const [grnRejectedInput, setGrnRejectedInput] = useState("0.000");
  const [grnRejectionReason, setGrnRejectionReason] = useState("");

  const effectiveSelectedPoId = useMemo(() => {
    if (data.purchaseOrders.some((p) => p.poId === selectedPoId)) {
      return selectedPoId;
    }
    return data.purchaseOrders[0]?.poId ?? "";
  }, [data.purchaseOrders, selectedPoId]);

  const selectedPo = useMemo(
    () =>
      data.purchaseOrders.find((p) => p.poId === effectiveSelectedPoId) ?? null,
    [data.purchaseOrders, effectiveSelectedPoId]
  );

  const receivablePos = useMemo(
    () =>
      data.purchaseOrders.filter(
        (p) => p.status === "APPROVED" || p.status === "PARTIALLY_RECEIVED"
      ),
    [data.purchaseOrders]
  );

  const effectiveGrnPoId = useMemo(() => {
    if (receivablePos.some((p) => p.poId === grnPoId)) {
      return grnPoId;
    }
    return receivablePos[0]?.poId ?? "";
  }, [receivablePos, grnPoId]);

  const selectedGrnPo = useMemo(
    () => receivablePos.find((p) => p.poId === effectiveGrnPoId) ?? null,
    [receivablePos, effectiveGrnPoId]
  );

  const previewOrderTotalUsd = useMemo(() => {
    const qtyNum = Number(orderedQtyInput);
    const unitNum = Number(unitCostInput);
    if (!Number.isFinite(qtyNum) || !Number.isFinite(unitNum)) return "—";
    if (qtyNum <= 0 || unitNum <= 0) return "—";
    const totalMinor = BigInt(Math.round(qtyNum * 1000)) * BigInt(Math.round(unitNum * 100)) / 1000n;
    return formatMinor(totalMinor, "USD");
  }, [orderedQtyInput, unitCostInput]);

  async function refreshData(selectPo?: string) {
    const res = await getProcurementWorkbenchDataAction();
    if (res.ok) {
      const next = res.data as unknown as ProcurementWorkbenchState;
      setData(next);
      if (selectPo) {
        setSelectedPoId(selectPo);
        const found = next.purchaseOrders.find((p) => p.poId === selectPo);
        if (
          found &&
          (found.status === "APPROVED" || found.status === "PARTIALLY_RECEIVED")
        ) {
          setGrnPoId(selectPo);
        }
      }
      if (
        next.verifiedSuppliers.length > 0 &&
        !next.verifiedSuppliers.some((s) => s.partyId === supplierInput)
      ) {
        setSupplierInput(next.verifiedSuppliers[0].partyId);
      }
    } else {
      setFeedback({ tone: "error", code: res.code, message: res.message });
    }
  }

  function handleCreatePo(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await createPurchaseOrderAction({
        poId: poIdInput.trim() || undefined,
        supplierPartyId: supplierInput,
        sku: skuInput,
        batchId: batchInput,
        itemName: itemNameInput,
        warehouseId: warehouseInput,
        orderedQtyUnits: orderedQtyInput,
        unitCostUsd: unitCostInput,
        submitForApproval: submitImmediately,
      });
      if (res.ok) {
        const createdId = res.data.po?.poId;
        await refreshData(createdId);
        setFeedback({
          tone: "success",
          message: `Purchase Order ${createdId ?? ""} created (${res.data.po?.status ?? ""}) for ${formatQty(res.data.po?.orderedQtyMinor ?? "0")} totaling ${formatUsd(res.data.po?.orderedTotalCostMinor ?? "0")}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleApproveDecision(
    po: PurchaseOrderDto,
    decision: "SUBMIT" | "APPROVE" | "REJECT"
  ) {
    setFeedback(null);
    startTransition(async () => {
      const res = await approvePurchaseOrderAction({
        poId: po.poId,
        decision,
        reason: decisionReason,
        expectedVersion: po.version,
      });
      if (res.ok) {
        await refreshData(po.poId);
        setFeedback({
          tone: "success",
          message: `PO ${po.poId} transitioned ${po.status} → ${res.data.po?.status ?? decision} (cmd ${res.data.commandId}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCancelPo(po: PurchaseOrderDto) {
    setFeedback(null);
    startTransition(async () => {
      const res = await cancelPurchaseOrderAction({
        poId: po.poId,
        reason: decisionReason || "Cancelled by procurement officer",
        expectedVersion: po.version,
      });
      if (res.ok) {
        await refreshData(po.poId);
        setFeedback({
          tone: "success",
          message: `PO ${po.poId} cancelled cleanly (zero receipts/settlements).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleReceiveGoods(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedGrnPo) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await receiveGoodsAction({
        poId: selectedGrnPo.poId,
        acceptedQtyUnits: grnAcceptedInput,
        rejectedQtyUnits: grnRejectedInput,
        rejectionReason: grnRejectionReason,
        expectedPoVersion: selectedGrnPo.version,
      });
      if (res.ok) {
        await refreshData(selectedGrnPo.poId);
        const grn = res.data.grn;
        const jeMsg = res.data.journalId
          ? `4-leg GRN Journal ${res.data.journalId} posted (${formatUsd(grn?.receiptCostMinor ?? "0")})`
          : "Inspection rejection logged (zero ledger impact)";
        setFeedback({
          tone: "success",
          message: `GRN ${grn?.grnId ?? ""} recorded on ${selectedGrnPo.poId}: accepted ${formatQty(grn?.acceptedQtyMinor ?? "0")}, rejected ${formatQty(grn?.rejectedQtyMinor ?? "0")}. ${jeMsg}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleSettleSupplier(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedPo) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await settleSupplierAction({
        poId: selectedPo.poId,
        amountUsd: settleAmountInput,
        paymentType: settleChannelInput,
        expectedPoVersion: selectedPo.version,
      });
      if (res.ok) {
        await refreshData(selectedPo.poId);
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `Settlement staged for 4-eyes Maker-Checker approval (command ${res.data.commandId}, >= $10,000.00 threshold).`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Settled ${formatUsd(res.data.settlement?.amountMinor ?? "0")} on ${selectedPo.poId} via ${settleChannelInput} (Journal ${res.data.journalId ?? ""}). PO status: ${res.data.po?.status ?? ""}.`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  const remainingPayableMinor = selectedPo
    ? BigInt(selectedPo.receivedTotalCostMinor) -
      BigInt(selectedPo.settledAmountMinor)
    : 0n;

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
            <Store className="h-4 w-4" />
            <span>Shariah Qabd Possession Chain</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            Procurement &amp; Bank-Owned Inventory
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Verified supplier purchase orders, 4-leg Goods-in-Transit clearing,
            exact scale-3 warehouse inventory lots, and dynamic PROC-STD
            settlement.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-700">
            Office: <strong>{data.officeId}</strong> · Actor:{" "}
            <strong>{data.actorId}</strong>
          </div>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(() => refreshData())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Live GL Control Balances Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Inventory ({data.controlBalances.inventoryGlCode})</span>
            <Boxes className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-1410"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {formatUsd(data.controlBalances.inventoryBalanceMinor)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {data.lots.filter((l) => l.status === "AVAILABLE").length} active
            bank-owned lot(s)
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Goods-in-Transit ({data.controlBalances.gitGlCode})</span>
            <ArrowRightLeft className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-1430"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {formatUsd(data.controlBalances.gitBalanceMinor)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Net-zero 4-leg GRN clearing bridge
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Supplier Payable ({data.controlBalances.payableGlCode})</span>
            <ClipboardCheck className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-2210"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {formatUsd(data.controlBalances.payableBalanceMinor)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {data.purchaseOrders.length} total PO(s) · {data.grns.length} GRN(s)
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Correspondent Wire ({data.controlBalances.wireGlCode})</span>
            <Banknote className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-1140"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {formatUsd(data.controlBalances.wireBalanceMinor)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Vault ({data.controlBalances.vaultGlCode}):{" "}
            <span className="font-mono">
              {formatUsd(data.controlBalances.vaultBalanceMinor)}
            </span>
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="alert"
          data-testid="procurement-feedback"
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
          id="tab-pos"
          role="tab"
          type="button"
          aria-selected={activeTab === "pos"}
          onClick={() => setActiveTab("pos")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "pos"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <ClipboardCheck className="h-3.5 w-3.5" />
          <span>Purchase Orders ({data.purchaseOrders.length})</span>
        </button>

        <button
          id="tab-grn"
          role="tab"
          type="button"
          aria-selected={activeTab === "grn"}
          onClick={() => setActiveTab("grn")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "grn"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <PackageCheck className="h-3.5 w-3.5" />
          <span>Goods Receipt &amp; Inspection ({data.grns.length})</span>
        </button>

        <button
          id="tab-lots"
          role="tab"
          type="button"
          aria-selected={activeTab === "lots"}
          onClick={() => setActiveTab("lots")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "lots"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Warehouse className="h-3.5 w-3.5" />
          <span>Bank-Owned Inventory Lots ({data.lots.length})</span>
        </button>
      </div>

      {/* TAB 1: PURCHASE ORDERS & AP SETTLEMENT */}
      {activeTab === "pos" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Create PO Form */}
            <form
              onSubmit={handleCreatePo}
              className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-emerald-700" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Create Purchase Order
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  PROCUREMENT_PO:CREATE
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    PO ID (optional)
                  </label>
                  <input
                    id="input-po-id"
                    type="text"
                    value={poIdInput}
                    onChange={(e) => setPoIdInput(e.target.value)}
                    placeholder="PO-2026-001"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Verified Supplier
                  </label>
                  {data.verifiedSuppliers.length > 0 ? (
                    <select
                      id="input-po-supplier"
                      value={supplierInput}
                      onChange={(e) => setSupplierInput(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    >
                      {data.verifiedSuppliers.map((s) => (
                        <option key={s.partyId} value={s.partyId}>
                          {s.partyId} — {s.legalName}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="input-po-supplier"
                      type="text"
                      required
                      value={supplierInput}
                      onChange={(e) => setSupplierInput(e.target.value)}
                      placeholder="SUP-001 (verify in Parties & Offices)"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    SKU
                  </label>
                  <input
                    id="input-po-sku"
                    type="text"
                    required
                    value={skuInput}
                    onChange={(e) => setSkuInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Batch ID
                  </label>
                  <input
                    id="input-po-batch"
                    type="text"
                    required
                    value={batchInput}
                    onChange={(e) => setBatchInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Warehouse
                  </label>
                  <input
                    id="input-po-warehouse"
                    type="text"
                    required
                    value={warehouseInput}
                    onChange={(e) => setWarehouseInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">
                  Commodity / Item Description
                </label>
                <input
                  id="input-po-item-name"
                  type="text"
                  required
                  value={itemNameInput}
                  onChange={(e) => setItemNameInput(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Quantity (SPEC_UNIT)
                  </label>
                  <input
                    id="input-po-qty"
                    type="text"
                    required
                    value={orderedQtyInput}
                    onChange={(e) => setOrderedQtyInput(e.target.value)}
                    placeholder="10.000"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Unit Cost (USD)
                  </label>
                  <input
                    id="input-po-unit-cost"
                    type="text"
                    required
                    value={unitCostInput}
                    onChange={(e) => setUnitCostInput(e.target.value)}
                    placeholder="500.00"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-slate-700">
                    PO Total Preview
                  </label>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-2 font-mono text-xs font-bold text-emerald-900 tabular-nums">
                    {previewOrderTotalUsd}
                  </div>
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={submitImmediately}
                  onChange={(e) => setSubmitImmediately(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>Submit immediately for approval (PENDING_APPROVAL)</span>
              </label>

              <button
                id="btn-create-po"
                type="submit"
                disabled={isPending}
                className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
              >
                Dispatch PROCUREMENT_PO:CREATE
              </button>
            </form>

            {/* Selected PO Lifecycle & Supplier Settlement Console */}
            <div className="flex flex-col justify-between space-y-4 rounded-xl border border-slate-200 bg-white p-5">
              {!selectedPo ? (
                <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-200 p-8 text-center text-xs text-slate-500">
                  Create or select a Purchase Order to approve, cancel, receive
                  goods, or settle supplier payable.
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-bold text-slate-900">
                          {selectedPo.poId}
                        </span>
                        <span
                          data-testid="selected-po-status"
                          className={`rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${poStatusStyle(
                            selectedPo.status
                          )}`}
                        >
                          {selectedPo.status}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {selectedPo.itemName} · Supplier{" "}
                        <span className="font-mono">
                          {selectedPo.supplierPartyId}
                        </span>
                      </p>
                    </div>
                    <span className="font-mono text-xs text-slate-400">
                      v{selectedPo.version}
                    </span>
                  </div>

                  {/* PO Counters */}
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                      <div className="text-[11px] text-slate-500">Ordered</div>
                      <div className="font-mono text-xs font-bold text-slate-900 tabular-nums">
                        {formatQty(selectedPo.orderedQtyMinor)}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                      <div className="text-[11px] text-slate-500">Received</div>
                      <div className="font-mono text-xs font-bold text-emerald-800 tabular-nums">
                        {formatQty(selectedPo.receivedQtyMinor)}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                      <div className="text-[11px] text-slate-500">
                        Capitalized AP
                      </div>
                      <div className="font-mono text-xs font-bold text-slate-900 tabular-nums">
                        {formatUsd(selectedPo.receivedTotalCostMinor)}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                      <div className="text-[11px] text-slate-500">
                        Unsettled AP
                      </div>
                      <div className="font-mono text-xs font-bold text-amber-800 tabular-nums">
                        {formatUsd(remainingPayableMinor.toString())}
                      </div>
                    </div>
                  </div>

                  {/* Approval / Cancel Controls */}
                  {(selectedPo.status === "DRAFT" ||
                    selectedPo.status === "PENDING_APPROVAL" ||
                    selectedPo.status === "APPROVED") && (
                    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                      <input
                        type="text"
                        value={decisionReason}
                        onChange={(e) => setDecisionReason(e.target.value)}
                        placeholder="Approval / rejection / cancellation reason"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
                      />
                      <div className="flex flex-wrap gap-2">
                        {selectedPo.status === "DRAFT" && (
                          <button
                            id="btn-submit-po"
                            type="button"
                            disabled={isPending}
                            onClick={() =>
                              handleApproveDecision(selectedPo, "SUBMIT")
                            }
                            className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                          >
                            Submit for Approval
                          </button>
                        )}
                        {selectedPo.status === "PENDING_APPROVAL" && (
                          <>
                            <button
                              id="btn-approve-po"
                              type="button"
                              disabled={isPending}
                              onClick={() =>
                                handleApproveDecision(selectedPo, "APPROVE")
                              }
                              className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                            >
                              Approve PO
                            </button>
                            <button
                              id="btn-reject-po"
                              type="button"
                              disabled={isPending}
                              onClick={() =>
                                handleApproveDecision(selectedPo, "REJECT")
                              }
                              className="rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-50 disabled:opacity-50"
                            >
                              Reject PO
                            </button>
                          </>
                        )}
                        {selectedPo.status === "APPROVED" && (
                          <button
                            type="button"
                            onClick={() => {
                              setGrnPoId(selectedPo.poId);
                              setActiveTab("grn");
                            }}
                            className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
                          >
                            Go to Goods Receipt →
                          </button>
                        )}
                        {BigInt(selectedPo.receivedQtyMinor) === 0n && (
                          <button
                            id="btn-cancel-po"
                            type="button"
                            disabled={isPending}
                            onClick={() => handleCancelPo(selectedPo)}
                            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                          >
                            Cancel PO
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Supplier Payable Settlement Form */}
                  {(selectedPo.status === "PARTIALLY_RECEIVED" ||
                    selectedPo.status === "RECEIVED") &&
                    remainingPayableMinor > 0n && (
                      <form
                        onSubmit={handleSettleSupplier}
                        className="space-y-3 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Settle Supplier Payable (PROC-STD)
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const whole = remainingPayableMinor / 100n;
                              const cents = remainingPayableMinor % 100n;
                              setSettleAmountInput(
                                `${whole}.${cents.toString().padStart(2, "0")}`
                              );
                            }}
                            className="font-mono text-[11px] font-semibold text-emerald-800 underline"
                          >
                            Fill remaining ({formatUsd(remainingPayableMinor.toString())})
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="text-[11px] font-semibold text-slate-700">
                              Settlement Amount (USD)
                            </label>
                            <input
                              id="input-settle-amount"
                              type="text"
                              required
                              value={settleAmountInput}
                              onChange={(e) =>
                                setSettleAmountInput(e.target.value)
                              }
                              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[11px] font-semibold text-slate-700">
                              Payment Channel
                            </label>
                            <select
                              id="input-settle-channel"
                              value={settleChannelInput}
                              onChange={(e) =>
                                setSettleChannelInput(
                                  e.target.value as "WIRE" | "CASH_VAULT"
                                )
                              }
                              className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                            >
                              <option value="WIRE">
                                WIRE ({data.controlBalances.wireGlCode})
                              </option>
                              <option value="CASH_VAULT">
                                CASH_VAULT ({data.controlBalances.vaultGlCode})
                              </option>
                            </select>
                          </div>
                        </div>

                        <button
                          id="btn-settle-supplier"
                          type="submit"
                          disabled={isPending}
                          className="w-full rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
                        >
                          Dispatch PROCUREMENT_PO:SETTLE_SUPPLIER
                        </button>
                      </form>
                    )}
                </div>
              )}
            </div>
          </div>

          {/* Purchase Orders Table */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Purchase Order Register
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">PO ID</th>
                    <th className="px-4 py-2.5">Supplier &amp; SKU</th>
                    <th className="px-4 py-2.5">Qty (Recv / Ord)</th>
                    <th className="px-4 py-2.5">Rejected</th>
                    <th className="px-4 py-2.5">Cost (Recv / Ord)</th>
                    <th className="px-4 py-2.5">Settled</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Select</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.purchaseOrders.length === 0 ? (
                    <tr>
                      <td
                        colSpan={8}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No purchase orders yet. Create a PO above against a
                        verified supplier (e.g. SUP-001).
                      </td>
                    </tr>
                  ) : (
                    data.purchaseOrders.map((po) => {
                      const isSelected = po.poId === effectiveSelectedPoId;
                      return (
                        <tr
                          key={po.poId}
                          data-testid={`po-row-${po.poId}`}
                          className={
                            isSelected ? "bg-emerald-50/40" : "hover:bg-slate-50"
                          }
                        >
                          <td className="px-4 py-3 font-mono font-bold text-slate-900">
                            {po.poId}
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-mono font-semibold text-slate-800">
                              {po.sku} · {po.batchId}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {po.supplierPartyId} · {po.warehouseId}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-800">
                            {formatQty(po.receivedQtyMinor)} /{" "}
                            {formatQty(po.orderedQtyMinor)}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-500">
                            {formatQty(po.rejectedQtyMinor)}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-800">
                            {formatUsd(po.receivedTotalCostMinor)} /{" "}
                            {formatUsd(po.orderedTotalCostMinor)}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-emerald-800">
                            {formatUsd(po.settledAmountMinor)}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${poStatusStyle(
                                po.status
                              )}`}
                            >
                              {po.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedPoId(po.poId)}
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

          {/* Supplier Settlements History */}
          {data.settlements.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-5 py-3">
                <h2 className="text-sm font-bold text-slate-900">
                  Supplier Settlement Log ({data.settlements.length})
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2">Settlement ID</th>
                      <th className="px-4 py-2">PO ID</th>
                      <th className="px-4 py-2">Channel</th>
                      <th className="px-4 py-2">Amount</th>
                      <th className="px-4 py-2">Journal ID</th>
                      <th className="px-4 py-2">Settled By</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {data.settlements.map((s) => (
                      <tr key={s.settlementId}>
                        <td className="px-4 py-2.5 font-bold text-slate-900">
                          {s.settlementId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">{s.poId}</td>
                        <td className="px-4 py-2.5 text-slate-700">
                          {s.paymentType}
                        </td>
                        <td className="px-4 py-2.5 font-semibold text-emerald-800 tabular-nums">
                          {formatUsd(s.amountMinor)}
                        </td>
                        <td className="px-4 py-2.5 text-[11px] text-slate-600">
                          {s.journalId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600">
                          {s.settledByUserId}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: GOODS RECEIPT & INSPECTION */}
      {activeTab === "grn" && (
        <div className="space-y-5">
          <form
            onSubmit={handleReceiveGoods}
            className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <PackageCheck className="h-4 w-4 text-emerald-700" />
                <h2 className="text-sm font-bold text-slate-900">
                  Record Goods Receipt Note (GRN) &amp; Quality Inspection
                </h2>
              </div>
              <span className="font-mono text-[11px] text-slate-400">
                DR 1430 / CR 2210 · DR 1410 / CR 1430
              </span>
            </div>

            {receivablePos.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                No APPROVED or PARTIALLY_RECEIVED Purchase Orders awaiting
                delivery. Create and approve a PO on the Purchase Orders tab
                first.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                  <div className="space-y-1 md:col-span-2">
                    <label className="text-xs font-semibold text-slate-700">
                      Purchase Order
                    </label>
                    <select
                      id="input-grn-po"
                      value={effectiveGrnPoId}
                      onChange={(e) => setGrnPoId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      {receivablePos.map((p) => {
                        const rem =
                          BigInt(p.orderedQtyMinor) -
                          BigInt(p.receivedQtyMinor);
                        return (
                          <option key={p.poId} value={p.poId}>
                            {p.poId} — {p.sku} (Rem: {formatQty(rem.toString())})
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-slate-700">
                      Accepted Qty (SPEC_UNIT)
                    </label>
                    <input
                      id="input-grn-accepted"
                      type="text"
                      required
                      value={grnAcceptedInput}
                      onChange={(e) => setGrnAcceptedInput(e.target.value)}
                      placeholder="6.000"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-slate-700">
                      Rejected / Damaged Qty
                    </label>
                    <input
                      id="input-grn-rejected"
                      type="text"
                      required
                      value={grnRejectedInput}
                      onChange={(e) => setGrnRejectedInput(e.target.value)}
                      placeholder="0.000"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1 md:col-span-2">
                    <label className="text-xs font-semibold text-slate-700">
                      Inspection / Rejection Reason (required if Rejected &gt; 0)
                    </label>
                    <input
                      id="input-grn-reason"
                      type="text"
                      value={grnRejectionReason}
                      onChange={(e) => setGrnRejectionReason(e.target.value)}
                      placeholder="Optional inspection note; mandatory when rejecting damaged goods"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>

                  <div className="flex items-end">
                    <button
                      id="btn-receive-goods"
                      type="submit"
                      disabled={isPending}
                      className="w-full rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
                    >
                      Dispatch PROCUREMENT_PO:RECEIVE_GOODS
                    </button>
                  </div>
                </div>
              </>
            )}
          </form>

          {/* GRN Log Table */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Goods Receipt &amp; Inspection History
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">GRN ID</th>
                    <th className="px-4 py-2.5">PO &amp; Lot</th>
                    <th className="px-4 py-2.5">Accepted</th>
                    <th className="px-4 py-2.5">Rejected (Audit)</th>
                    <th className="px-4 py-2.5">Capitalized Cost</th>
                    <th className="px-4 py-2.5">Journal ID</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.grns.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No goods receipt notes recorded yet.
                      </td>
                    </tr>
                  ) : (
                    data.grns.map((g) => (
                      <tr key={g.grnId} data-testid={`grn-row-${g.grnId}`}>
                        <td className="px-4 py-3 font-mono font-bold text-slate-900">
                          {g.grnId}
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-mono font-semibold text-slate-800">
                            {g.poId} · {g.sku}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {g.lotId}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono font-semibold text-emerald-800 tabular-nums">
                          {formatQty(g.acceptedQtyMinor)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-mono text-amber-800 tabular-nums">
                            {formatQty(g.rejectedQtyMinor)}
                          </div>
                          {g.rejectionReason && (
                            <div className="text-[11px] text-slate-500">
                              {g.rejectionReason}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono font-semibold text-slate-900 tabular-nums">
                          {formatUsd(g.receiptCostMinor)}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-600">
                          {g.journalId ?? "INSPECTION_ONLY (Zero Ledger)"}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: BANK-OWNED INVENTORY LOTS */}
      {activeTab === "lots" && (
        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Verified Bank-Owned Warehouse Inventory Lots (Qabd)
              </h2>
              <p className="text-xs text-slate-500">
                Deterministic SKU/batch stock eligible for Murabaha sale or
                Salam spot liquidation. Quantities in SPEC_UNIT scale 3 (1000 =
                1.000 unit).
              </p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Lot ID &amp; Item</th>
                  <th className="px-4 py-2.5">Source / GL Role</th>
                  <th className="px-4 py-2.5">Owned Qty</th>
                  <th className="px-4 py-2.5">Total Carrying Cost</th>
                  <th className="px-4 py-2.5">Weighted Avg / Unit</th>
                  <th className="px-4 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.lots.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-8 text-center text-slate-500"
                    >
                      No bank-owned inventory lots yet. Receive accepted goods
                      via GRN to capitalize stock into GL{" "}
                      {data.controlBalances.inventoryGlCode}.
                    </td>
                  </tr>
                ) : (
                  data.lots.map((lot) => (
                    <tr
                      key={lot.lotId}
                      data-testid={`lot-row-${lot.lotId}`}
                      className="hover:bg-slate-50"
                    >
                      <td className="px-4 py-3">
                        <div className="font-mono font-bold text-slate-900">
                          {lot.lotId}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {lot.itemName}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px]">
                        <div className="font-semibold text-slate-800">
                          {lot.sourceType}
                        </div>
                        <div className="text-emerald-700">
                          {lot.sourceGlRole}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums">
                        <div className="font-bold text-slate-900">
                          {formatQty(lot.ownedQtyMinor)}
                        </div>
                        <div
                          data-testid="lot-owned-minor"
                          className="text-[11px] text-slate-400"
                        >
                          minor: {lot.ownedQtyMinor}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums">
                        <div className="font-bold text-slate-900">
                          {formatUsd(lot.totalCostMinor)}
                        </div>
                        <div
                          data-testid="lot-cost-minor"
                          className="text-[11px] text-slate-400"
                        >
                          minor: {lot.totalCostMinor}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                        {formatUsd(lot.weightedAvgUnitCostMinor)}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${
                            lot.status === "AVAILABLE"
                              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                              : "border-slate-300 bg-slate-100 text-slate-600"
                          }`}
                        >
                          {lot.status}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </motion.div>
  );
}
