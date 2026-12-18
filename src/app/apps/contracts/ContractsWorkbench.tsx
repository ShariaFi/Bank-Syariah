"use client";

import { useMemo, useState, useTransition } from "react";
import dynamic from "next/dynamic";
import { motion } from "motion/react";
import {
  AlertTriangle,
  ArrowDownUp,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileSpreadsheet,
  FileWarning,
  Gift,
  HeartHandshake,
  Package,
  RefreshCw,
  RotateCcw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Sprout,
  Store,
  TrendingDown,
} from "lucide-react";
import type {
  SalamControlBalancesDto,
  SalamDeliveryDto,
  SalamSellerOptionDto,
} from "./SalamWorkbenchPanel";
import type {
  SalamLifecycleContractDto,
  SalamPartBGlBalancesDto,
  SalamSpotSaleDto,
} from "./SalamLifecyclePanel";

const SalamWorkbenchPanel = dynamic(
  () => import("./SalamWorkbenchPanel").then((m) => m.SalamWorkbenchPanel),
  {
    loading: () => (
      <div className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-500 animate-pulse">
        Loading Salam Workbench...
      </div>
    ),
  }
);

const SalamLifecyclePanel = dynamic(
  () => import("./SalamLifecyclePanel").then((m) => m.SalamLifecyclePanel),
  {
    loading: () => (
      <div className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-500 animate-pulse">
        Loading Salam Lifecycle Panel...
      </div>
    ),
  }
);
import { formatMinor, type AssetCode } from "@/lib/money";
import {
  accrueMurabahaMarginAction,
  applyMurabahaOverdueAction,
  earlySettleMurabahaAction,
  executeMurabahaContractAction,
  getContractsWorkbenchDataAction,
  provisionMurabahaParAction,
  recoverWriteOffMurabahaAction,
  repayMurabahaContractAction,
  rescheduleMurabahaAction,
  reverseMurabahaTxAction,
  writeOffMurabahaAction,
} from "./actions";

export interface MurabahaContractDto {
  contractId: string;
  contractNumber: string;
  officeId: string;
  officeHierarchy: string;
  partyId: string;
  productCode: "MRB-RETAIL-01";
  assetCode: "USD";
  status:
    | "ACTIVE"
    | "CLOSED_PAID"
    | "CLOSED_EARLY_IBRA"
    | "WRITTEN_OFF"
    | "WRITTEN_OFF_RECOVERED";
  lotId: string;
  skuId: string;
  qtyMinor: string;
  inventorySourceGlRole: "INVENTORY_ASSET" | "SALAM_INVENTORY";
  costPriceMinor: string;
  marginMinor: string;
  totalSalePriceMinor: string;
  installmentCount: number;
  originationBusinessDate: string;
  firstDueDate: string;
  maturityDate: string;
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  outstandingPrincipalMinor: string;
  accruedMarginMinor: string;
  unaccruedMarginMinor: string;
  ibraRebateMinor: string;
  outstandingDeferredMarginMinor: string;
  outstandingTawidhMinor: string;
  overpaymentSuspenseMinor: string;
  daysPastDue: number;
  parBucket: string;
  currentAllowanceMinor: string;
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  recoveredPrincipalMinor: string;
  rescheduleCount: number;
  allocationWaterfall: string[];
  originationJournalEntryId: string;
  closedBusinessDate: string | null;
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface MurabahaInstallmentDto {
  installmentId: string;
  contractId: string;
  officeId: string;
  seq: number;
  scheduleVersion: number;
  dueDate: string;
  principalDueMinor: string;
  marginDueMinor: string;
  totalDueMinor: string;
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  waivedIbraMarginMinor: string;
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  accruedMarginMinor: string;
  accrualJournalEntryId: string | null;
  status: string;
  paidBusinessDate: string | null;
  version: number;
}

export interface MurabahaTransactionDto {
  txId: string;
  contractId: string;
  officeId: string;
  seqNo: number;
  txType: string;
  businessDate: string;
  paymentType: string | null;
  sourceAccountId: string | null;
  tellerSessionId: string | null;
  totalAmountMinor: string;
  principalPortionMinor: string;
  marginPortionMinor: string;
  tawidhPortionMinor: string;
  overpaymentSuspenseDeltaMinor: string;
  ibraRebateMinor: string;
  journalEntryId: string;
  reversed: boolean;
  reversedByTxId: string | null;
  reversesTxId: string | null;
  note: string;
  createdByUserId: string;
  createdAt: string;
}

export interface InventoryLotOptionDto {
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
  status: "AVAILABLE" | "DEPLETED";
}

export interface ActiveCustomerOptionDto {
  partyId: string;
  legalName: string;
  officeId: string;
  solvencyStatus: string;
  singleObligorOverrideLimitMinor: string | null;
}

export interface MurabahaControlBalancesDto {
  inventoryGlCode: string;
  inventoryMinor: string;
  receivableControlGlCode: string;
  receivableControlMinor: string;
  deferredMarginRecvGlCode: string;
  deferredMarginRecvMinor: string;
  unearnedMarginGlCode: string;
  unearnedMarginMinor: string;
  recognizedMarginGlCode: string;
  recognizedMarginMinor: string;
  lossAllowanceGlCode: string;
  lossAllowanceMinor: string;
  charityTazirGlCode: string;
  charityTazirMinor: string;
}

export interface DepositAccountOptionDto {
  accountId: string;
  accountNumber: string;
  partyId: string;
  availableBalanceMinor: string;
  ledgerBalanceMinor: string;
  status: string;
}

export interface OpenTellerSessionOptionDto {
  sessionId: string;
  tellerUserId: string;
  expectedCashMinor: string;
  businessDate: string;
}

export interface MurabahaOverdueEventDto {
  eventId: string;
  contractId: string;
  officeId: string;
  partyId: string;
  policyMode: "TAZIR_CHARITY" | "TAWIDH_RECOVERY" | "NEUTRAL_COMPARISON";
  amountMinor: string;
  solvencyVerified: boolean;
  partySolvencyStatusSnapshot: string;
  actualCostEvidenceRef: string | null;
  verifiedDirectCostMinor: string | null;
  simulationTag: "NON_SHARIAH_COMPARISON" | null;
  journalEntryId: string;
  businessDate: string;
  createdByUserId: string;
  createdAt: string;
}

export interface MurabahaLifecycleGlBalancesDto {
  provisionExpenseGlCode: string;
  provisionExpenseMinor: string;
  writeOffExpenseGlCode: string;
  writeOffExpenseMinor: string;
  tawidhReceivableGlCode: string;
  tawidhReceivableMinor: string;
  tawidhRecoveryIncomeGlCode: string;
  tawidhRecoveryIncomeMinor: string;
  badDebtRecoveryGlCode: string;
  badDebtRecoveryMinor: string;
}

export interface ContractsWorkbenchState {
  tenantId: string;
  epochId: string;
  officeId: string;
  actorId: string;
  role: string;
  businessDate: string;
  dayStatus: string;
  defaultFirstDueDate: string;
  defaultSalamMaturityDate: string;
  murabahaAccountingRegime: string;
  murabahaProductStatus: string;
  contracts: MurabahaContractDto[];
  installments: MurabahaInstallmentDto[];
  transactions: MurabahaTransactionDto[];
  inventoryLots: InventoryLotOptionDto[];
  activeCustomers: ActiveCustomerOptionDto[];
  eligibleSalamSellers: SalamSellerOptionDto[];
  depositAccounts: DepositAccountOptionDto[];
  openTellerSessions: OpenTellerSessionOptionDto[];
  overpaymentSuspenseGlCode: string;
  overpaymentSuspenseMinor: string;
  controlBalances: MurabahaControlBalancesDto;
  overdueEvents: MurabahaOverdueEventDto[];
  lifecycleBalances: MurabahaLifecycleGlBalancesDto;
  salamContracts: SalamLifecycleContractDto[];
  salamDeliveries: SalamDeliveryDto[];
  salamControlBalances: SalamControlBalancesDto;
  salamSpotSales: SalamSpotSaleDto[];
  salamPartBBalances: SalamPartBGlBalancesDto;
}

interface Props {
  initialData: ContractsWorkbenchState;
  initialError: string | null;
}

type ContractsTab =
  | "murabaha_origination"
  | "murabaha_repayment"
  | "murabaha_ibra_reversal"
  | "murabaha_accruals_overdue"
  | "murabaha_par_recovery"
  | "murabaha_portfolio"
  | "salam_advance_delivery"
  | "salam_lifecycle";

type PaymentChannelOption = "VAULT" | "WIRE" | "TELLER" | "DEPOSIT_AUTO";
type OverduePolicyOption = "TAZIR_CHARITY" | "TAWIDH_RECOVERY";

interface FeedbackBanner {
  tone: "success" | "error";
  code?: string;
  message: string;
}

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

function contractStatusStyle(status: string): string {
  switch (status) {
    case "ACTIVE":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "CLOSED_PAID":
    case "CLOSED_EARLY_IBRA":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "WRITTEN_OFF":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "WRITTEN_OFF_RECOVERED":
      return "border-amber-200 bg-amber-50 text-amber-800";
    default:
      return "border-slate-300 bg-slate-100 text-slate-700";
  }
}

function installmentStatusStyle(status: string): string {
  switch (status) {
    case "PAID":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "PARTIALLY_PAID":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "OVERDUE":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "WAIVED_IBRA":
      return "border-indigo-200 bg-indigo-50 text-indigo-800";
    case "SCHEDULED":
      return "border-slate-200 bg-slate-50 text-slate-700";
    default:
      return "border-slate-300 bg-slate-100 text-slate-600";
  }
}

export function ContractsWorkbench({ initialData, initialError }: Props) {
  const [data, setData] = useState<ContractsWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<ContractsTab>(
    "murabaha_origination"
  );
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { tone: "error", message: initialError } : null
  );
  const [isPending, startTransition] = useTransition();

  // Origination form state
  const defaultCustomer =
    initialData.activeCustomers.find((c) => c.partyId === "CUST-001")
      ?.partyId ??
    initialData.activeCustomers[0]?.partyId ??
    "CUST-001";
  const defaultLot =
    initialData.inventoryLots.find((l) => l.status === "AVAILABLE")?.lotId ??
    initialData.inventoryLots[0]?.lotId ??
    "";

  const [partyId, setPartyId] = useState(defaultCustomer);
  const [lotId, setLotId] = useState(defaultLot);
  const [qtyStr, setQtyStr] = useState("2.000");
  const [marginStr, setMarginStr] = useState("150.00");
  const [installmentCount, setInstallmentCount] = useState("3");
  const [firstDueDate, setFirstDueDate] = useState(
    initialData.defaultFirstDueDate
  );
  const [note, setNote] = useState("Retail Murabaha financing origination");

  const [selectedContractId, setSelectedContractId] = useState<string>(
    initialData.contracts[0]?.contractId ?? ""
  );

  // Repayment Waterfall form state (Step 08B)
  const [repayAmountStr, setRepayAmountStr] = useState("200.00");
  const [repayPaymentType, setRepayPaymentType] =
    useState<PaymentChannelOption>("VAULT");
  const [repayAccountId, setRepayAccountId] = useState(
    initialData.depositAccounts[0]?.accountId ?? ""
  );
  const [repayTellerSessionId, setRepayTellerSessionId] = useState(
    initialData.openTellerSessions[0]?.sessionId ?? ""
  );
  const [repayNote, setRepayNote] = useState(
    "Murabaha installment repayment via waterfall"
  );

  // Early Settlement (Ibra) form state (Step 08B)
  const [ibraRebateStr, setIbraRebateStr] = useState("50.00");
  const [ibraPaymentType, setIbraPaymentType] =
    useState<PaymentChannelOption>("VAULT");
  const [ibraAccountId, setIbraAccountId] = useState(
    initialData.depositAccounts[0]?.accountId ?? ""
  );
  const [ibraTellerSessionId, setIbraTellerSessionId] = useState(
    initialData.openTellerSessions[0]?.sessionId ?? ""
  );
  const [ibraNote, setIbraNote] = useState(
    "Discretionary voluntary Ibra early settlement"
  );

  // LIFO Reversal form state (Step 08B)
  const [reversalReason, setReversalReason] = useState(
    "Duplicate or erroneous posting reversed under strict LIFO control"
  );

  // Part C: Periodic Accrual & Overdue Ta'zir/Ta'widh form state (Step 08C)
  const [accrueNextUnaccrued, setAccrueNextUnaccrued] = useState(true);
  const [overduePolicyMode, setOverduePolicyMode] =
    useState<OverduePolicyOption>("TAZIR_CHARITY");
  const [overdueAmountStr, setOverdueAmountStr] = useState("25.00");
  const [overduePaymentType, setOverduePaymentType] =
    useState<PaymentChannelOption>("VAULT");
  const [overdueAccountId, setOverdueAccountId] = useState(
    initialData.depositAccounts[0]?.accountId ?? ""
  );
  const [overdueTellerSessionId, setOverdueTellerSessionId] = useState(
    initialData.openTellerSessions[0]?.sessionId ?? ""
  );
  const [tazirSolvencyVerified, setTazirSolvencyVerified] = useState(false);
  const [tawidhEvidenceRef, setTawidhEvidenceRef] = useState(
    "LEGAL-INV-2026-001"
  );
  const [tawidhDirectCostStr, setTawidhDirectCostStr] = useState("40.00");
  const [tawidhCollectImmediately, setTawidhCollectImmediately] =
    useState(false);

  // Part C: PAR, Zero-Riba Reschedule, Write-Off & Recovery form state (Step 08C)
  const [reschedCount, setReschedCount] = useState("4");
  const [reschedFirstDueDate, setReschedFirstDueDate] = useState(
    initialData.defaultFirstDueDate
  );
  const [reschedReason, setReschedReason] = useState(
    "Approved hardship tenor extension under Shariah Zero-Riba policy"
  );
  const [writeOffReason, setWriteOffReason] = useState(
    "Credit committee approved full write-off following sustained delinquency"
  );
  const [recoveryAmountStr, setRecoveryAmountStr] = useState("300.00");
  const [recoveryPaymentType, setRecoveryPaymentType] =
    useState<PaymentChannelOption>("VAULT");
  const [recoveryAccountId, setRecoveryAccountId] = useState(
    initialData.depositAccounts[0]?.accountId ?? ""
  );
  const [recoveryTellerSessionId, setRecoveryTellerSessionId] = useState(
    initialData.openTellerSessions[0]?.sessionId ?? ""
  );
  const [recoveryNote, setRecoveryNote] = useState(
    "Post-write-off cash recovery received"
  );

  const effectiveLotId = useMemo(() => {
    if (data.inventoryLots.some((l) => l.lotId === lotId)) return lotId;
    return (
      data.inventoryLots.find((l) => l.status === "AVAILABLE")?.lotId ??
      data.inventoryLots[0]?.lotId ??
      ""
    );
  }, [data.inventoryLots, lotId]);

  const selectedLot = useMemo(
    () => data.inventoryLots.find((l) => l.lotId === effectiveLotId) ?? null,
    [data.inventoryLots, effectiveLotId]
  );

  const effectiveContractId = useMemo(() => {
    if (data.contracts.some((c) => c.contractId === selectedContractId)) {
      return selectedContractId;
    }
    return data.contracts[0]?.contractId ?? "";
  }, [data.contracts, selectedContractId]);

  const selectedContract = useMemo(
    () =>
      data.contracts.find((c) => c.contractId === effectiveContractId) ?? null,
    [data.contracts, effectiveContractId]
  );

  const selectedInstallments = useMemo(
    () =>
      data.installments
        .filter((i) => i.contractId === effectiveContractId)
        .sort((a, b) => a.seq - b.seq),
    [data.installments, effectiveContractId]
  );

  const selectedTransactions = useMemo(
    () =>
      data.transactions
        .filter((t) => t.contractId === effectiveContractId)
        .sort((a, b) => b.seqNo - a.seqNo),
    [data.transactions, effectiveContractId]
  );

  // Live exact BigInt origination preview (zero floating point)
  const originationPreview = useMemo(() => {
    const parsedQty = parseSafeDecimalMinor(qtyStr, 3);
    const parsedMargin = parseSafeDecimalMinor(marginStr, 2);
    const count = Number.parseInt(installmentCount, 10);

    if (!selectedLot || parsedQty === null || parsedQty <= 0n || parsedMargin === null) {
      return null;
    }

    const ownedQty = BigInt(selectedLot.ownedQtyMinor);
    const reservedQty = BigInt(selectedLot.reservedQtyMinor);
    const availQty = ownedQty - reservedQty;
    const totalCost = BigInt(selectedLot.totalCostMinor);
    const insufficientInventory = parsedQty > availQty || selectedLot.status !== "AVAILABLE";

    const costMinor =
      !insufficientInventory && ownedQty > 0n
        ? parsedQty === ownedQty
          ? totalCost
          : (totalCost * parsedQty) / ownedQty
        : null;
    const saleMinor = costMinor !== null ? costMinor + parsedMargin : null;

    let finalPrincipalRem = 0n;
    let finalMarginRem = 0n;
    if (
      costMinor !== null &&
      Number.isInteger(count) &&
      count >= 1 &&
      count <= 360
    ) {
      const nBig = BigInt(count);
      finalPrincipalRem = costMinor % nBig;
      finalMarginRem = parsedMargin % nBig;
    }

    return {
      parsedQty,
      availQty,
      insufficientInventory,
      costMinor,
      marginMinor: parsedMargin,
      saleMinor,
      requiresChecker: saleMinor !== null && saleMinor >= 2500000n,
      finalPrincipalRem,
      finalMarginRem,
    };
  }, [selectedLot, qtyStr, marginStr, installmentCount]);

  // Schedule sum verification for selected contract
  const selectedScheduleSums = useMemo(() => {
    let sumP = 0n;
    let sumM = 0n;
    let sumT = 0n;
    for (const inst of selectedInstallments) {
      if (inst.status === "SUPERSEDED_RESCHEDULE") continue;
      sumP += BigInt(inst.principalDueMinor);
      sumM += BigInt(inst.marginDueMinor);
      sumT += BigInt(inst.totalDueMinor);
    }
    return { sumP, sumM, sumT };
  }, [selectedInstallments]);

  async function refreshData(selectId?: string) {
    const res = await getContractsWorkbenchDataAction();
    if (res.ok) {
      const next = res.data as unknown as ContractsWorkbenchState;
      setData(next);
      if (selectId) {
        setSelectedContractId(selectId);
      }
    } else {
      setFeedback({ tone: "error", code: res.code, message: res.message });
    }
  }

  function handleExecuteMurabaha(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const count = Number.parseInt(installmentCount, 10);
    startTransition(async () => {
      const res = await executeMurabahaContractAction({
        partyId,
        lotId: effectiveLotId,
        qtyStr,
        marginStr,
        installmentCount: Number.isNaN(count) ? 0 : count,
        firstDueDate,
        note,
      });
      if (res.ok) {
        const cid = res.data.contractId;
        await refreshData(cid);
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `Murabaha origination staged for 4-eyes Maker-Checker approval (Command ${res.data.commandId}; Sale Price >= $25,000.00 threshold).`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Murabaha contract ${res.data.contract?.contractNumber ?? cid ?? ""} executed. Cost ${fmtAsset(res.data.costPriceMinor, "USD")} + Markup ${fmtAsset(res.data.marginMinor, "USD")} = ${fmtAsset(res.data.totalSalePriceMinor, "USD")} across ${installmentCount} installments (Journal ${res.data.journalEntryId ?? ""}).`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  const effectiveRepayAccountId = useMemo(() => {
    if (data.depositAccounts.some((a) => a.accountId === repayAccountId)) {
      return repayAccountId;
    }
    return data.depositAccounts[0]?.accountId ?? "";
  }, [data.depositAccounts, repayAccountId]);

  const effectiveRepayTellerId = useMemo(() => {
    if (
      data.openTellerSessions.some((s) => s.sessionId === repayTellerSessionId)
    ) {
      return repayTellerSessionId;
    }
    return data.openTellerSessions[0]?.sessionId ?? "";
  }, [data.openTellerSessions, repayTellerSessionId]);

  const effectiveIbraAccountId = useMemo(() => {
    if (data.depositAccounts.some((a) => a.accountId === ibraAccountId)) {
      return ibraAccountId;
    }
    return data.depositAccounts[0]?.accountId ?? "";
  }, [data.depositAccounts, ibraAccountId]);

  const effectiveIbraTellerId = useMemo(() => {
    if (
      data.openTellerSessions.some((s) => s.sessionId === ibraTellerSessionId)
    ) {
      return ibraTellerSessionId;
    }
    return data.openTellerSessions[0]?.sessionId ?? "";
  }, [data.openTellerSessions, ibraTellerSessionId]);

  // Live Repayment preview (exact BigInt)
  const repaymentPreview = useMemo(() => {
    if (!selectedContract) return null;
    const amt = parseSafeDecimalMinor(repayAmountStr, 2);
    if (amt === null || amt <= 0n) return null;
    const remP = BigInt(selectedContract.outstandingPrincipalMinor);
    const remM = BigInt(selectedContract.outstandingDeferredMarginMinor);
    const remW = BigInt(selectedContract.outstandingTawidhMinor);
    const totalRem = remP + remM + remW;
    const overpayment = amt > totalRem ? amt - totalRem : 0n;
    return {
      amt,
      totalRem,
      overpayment,
      willClose: amt >= totalRem && totalRem > 0n,
    };
  }, [selectedContract, repayAmountStr]);

  // Live Early Settlement Ibra preview (exact BigInt)
  const ibraPreview = useMemo(() => {
    if (!selectedContract) return null;
    const rebate = parseSafeDecimalMinor(ibraRebateStr || "0.00", 2);
    if (rebate === null) return null;
    const remP = BigInt(selectedContract.outstandingPrincipalMinor);
    const remM = BigInt(selectedContract.outstandingDeferredMarginMinor);
    const unaccrued = BigInt(selectedContract.unaccruedMarginMinor);
    const remW = BigInt(selectedContract.outstandingTawidhMinor);
    const cap = unaccrued < remM ? unaccrued : remM;
    const exceedsCap = rebate > cap;
    const recognizedFinal = !exceedsCap ? unaccrued - rebate : 0n;
    const netMarginPayable = !exceedsCap ? remM - rebate : 0n;
    const netPayoff = !exceedsCap ? remP + netMarginPayable + remW : 0n;
    return {
      rebate,
      cap,
      exceedsCap,
      recognizedFinal,
      netMarginPayable,
      netPayoff,
    };
  }, [selectedContract, ibraRebateStr]);

  // Latest eligible non-reversed financial tx (strict LIFO target)
  const latestEligibleLifoTxId = useMemo(() => {
    const found = selectedTransactions.find(
      (t) =>
        (t.txType === "REPAYMENT" || t.txType === "EARLY_SETTLEMENT_IBRA") &&
        !t.reversed
    );
    return found?.txId ?? null;
  }, [selectedTransactions]);

  function handleRepayMurabaha(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await repayMurabahaContractAction({
        contractId: selectedContract.contractId,
        amountStr: repayAmountStr,
        paymentType: repayPaymentType,
        sourceAccountId:
          repayPaymentType === "DEPOSIT_AUTO"
            ? effectiveRepayAccountId
            : undefined,
        tellerSessionId:
          repayPaymentType === "TELLER" ? effectiveRepayTellerId : undefined,
        note: repayNote,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        setFeedback({
          tone: "success",
          message: `Repayment ${res.data.txId ?? ""} posted (JE ${res.data.journalEntryId ?? ""}): Principal ${fmtAsset(res.data.allocatedPrincipalMinor, "USD")}, Margin ${fmtAsset(res.data.allocatedMarginMinor, "USD")}, Ta'widh ${fmtAsset(res.data.allocatedTawidhMinor, "USD")}, Overpayment Suspense ${fmtAsset(res.data.overpaymentSuspenseMinor, "USD")}. Status → ${res.data.contractStatus ?? "ACTIVE"}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleEarlySettleIbra(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await earlySettleMurabahaAction({
        contractId: selectedContract.contractId,
        ibraRebateStr,
        paymentType: ibraPaymentType,
        sourceAccountId:
          ibraPaymentType === "DEPOSIT_AUTO"
            ? effectiveIbraAccountId
            : undefined,
        tellerSessionId:
          ibraPaymentType === "TELLER" ? effectiveIbraTellerId : undefined,
        note: ibraNote,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        setFeedback({
          tone: "success",
          message: `Early Settlement (${res.data.txId ?? ""}) closed contract as CLOSED_EARLY_IBRA (JE ${res.data.journalEntryId ?? ""}): Ibra Cancelled ${fmtAsset(res.data.ibraRebateMinor, "USD")}, Final Margin Recognized ${fmtAsset(res.data.recognizedFinalMarginMinor, "USD")}, Net Payoff ${fmtAsset(res.data.netPayoffMinor, "USD")}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleReverseTx(targetTxId: string) {
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await reverseMurabahaTxAction({
        contractId: selectedContract.contractId,
        targetTxId,
        reason: reversalReason,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `LIFO reversal staged for 4-eyes Maker-Checker approval (Command ${res.data.commandId}; Amount >= $5,000.00 threshold).`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `LIFO Reversal ${res.data.reversalTxId ?? ""} posted (Mirror JE ${res.data.mirrorJournalEntryId ?? ""}). Contract restored to ${res.data.contractStatus ?? "ACTIVE"}.`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  // Step 08C: Effective sub-ledger pickers for Overdue & Recovery
  const effectiveOverdueAccountId = useMemo(() => {
    if (data.depositAccounts.some((a) => a.accountId === overdueAccountId)) {
      return overdueAccountId;
    }
    return data.depositAccounts[0]?.accountId ?? "";
  }, [data.depositAccounts, overdueAccountId]);

  const effectiveOverdueTellerId = useMemo(() => {
    if (
      data.openTellerSessions.some(
        (s) => s.sessionId === overdueTellerSessionId
      )
    ) {
      return overdueTellerSessionId;
    }
    return data.openTellerSessions[0]?.sessionId ?? "";
  }, [data.openTellerSessions, overdueTellerSessionId]);

  const effectiveRecoveryAccountId = useMemo(() => {
    if (data.depositAccounts.some((a) => a.accountId === recoveryAccountId)) {
      return recoveryAccountId;
    }
    return data.depositAccounts[0]?.accountId ?? "";
  }, [data.depositAccounts, recoveryAccountId]);

  const effectiveRecoveryTellerId = useMemo(() => {
    if (
      data.openTellerSessions.some(
        (s) => s.sessionId === recoveryTellerSessionId
      )
    ) {
      return recoveryTellerSessionId;
    }
    return data.openTellerSessions[0]?.sessionId ?? "";
  }, [data.openTellerSessions, recoveryTellerSessionId]);

  const selectedContractParty = useMemo(() => {
    if (!selectedContract) return null;
    return (
      data.activeCustomers.find(
        (c) => c.partyId === selectedContract.partyId
      ) ?? null
    );
  }, [data.activeCustomers, selectedContract]);

  const selectedOverdueEvents = useMemo(
    () =>
      data.overdueEvents.filter(
        (ev) => !effectiveContractId || ev.contractId === effectiveContractId
      ),
    [data.overdueEvents, effectiveContractId]
  );

  function handleAccrueMargin(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await accrueMurabahaMarginAction({
        contractId: selectedContract.contractId,
        accrueNextUnaccrued,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        const delta = BigInt(res.data.accruedDeltaMinor || "0");
        if (delta === 0n) {
          setFeedback({
            tone: "success",
            message: `Idempotent no-op: no eligible unaccrued installments on ${selectedContract.contractNumber} as of ${data.businessDate}.`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Accrued ${fmtAsset(res.data.accruedDeltaMinor, "USD")} across ${res.data.installmentsAccrued ?? 0} installment(s) on ${selectedContract.contractNumber} (DR Unearned Margin / CR Recognized Margin Income; JE ${res.data.journalEntryId ?? ""}).`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleApplyOverdue(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await applyMurabahaOverdueAction({
        contractId: selectedContract.contractId,
        policyMode: overduePolicyMode,
        amountStr: overdueAmountStr,
        paymentType: overduePaymentType,
        sourceAccountId:
          overduePaymentType === "DEPOSIT_AUTO"
            ? effectiveOverdueAccountId
            : undefined,
        tellerSessionId:
          overduePaymentType === "TELLER"
            ? effectiveOverdueTellerId
            : undefined,
        solvencyVerified: tazirSolvencyVerified,
        actualCostEvidenceRef:
          overduePolicyMode === "TAWIDH_RECOVERY"
            ? tawidhEvidenceRef
            : undefined,
        verifiedDirectCostStr:
          overduePolicyMode === "TAWIDH_RECOVERY"
            ? tawidhDirectCostStr
            : undefined,
        collectImmediately:
          overduePolicyMode === "TAWIDH_RECOVERY"
            ? tawidhCollectImmediately
            : true,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        setFeedback({
          tone: "success",
          message: `Overdue ${res.data.policyMode ?? overduePolicyMode} (${res.data.eventId ?? ""}) posted for ${fmtAsset(res.data.amountMinor, "USD")} -> Credit GL ${res.data.creditGlCode ?? ""} (JE ${res.data.journalEntryId ?? ""}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleProvisionPar() {
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await provisionMurabahaParAction({
        contractId: selectedContract.contractId,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        const delta = BigInt(res.data.deltaMinor || "0");
        const deltaLabel =
          delta === 0n
            ? "No GL delta required (idempotent)"
            : delta > 0n
              ? `Top-up +${fmtAsset(delta, "USD")} (JE ${res.data.journalEntryId ?? ""})`
              : `Release -${fmtAsset(-delta, "USD")} (JE ${res.data.journalEntryId ?? ""})`;
        setFeedback({
          tone: "success",
          message: `PAR Evaluation complete on ${selectedContract.contractNumber}: ${res.data.daysPastDue ?? 0} DPD -> ${res.data.parBucket ?? "CURRENT"} (${res.data.rateBps ?? 0} bps), Target Allowance ${fmtAsset(res.data.targetAllowanceMinor, "USD")}. ${deltaLabel}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleReschedule(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    const count = Number.parseInt(reschedCount, 10);
    startTransition(async () => {
      const res = await rescheduleMurabahaAction({
        contractId: selectedContract.contractId,
        newInstallmentCount: Number.isNaN(count) ? 0 : count,
        newFirstDueDate: reschedFirstDueDate,
        reason: reschedReason,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `Zero-Riba Reschedule staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId}). Switch to CHECKER and approve in Governance & COB.`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Zero-Riba Reschedule #${res.data.rescheduleCount ?? 1} completed: ${res.data.supersededCount ?? 0} installment(s) superseded -> ${count} new installments preserving exact remaining Principal ${fmtAsset(res.data.remainingPrincipalMinor, "USD")} + Margin ${fmtAsset(res.data.remainingMarginMinor, "USD")} (Zero GL entry).`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleWriteOff(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await writeOffMurabahaAction({
        contractId: selectedContract.contractId,
        reason: writeOffReason,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `Murabaha Write-Off staged for mandatory 4-eyes Checker approval (Command ${res.data.commandId}). Switch to CHECKER and approve in Governance & COB.`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Contract ${selectedContract.contractNumber} WRITTEN_OFF (JE ${res.data.journalEntryId ?? ""}): Principal ${fmtAsset(res.data.writtenOffPrincipalMinor, "USD")} (Allowance Used ${fmtAsset(res.data.allowanceUsedMinor, "USD")} + Shortfall Expense ${fmtAsset(res.data.shortfallExpenseMinor, "USD")}).`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleRecoverWriteOff(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContract) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await recoverWriteOffMurabahaAction({
        contractId: selectedContract.contractId,
        recoveryAmountStr,
        paymentType: recoveryPaymentType,
        sourceAccountId:
          recoveryPaymentType === "DEPOSIT_AUTO"
            ? effectiveRecoveryAccountId
            : undefined,
        tellerSessionId:
          recoveryPaymentType === "TELLER"
            ? effectiveRecoveryTellerId
            : undefined,
        note: recoveryNote,
      });
      if (res.ok) {
        await refreshData(selectedContract.contractId);
        setFeedback({
          tone: "success",
          message: `Post-Write-Off Recovery ${res.data.txId ?? ""} posted for ${fmtAsset(res.data.recoveryAmountMinor, "USD")} (JE ${res.data.journalEntryId ?? ""}). Cumulative Recovered ${fmtAsset(res.data.totalRecoveredPrincipalMinor, "USD")} · Status -> ${res.data.contractStatus ?? "WRITTEN_OFF"}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  const cb = data.controlBalances;
  const lb = data.lifecycleBalances;
  const activeContractsCount = data.contracts.filter(
    (c) => c.status === "ACTIVE"
  ).length;

  return (
    <div className="mx-auto max-w-7xl space-y-6 pb-12">
      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
        className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
      >
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wider text-emerald-700 uppercase">
            <Scale className="h-4 w-4" />
            <span>ISLAMIC FINANCING · AAOIFI FAS 2 / FAS 28</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            Contracts Workbench (Murabaha &amp; Salam)
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Verified bank-owned inventory Qabd lock, zero-float BigInt schedules,
            and deferred margin recognition.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-700">
            Office: <strong className="text-slate-900">{data.officeId}</strong>{" "}
            · Biz Date:{" "}
            <strong className="text-slate-900">{data.businessDate}</strong>
          </span>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(() => void refreshData())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      </motion.div>

      {/* Live Murabaha Control GL Balances (Dynamically Resolved from MRB-RETAIL-01) */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Owned Inventory ({cb.inventoryGlCode || "1410"})</span>
            <Package className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="mrb-gl-1410"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(cb.inventoryMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            {data.inventoryLots.filter((l) => l.status === "AVAILABLE").length}{" "}
            available lot(s) in {data.officeId}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              Principal Receivable ({cb.receivableControlGlCode || "1210"})
            </span>
            <FileSpreadsheet className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="mrb-gl-1210"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(cb.receivableControlMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            {activeContractsCount} active Murabaha contract(s)
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              Deferred Margin Recv ({cb.deferredMarginRecvGlCode || "1215"})
            </span>
            <Calendar className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="mrb-gl-1215"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(cb.deferredMarginRecvMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Overpay Susp ({data.overpaymentSuspenseGlCode || "2140"}):{" "}
            <strong
              data-testid="mrb-gl-2140"
              className={
                BigInt(data.overpaymentSuspenseMinor || "0") > 0n
                  ? "text-amber-800"
                  : "text-slate-700"
              }
            >
              {fmtAsset(data.overpaymentSuspenseMinor, "USD")}
            </strong>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              Unearned Margin ({cb.unearnedMarginGlCode || "2310"})
            </span>
            <ShieldCheck className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="mrb-gl-2310"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(cb.unearnedMarginMinor, "USD")}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            Recognized ({cb.recognizedMarginGlCode || "4110"}):{" "}
            <strong data-testid="mrb-gl-4110" className="text-emerald-800">
              {fmtAsset(cb.recognizedMarginMinor, "USD")}
            </strong>
          </div>
        </div>
      </div>

      {/* Shariah Compliance & Qabd Invariant Strip */}
      <div
        data-testid="mrb-shariah-banner"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-950"
      >
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-700" />
          <span className="font-semibold">
            MRB-RETAIL-01 Shariah Controls Active:
          </span>
          <span className="font-mono">
            Regime={data.murabahaAccountingRegime} · Day-0 Income=FORBIDDEN ·
            Qabd Owned Inventory Lock=ENFORCED
          </span>
        </div>
        <span className="rounded border border-emerald-300 bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-800">
          4-EYES THRESHOLD: $25,000.00
        </span>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          data-testid="contracts-feedback"
          role="status"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
            feedback.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-950"
              : "border-rose-200 bg-rose-50 text-rose-950"
          }`}
        >
          {feedback.tone === "success" ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
          )}
          <div className="min-w-0 flex-1 break-words font-mono text-xs leading-relaxed">
            {feedback.code && (
              <strong className="mr-1.5">[{feedback.code}]</strong>
            )}
            <span>{feedback.message}</span>
          </div>
        </div>
      )}

      {/* Workbench Tab Switcher (Extensible via @SLOT:CONTRACTS_TABS) */}
      <div className="flex flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-white p-1.5">
        <button
          id="tab-murabaha-origination"
          type="button"
          onClick={() => setActiveTab("murabaha_origination")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_origination"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <Scale className="h-3.5 w-3.5" />
          <span>Murabaha Origination &amp; Schedule</span>
        </button>

        <button
          id="tab-murabaha-repayment"
          type="button"
          onClick={() => setActiveTab("murabaha_repayment")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_repayment"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <ArrowDownUp className="h-3.5 w-3.5" />
          <span>Repayment Waterfall</span>
        </button>

        <button
          id="tab-murabaha-ibra-reversal"
          type="button"
          onClick={() => setActiveTab("murabaha_ibra_reversal")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_ibra_reversal"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Early Settlement (Ibra) &amp; LIFO Reversal</span>
        </button>

        <button
          id="tab-murabaha-accruals-overdue"
          type="button"
          onClick={() => setActiveTab("murabaha_accruals_overdue")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_accruals_overdue"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <Clock className="h-3.5 w-3.5" />
          <span>Accruals &amp; Ta&apos;zir / Ta&apos;widh</span>
        </button>

        <button
          id="tab-murabaha-par-recovery"
          type="button"
          onClick={() => setActiveTab("murabaha_par_recovery")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_par_recovery"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <TrendingDown className="h-3.5 w-3.5" />
          <span>PAR, Reschedule &amp; Write-Off</span>
        </button>

        <button
          id="tab-murabaha-portfolio"
          type="button"
          onClick={() => setActiveTab("murabaha_portfolio")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "murabaha_portfolio"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <ClipboardCheck className="h-3.5 w-3.5" />
          <span>Contracts Register ({data.contracts.length})</span>
        </button>

        <button
          id="tab-salam-advance-delivery"
          type="button"
          onClick={() => setActiveTab("salam_advance_delivery")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "salam_advance_delivery"
              ? "bg-teal-800 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <Sprout className="h-3.5 w-3.5" />
          <span>Salam Advance &amp; Delivery ({data.salamContracts.length})</span>
        </button>

        <button
          id="tab-salam-lifecycle"
          type="button"
          onClick={() => setActiveTab("salam_lifecycle")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
            activeTab === "salam_lifecycle"
              ? "bg-teal-800 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <Store className="h-3.5 w-3.5" />
          <span>Salam Spot Sale &amp; Default ({data.salamSpotSales.length})</span>
        </button>

        {/* @SLOT:CONTRACTS_TABS */}
      </div>

      {/* TAB 1: MURABAHA ORIGINATION & SCHEDULE VIEWER */}
      {activeTab === "murabaha_origination" && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Origination Form */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Execute Murabaha Contract
                </h2>
                <p className="text-xs text-slate-500">
                  Consumes verified Qabd inventory &amp; posts 4-leg deferred
                  margin entry
                </p>
              </div>
              <span className="font-mono text-[11px] font-semibold text-slate-400">
                MRB:EXECUTE
              </span>
            </div>

            <form onSubmit={handleExecuteMurabaha} className="mt-4 space-y-3.5">
              <div>
                <label
                  htmlFor="input-mrb-party"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Active Customer (KYC Verified)
                </label>
                {data.activeCustomers.length > 0 ? (
                  <select
                    id="input-mrb-party"
                    value={partyId}
                    onChange={(e) => setPartyId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {data.activeCustomers.map((c) => (
                      <option key={c.partyId} value={c.partyId}>
                        {c.partyId} — {c.legalName} ({c.solvencyStatus})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="input-mrb-party"
                    type="text"
                    value={partyId}
                    onChange={(e) => setPartyId(e.target.value)}
                    placeholder="CUST-001"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                  />
                )}
              </div>

              <div>
                <label
                  htmlFor="input-mrb-lot"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Bank-Owned Inventory Lot (Qabd Required)
                </label>
                {data.inventoryLots.length > 0 ? (
                  <select
                    id="input-mrb-lot"
                    value={effectiveLotId}
                    onChange={(e) => setLotId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {data.inventoryLots.map((l) => {
                      const avail =
                        BigInt(l.ownedQtyMinor) - BigInt(l.reservedQtyMinor);
                      return (
                        <option key={l.lotId} value={l.lotId}>
                          {l.sku} · {l.batchId} ({fmtAsset(avail, "SPEC_UNIT")}{" "}
                          avail · Cost {fmtAsset(l.totalCostMinor, "USD")} ·{" "}
                          {l.status})
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    id="input-mrb-lot"
                    type="text"
                    value={lotId}
                    onChange={(e) => setLotId(e.target.value)}
                    placeholder="No owned lots — receive goods in Procurement first"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                  />
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="input-mrb-qty"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Quantity (SPEC_UNIT)
                  </label>
                  <input
                    id="input-mrb-qty"
                    type="text"
                    value={qtyStr}
                    onChange={(e) => setQtyStr(e.target.value)}
                    placeholder="2.000"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="input-mrb-margin"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Agreed Markup (USD)
                  </label>
                  <input
                    id="input-mrb-margin"
                    type="text"
                    value={marginStr}
                    onChange={(e) => setMarginStr(e.target.value)}
                    placeholder="150.00"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="input-mrb-installments"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Installments (1–360)
                  </label>
                  <input
                    id="input-mrb-installments"
                    type="number"
                    min={1}
                    max={360}
                    value={installmentCount}
                    onChange={(e) => setInstallmentCount(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="input-mrb-first-due"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    First Due Date
                  </label>
                  <input
                    id="input-mrb-first-due"
                    type="date"
                    value={firstDueDate}
                    onChange={(e) => setFirstDueDate(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="input-mrb-note"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Contract Memo
                </label>
                <input
                  id="input-mrb-note"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              {/* Exact BigInt Pre-Flight Summary */}
              {originationPreview && (
                <div
                  className={`rounded-lg border p-3 font-mono text-xs ${
                    originationPreview.insufficientInventory
                      ? "border-rose-200 bg-rose-50 text-rose-900"
                      : "border-slate-200 bg-slate-50 text-slate-800"
                  }`}
                >
                  {originationPreview.insufficientInventory ? (
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700" />
                      <div>
                        <div className="font-bold">
                          Qabd Guard Warning: Requested qty exceeds available
                          owned inventory ({fmtAsset(originationPreview.availQty, "SPEC_UNIT")}).
                        </div>
                        <div className="mt-0.5 text-[11px]">
                          Server will reject with INSUFFICIENT_OWNED_INVENTORY
                          before any ledger write.
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex justify-between">
                        <span className="text-slate-500">
                          Cost Principal (C):
                        </span>
                        <strong className="tabular-nums">
                          {fmtAsset(originationPreview.costMinor, "USD")}
                        </strong>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500">
                          Deferred Markup (M):
                        </span>
                        <strong className="tabular-nums">
                          {fmtAsset(originationPreview.marginMinor, "USD")}
                        </strong>
                      </div>
                      <div className="flex justify-between border-t border-slate-200 pt-1">
                        <span className="font-semibold text-slate-700">
                          Total Sale Price (S = C + M):
                        </span>
                        <strong className="text-emerald-800 tabular-nums">
                          {fmtAsset(originationPreview.saleMinor, "USD")}
                        </strong>
                      </div>
                      {(originationPreview.finalPrincipalRem > 0n ||
                        originationPreview.finalMarginRem > 0n) && (
                        <div className="pt-0.5 text-[11px] text-slate-600">
                          Final installment absorbs exact remainder: +
                          {originationPreview.finalPrincipalRem.toString()}¢
                          principal, +
                          {originationPreview.finalMarginRem.toString()}¢ margin.
                        </div>
                      )}
                      {originationPreview.requiresChecker && (
                        <div className="pt-0.5 text-[11px] font-bold text-amber-800">
                          &gt;= $25,000.00 — Will stage for Checker 4-eyes
                          approval.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <button
                id="btn-execute-murabaha"
                type="submit"
                disabled={isPending}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <Scale className="h-3.5 w-3.5" />
                <span>
                  {isPending
                    ? "Executing Origination..."
                    : "Dispatch MURABAHA_CONTRACT:EXECUTE"}
                </span>
              </button>
            </form>
          </div>

          {/* Right: Contract Schedule Viewer */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Deterministic BigInt Amortization Schedule
                </h2>
                <p className="text-xs text-slate-500">
                  Euclidean integer division with exact final-installment
                  remainder conservation
                </p>
              </div>
              {data.contracts.length > 0 && (
                <select
                  aria-label="Select Murabaha contract schedule"
                  id="select-schedule-contract"
                  value={effectiveContractId}
                  onChange={(e) => setSelectedContractId(e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                >
                  {data.contracts.map((c) => (
                    <option key={c.contractId} value={c.contractId}>
                      {c.contractNumber} · {c.partyId} ({c.skuId})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {selectedContract ? (
              <div className="mt-4 space-y-4">
                {/* Contract Header Strip */}
                <div
                  data-testid="selected-contract-summary"
                  className="grid grid-cols-2 gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3 font-mono text-xs sm:grid-cols-4"
                >
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      Contract
                    </div>
                    <div className="font-bold text-slate-900">
                      {selectedContract.contractNumber}
                    </div>
                    <div className="text-[11px] text-slate-600">
                      {selectedContract.partyId} · {selectedContract.skuId}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      Cost Principal (C)
                    </div>
                    <div className="font-bold text-slate-900 tabular-nums">
                      {fmtAsset(selectedContract.costPriceMinor, "USD")}
                    </div>
                    <div className="text-[11px] text-slate-600">
                      Qty: {fmtAsset(selectedContract.qtyMinor, "SPEC_UNIT")}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      Markup (M) / Total (S)
                    </div>
                    <div className="font-bold text-emerald-800 tabular-nums">
                      {fmtAsset(selectedContract.marginMinor, "USD")} /{" "}
                      {fmtAsset(selectedContract.totalSalePriceMinor, "USD")}
                    </div>
                    <div className="text-[11px] text-slate-600">
                      JE: {selectedContract.originationJournalEntryId}
                    </div>
                  </div>
                  <div className="flex flex-col items-start justify-between sm:items-end">
                    <span
                      className={`inline-block rounded border px-2 py-0.5 text-[10px] font-bold ${contractStatusStyle(
                        selectedContract.status
                      )}`}
                    >
                      {selectedContract.status}
                    </span>
                    <div className="text-[11px] text-slate-600">
                      Mat: {selectedContract.maturityDate}
                    </div>
                  </div>
                </div>

                {/* Installment Table */}
                <div className="overflow-x-auto rounded-lg border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11px] text-slate-500 uppercase">
                      <tr>
                        <th className="px-3 py-2.5">#</th>
                        <th className="px-3 py-2.5">Due Date</th>
                        <th className="px-3 py-2.5 text-right">Principal</th>
                        <th className="px-3 py-2.5 text-right">Margin</th>
                        <th className="px-3 py-2.5 text-right">Total Due</th>
                        <th className="px-3 py-2.5 text-right">Remaining</th>
                        <th className="px-3 py-2.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono">
                      {selectedInstallments.map((inst) => {
                        const remP =
                          BigInt(inst.principalDueMinor) -
                          BigInt(inst.paidPrincipalMinor) -
                          BigInt(inst.writtenOffPrincipalMinor);
                        const remM =
                          BigInt(inst.marginDueMinor) -
                          BigInt(inst.paidMarginMinor) -
                          BigInt(inst.waivedIbraMarginMinor) -
                          BigInt(inst.writtenOffMarginMinor);
                        const remTotal =
                          (remP > 0n ? remP : 0n) + (remM > 0n ? remM : 0n);
                        return (
                          <tr
                            key={inst.installmentId}
                            data-testid={`inst-row-${inst.seq}`}
                            className="hover:bg-slate-50/70"
                          >
                            <td className="px-3 py-2.5 font-bold text-slate-900">
                              {inst.seq}
                            </td>
                            <td className="px-3 py-2.5 text-slate-700">
                              {inst.dueDate}
                            </td>
                            <td
                              data-testid={`inst-principal-${inst.seq}`}
                              className="px-3 py-2.5 text-right text-slate-900 tabular-nums"
                            >
                              {fmtAsset(inst.principalDueMinor, "USD")}
                            </td>
                            <td
                              data-testid={`inst-margin-${inst.seq}`}
                              className="px-3 py-2.5 text-right text-emerald-800 tabular-nums"
                            >
                              {fmtAsset(inst.marginDueMinor, "USD")}
                            </td>
                            <td
                              data-testid={`inst-total-${inst.seq}`}
                              className="px-3 py-2.5 text-right font-bold text-slate-900 tabular-nums"
                            >
                              {fmtAsset(inst.totalDueMinor, "USD")}
                            </td>
                            <td
                              data-testid={`inst-remaining-${inst.seq}`}
                              className="px-3 py-2.5 text-right text-slate-700 tabular-nums"
                            >
                              {fmtAsset(remTotal, "USD")}
                            </td>
                            <td className="px-3 py-2.5">
                              <span
                                data-testid={`inst-status-${inst.seq}`}
                                className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold ${installmentStatusStyle(
                                  inst.status
                                )}`}
                              >
                                {inst.status}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="border-t border-slate-200 bg-emerald-50/60 font-mono text-xs font-bold text-slate-900">
                      <tr data-testid="schedule-conservation-row">
                        <td className="px-3 py-2.5" colSpan={2}>
                          EXACT BIGINT SUM (ZERO DRIFT)
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {fmtAsset(selectedScheduleSums.sumP, "USD")}
                        </td>
                        <td className="px-3 py-2.5 text-right text-emerald-800 tabular-nums">
                          {fmtAsset(selectedScheduleSums.sumM, "USD")}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {fmtAsset(selectedScheduleSums.sumT, "USD")}
                        </td>
                        <td className="px-3 py-2.5 text-right text-slate-700 tabular-nums">
                          {fmtAsset(
                            BigInt(selectedContract.outstandingPrincipalMinor) +
                              BigInt(
                                selectedContract.outstandingDeferredMarginMinor
                              ),
                            "USD"
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-[10px] text-emerald-800">
                          CONSERVED
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            ) : (
              <div className="mt-6 rounded-lg border border-dashed border-slate-200 p-8 text-center text-xs text-slate-500">
                No Murabaha contracts originated yet in {data.officeId}. Execute
                a contract from verified bank-owned inventory to generate a
                deterministic BigInt installment schedule.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: CONTRACTS REGISTER & TRANSACTIONS LEDGER */}
      {activeTab === "murabaha_portfolio" && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-100 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Murabaha Financing Contracts ({data.contracts.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11px] text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-2.5">Contract</th>
                    <th className="px-4 py-2.5">Customer &amp; Asset</th>
                    <th className="px-4 py-2.5 text-right">Cost (C)</th>
                    <th className="px-4 py-2.5 text-right">Markup (M)</th>
                    <th className="px-4 py-2.5 text-right">Out. Principal</th>
                    <th className="px-4 py-2.5 text-right">Unaccrued (2310)</th>
                    <th className="px-4 py-2.5">Status / PAR</th>
                    <th className="px-4 py-2.5 text-right">Schedule</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {data.contracts.length === 0 ? (
                    <tr>
                      <td
                        colSpan={8}
                        className="px-4 py-8 text-center font-sans text-slate-500"
                      >
                        No Murabaha contracts recorded yet.
                      </td>
                    </tr>
                  ) : (
                    data.contracts.map((c) => (
                      <tr
                        key={c.contractId}
                        data-testid={`contract-row-${c.contractId}`}
                        className="hover:bg-slate-50/70"
                      >
                        <td className="px-4 py-3">
                          <div className="font-bold text-slate-900">
                            {c.contractNumber}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {c.originationBusinessDate} → {c.maturityDate}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900">
                            {c.partyId}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {c.skuId} · {fmtAsset(c.qtyMinor, "SPEC_UNIT")}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {fmtAsset(c.costPriceMinor, "USD")}
                        </td>
                        <td className="px-4 py-3 text-right text-emerald-800 tabular-nums">
                          {fmtAsset(c.marginMinor, "USD")}
                        </td>
                        <td className="px-4 py-3 text-right font-bold tabular-nums">
                          {fmtAsset(c.outstandingPrincipalMinor, "USD")}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {fmtAsset(c.unaccruedMarginMinor, "USD")}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-block rounded border px-2 py-0.5 text-[10px] font-bold ${contractStatusStyle(
                              c.status
                            )}`}
                          >
                            {c.status}
                          </span>
                          <div className="mt-0.5 text-[10px] text-slate-500">
                            {c.parBucket} ({c.daysPastDue} DPD)
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedContractId(c.contractId);
                              setActiveTab("murabaha_origination");
                            }}
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                          >
                            View ({c.installmentCount})
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Contract Transactions Log */}
          <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
            <div className="border-b border-slate-100 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Murabaha Contract Event Log ({selectedTransactions.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11px] text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-2.5">Seq / Tx ID</th>
                    <th className="px-4 py-2.5">Type</th>
                    <th className="px-4 py-2.5 text-right">Total</th>
                    <th className="px-4 py-2.5 text-right">Principal</th>
                    <th className="px-4 py-2.5 text-right">Margin</th>
                    <th className="px-4 py-2.5">Journal Entry</th>
                    <th className="px-4 py-2.5">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {selectedTransactions.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-6 text-center font-sans text-slate-500"
                      >
                        Select a contract to inspect its chronological event
                        log.
                      </td>
                    </tr>
                  ) : (
                    selectedTransactions.map((tx) => (
                      <tr key={tx.txId} className="hover:bg-slate-50/70">
                        <td className="px-4 py-2.5 font-bold text-slate-900">
                          #{tx.seqNo} · {tx.txId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">
                          {tx.txType}
                        </td>
                        <td className="px-4 py-2.5 text-right font-bold tabular-nums">
                          {fmtAsset(tx.totalAmountMinor, "USD")}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">
                          {fmtAsset(tx.principalPortionMinor, "USD")}
                        </td>
                        <td className="px-4 py-2.5 text-right text-emerald-800 tabular-nums">
                          {fmtAsset(tx.marginPortionMinor, "USD")}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600">
                          {tx.journalEntryId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600">
                          {tx.businessDate}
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

      {/* TAB 3: REPAYMENT WATERFALL & OVERPAYMENT SUSPENSE (STEP 08B) */}
      {activeTab === "murabaha_repayment" && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Repayment Form */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Post Murabaha Repayment
                </h2>
                <p className="text-xs text-slate-500">
                  Waterfall: Ta&apos;widh → Overdue P/M → Current P/M → Suspense
                  (2140)
                </p>
              </div>
              <span className="shrink-0 font-mono text-[11px] font-semibold text-slate-400">
                MRB:REPAY
              </span>
            </div>

            {data.contracts.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                Originate a Murabaha contract first to collect repayments.
              </div>
            ) : (
              <form onSubmit={handleRepayMurabaha} className="mt-4 space-y-3.5">
                <div>
                  <label
                    htmlFor="select-repay-contract"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Target Murabaha Contract
                  </label>
                  <select
                    id="select-repay-contract"
                    value={effectiveContractId}
                    onChange={(e) => setSelectedContractId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {data.contracts.map((c) => (
                      <option key={c.contractId} value={c.contractId}>
                        {c.contractNumber} · {c.partyId} · {c.status} (Rem{" "}
                        {fmtAsset(
                          BigInt(c.outstandingPrincipalMinor) +
                            BigInt(c.outstandingDeferredMarginMinor) +
                            BigInt(c.outstandingTawidhMinor),
                          "USD"
                        )}
                        )
                      </option>
                    ))}
                  </select>
                </div>

                {selectedContract && (
                  <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px]">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Rem Principal
                      </div>
                      <div className="font-bold text-slate-900 tabular-nums">
                        {fmtAsset(
                          selectedContract.outstandingPrincipalMinor,
                          "USD"
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Rem Margin
                      </div>
                      <div className="font-bold text-emerald-800 tabular-nums">
                        {fmtAsset(
                          selectedContract.outstandingDeferredMarginMinor,
                          "USD"
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Suspense (2140)
                      </div>
                      <div
                        data-testid="repay-contract-suspense"
                        className="font-bold text-amber-800 tabular-nums"
                      >
                        {fmtAsset(
                          selectedContract.overpaymentSuspenseMinor,
                          "USD"
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="input-repay-amount"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Payment Amount (USD)
                    </label>
                    <input
                      id="input-repay-amount"
                      type="text"
                      value={repayAmountStr}
                      onChange={(e) => setRepayAmountStr(e.target.value)}
                      placeholder="200.00"
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="select-repay-channel"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Funding Channel
                    </label>
                    <select
                      id="select-repay-channel"
                      value={repayPaymentType}
                      onChange={(e) =>
                        setRepayPaymentType(
                          e.target.value as PaymentChannelOption
                        )
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    >
                      <option value="VAULT">VAULT (1110 Cash Vault)</option>
                      <option value="WIRE">WIRE (1140 Nostro Bank)</option>
                      <option value="TELLER">
                        TELLER (1120 Teller Drawer)
                      </option>
                      <option value="DEPOSIT_AUTO">
                        DEPOSIT_AUTO (2110 Customer Wadiah)
                      </option>
                    </select>
                  </div>
                </div>

                {repayPaymentType === "DEPOSIT_AUTO" && (
                  <div>
                    <label
                      htmlFor="select-repay-deposit-account"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Source USD Deposit Account
                    </label>
                    {data.depositAccounts.length > 0 ? (
                      <select
                        id="select-repay-deposit-account"
                        value={effectiveRepayAccountId}
                        onChange={(e) => setRepayAccountId(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                      >
                        {data.depositAccounts.map((a) => (
                          <option key={a.accountId} value={a.accountId}>
                            {a.accountNumber} · {a.partyId} (Avail{" "}
                            {fmtAsset(a.availableBalanceMinor, "USD")})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="select-repay-deposit-account"
                        type="text"
                        value={repayAccountId}
                        onChange={(e) => setRepayAccountId(e.target.value)}
                        placeholder="No active USD deposit accounts in office"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                      />
                    )}
                  </div>
                )}

                {repayPaymentType === "TELLER" && (
                  <div>
                    <label
                      htmlFor="select-repay-teller-session"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Open Teller Shift Session
                    </label>
                    {data.openTellerSessions.length > 0 ? (
                      <select
                        id="select-repay-teller-session"
                        value={effectiveRepayTellerId}
                        onChange={(e) =>
                          setRepayTellerSessionId(e.target.value)
                        }
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                      >
                        {data.openTellerSessions.map((s) => (
                          <option key={s.sessionId} value={s.sessionId}>
                            {s.sessionId} · {s.tellerUserId} (Drawer{" "}
                            {fmtAsset(s.expectedCashMinor, "USD")})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="select-repay-teller-session"
                        type="text"
                        value={repayTellerSessionId}
                        onChange={(e) =>
                          setRepayTellerSessionId(e.target.value)
                        }
                        placeholder="No open teller session in office"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                      />
                    )}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="input-repay-note"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Repayment Memo
                  </label>
                  <input
                    id="input-repay-note"
                    type="text"
                    value={repayNote}
                    onChange={(e) => setRepayNote(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>

                {repaymentPreview && (
                  <div
                    className={`rounded-lg border p-3 font-mono text-xs ${
                      repaymentPreview.overpayment > 0n
                        ? "border-amber-200 bg-amber-50/70 text-amber-950"
                        : "border-slate-200 bg-slate-50 text-slate-800"
                    }`}
                  >
                    <div className="flex justify-between">
                      <span className="text-slate-600">
                        Total Remaining Due:
                      </span>
                      <strong className="tabular-nums">
                        {fmtAsset(repaymentPreview.totalRem, "USD")}
                      </strong>
                    </div>
                    <div className="mt-1 flex justify-between">
                      <span className="text-slate-600">
                        Overpayment Suspense (2140):
                      </span>
                      <strong className="tabular-nums">
                        {fmtAsset(repaymentPreview.overpayment, "USD")}
                      </strong>
                    </div>
                    <div className="mt-1 border-t border-slate-200 pt-1 text-[11px]">
                      {repaymentPreview.overpayment > 0n
                        ? "Excess routes strictly to Liability GL 2140 (zero negative receivables) and closes contract as CLOSED_PAID."
                        : repaymentPreview.willClose
                          ? "Exact payoff — contract will close as CLOSED_PAID."
                          : "Partial / scheduled installment repayment — contract stays ACTIVE."}
                    </div>
                  </div>
                )}

                <button
                  id="btn-submit-repayment"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <ArrowDownUp className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Allocating Waterfall..."
                      : "Dispatch MURABAHA_CONTRACT:REPAY"}
                  </span>
                </button>
              </form>
            )}
          </div>

          {/* Right: Live Installment Waterfall Progress */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Live Installment Allocation Status
                </h2>
                <p className="text-xs text-slate-500">
                  Real-time paid vs. remaining principal &amp; margin per
                  installment
                </p>
              </div>
              {selectedContract && (
                <span
                  data-testid="repay-contract-status"
                  className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${contractStatusStyle(
                    selectedContract.status
                  )}`}
                >
                  {selectedContract.contractNumber} · {selectedContract.status}
                </span>
              )}
            </div>

            {selectedContract ? (
              <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11px] text-slate-500 uppercase">
                    <tr>
                      <th className="px-3 py-2.5">#</th>
                      <th className="px-3 py-2.5">Due Date</th>
                      <th className="px-3 py-2.5 text-right">Due (P / M)</th>
                      <th className="px-3 py-2.5 text-right">Paid (P / M)</th>
                      <th className="px-3 py-2.5 text-right">Remaining</th>
                      <th className="px-3 py-2.5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {selectedInstallments.map((inst) => {
                      const remP =
                        BigInt(inst.principalDueMinor) -
                        BigInt(inst.paidPrincipalMinor) -
                        BigInt(inst.writtenOffPrincipalMinor);
                      const remM =
                        BigInt(inst.marginDueMinor) -
                        BigInt(inst.paidMarginMinor) -
                        BigInt(inst.waivedIbraMarginMinor) -
                        BigInt(inst.writtenOffMarginMinor);
                      const remTotal =
                        (remP > 0n ? remP : 0n) + (remM > 0n ? remM : 0n);
                      return (
                        <tr
                          key={inst.installmentId}
                          data-testid={`repay-inst-row-${inst.seq}`}
                          className="hover:bg-slate-50/70"
                        >
                          <td className="px-3 py-2.5 font-bold text-slate-900">
                            {inst.seq}
                          </td>
                          <td className="px-3 py-2.5 text-slate-700">
                            {inst.dueDate}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            <div>
                              {fmtAsset(inst.principalDueMinor, "USD")}
                            </div>
                            <div className="text-[10px] text-emerald-800">
                              + {fmtAsset(inst.marginDueMinor, "USD")}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            <div className="text-slate-900">
                              {fmtAsset(inst.paidPrincipalMinor, "USD")}
                            </div>
                            <div className="text-[10px] text-emerald-700">
                              + {fmtAsset(inst.paidMarginMinor, "USD")}
                            </div>
                          </td>
                          <td
                            data-testid={`repay-inst-rem-${inst.seq}`}
                            className="px-3 py-2.5 text-right font-bold text-slate-900 tabular-nums"
                          >
                            {fmtAsset(remTotal, "USD")}
                          </td>
                          <td className="px-3 py-2.5">
                            <span
                              data-testid={`repay-inst-status-${inst.seq}`}
                              className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold ${installmentStatusStyle(
                                inst.status
                              )}`}
                            >
                              {inst.status}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="mt-4 rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                Select a contract to inspect its installment allocation status.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: EARLY SETTLEMENT (IBRA) & CHRONOLOGICAL LIFO REVERSAL (STEP 08B) */}
      {activeTab === "murabaha_ibra_reversal" && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Early Settlement (Ibra) Form */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Early Settlement &amp; Voluntary Ibra
                </h2>
                <p className="text-xs text-slate-500">
                  AAOIFI SS No. 8: DR 2310 / CR 1215 rebate + final recognition
                  to 4110
                </p>
              </div>
              <span className="shrink-0 font-mono text-[11px] font-semibold text-slate-400">
                MRB:IBRA
              </span>
            </div>

            {data.contracts.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                Originate a Murabaha contract first to run Early Settlement.
              </div>
            ) : (
              <form
                onSubmit={handleEarlySettleIbra}
                className="mt-4 space-y-3.5"
              >
                <div>
                  <label
                    htmlFor="select-ibra-contract"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Target Murabaha Contract
                  </label>
                  <select
                    id="select-ibra-contract"
                    value={effectiveContractId}
                    onChange={(e) => setSelectedContractId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    {data.contracts.map((c) => (
                      <option key={c.contractId} value={c.contractId}>
                        {c.contractNumber} · {c.partyId} · {c.status} (Unaccrued{" "}
                        {fmtAsset(c.unaccruedMarginMinor, "USD")})
                      </option>
                    ))}
                  </select>
                </div>

                {selectedContract && (
                  <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px]">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Unaccrued Margin Cap (2310)
                      </div>
                      <div className="font-bold text-emerald-800 tabular-nums">
                        {fmtAsset(selectedContract.unaccruedMarginMinor, "USD")}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Status
                      </div>
                      <div
                        data-testid="ibra-contract-status"
                        className="font-bold text-slate-900"
                      >
                        {selectedContract.status}
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="input-ibra-rebate"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Voluntary Ibra Rebate (USD)
                    </label>
                    <input
                      id="input-ibra-rebate"
                      type="text"
                      value={ibraRebateStr}
                      onChange={(e) => setIbraRebateStr(e.target.value)}
                      placeholder="50.00"
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="select-ibra-channel"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Settlement Channel
                    </label>
                    <select
                      id="select-ibra-channel"
                      value={ibraPaymentType}
                      onChange={(e) =>
                        setIbraPaymentType(
                          e.target.value as PaymentChannelOption
                        )
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    >
                      <option value="VAULT">VAULT (1110 Cash Vault)</option>
                      <option value="WIRE">WIRE (1140 Nostro Bank)</option>
                      <option value="TELLER">
                        TELLER (1120 Teller Drawer)
                      </option>
                      <option value="DEPOSIT_AUTO">
                        DEPOSIT_AUTO (2110 Customer Wadiah)
                      </option>
                    </select>
                  </div>
                </div>

                {ibraPaymentType === "DEPOSIT_AUTO" && (
                  <div>
                    <label
                      htmlFor="select-ibra-deposit-account"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Source USD Deposit Account
                    </label>
                    {data.depositAccounts.length > 0 ? (
                      <select
                        id="select-ibra-deposit-account"
                        value={effectiveIbraAccountId}
                        onChange={(e) => setIbraAccountId(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                      >
                        {data.depositAccounts.map((a) => (
                          <option key={a.accountId} value={a.accountId}>
                            {a.accountNumber} · {a.partyId} (Avail{" "}
                            {fmtAsset(a.availableBalanceMinor, "USD")})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="select-ibra-deposit-account"
                        type="text"
                        value={ibraAccountId}
                        onChange={(e) => setIbraAccountId(e.target.value)}
                        placeholder="No active USD deposit accounts in office"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                      />
                    )}
                  </div>
                )}

                {ibraPaymentType === "TELLER" && (
                  <div>
                    <label
                      htmlFor="select-ibra-teller-session"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Open Teller Shift Session
                    </label>
                    {data.openTellerSessions.length > 0 ? (
                      <select
                        id="select-ibra-teller-session"
                        value={effectiveIbraTellerId}
                        onChange={(e) => setIbraTellerSessionId(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                      >
                        {data.openTellerSessions.map((s) => (
                          <option key={s.sessionId} value={s.sessionId}>
                            {s.sessionId} · {s.tellerUserId} (Drawer{" "}
                            {fmtAsset(s.expectedCashMinor, "USD")})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="select-ibra-teller-session"
                        type="text"
                        value={ibraTellerSessionId}
                        onChange={(e) => setIbraTellerSessionId(e.target.value)}
                        placeholder="No open teller session in office"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                      />
                    )}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="input-ibra-note"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Early Settlement Memo
                  </label>
                  <input
                    id="input-ibra-note"
                    type="text"
                    value={ibraNote}
                    onChange={(e) => setIbraNote(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>

                {ibraPreview && (
                  <div
                    className={`rounded-lg border p-3 font-mono text-xs ${
                      ibraPreview.exceedsCap
                        ? "border-rose-200 bg-rose-50 text-rose-900"
                        : "border-slate-200 bg-slate-50 text-slate-800"
                    }`}
                  >
                    {ibraPreview.exceedsCap ? (
                      <div className="font-bold">
                        Exceeds unaccrued margin cap (
                        {fmtAsset(ibraPreview.cap, "USD")}). Server will reject
                        with IBRA_EXCEEDS_UNACCRUED_MARGIN.
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <div className="flex justify-between">
                          <span className="text-slate-500">
                            Ibra Cancelled (DR 2310 / CR 1215):
                          </span>
                          <strong className="tabular-nums">
                            {fmtAsset(ibraPreview.rebate, "USD")}
                          </strong>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">
                            Final Margin Recognized (DR 2310 / CR 4110):
                          </span>
                          <strong className="text-emerald-800 tabular-nums">
                            {fmtAsset(ibraPreview.recognizedFinal, "USD")}
                          </strong>
                        </div>
                        <div className="flex justify-between border-t border-slate-200 pt-1">
                          <span className="font-semibold text-slate-700">
                            Net Cash Payoff:
                          </span>
                          <strong className="text-slate-900 tabular-nums">
                            {fmtAsset(ibraPreview.netPayoff, "USD")}
                          </strong>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <button
                  id="btn-submit-early-settle"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <Gift className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Executing Early Settlement..."
                      : "Dispatch MURABAHA_CONTRACT:EARLY_SETTLE"}
                  </span>
                </button>
              </form>
            )}
          </div>

          {/* Right: Chronological LIFO Transaction Reversal */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Chronological LIFO Transaction Reversal
                </h2>
                <p className="text-xs text-slate-500">
                  Posts Mirror JE, restores installments &amp; 2140 suspense,
                  reopens CLOSED_PAID → ACTIVE (&gt;=$5,000 Checker gated)
                </p>
              </div>
              <span className="shrink-0 font-mono text-[11px] font-semibold text-slate-400">
                MRB:REVERSE_TX
              </span>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="input-reversal-reason"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Audit Reversal Reason (Mandatory)
                </label>
                <input
                  id="input-reversal-reason"
                  type="text"
                  value={reversalReason}
                  onChange={(e) => setReversalReason(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[11px] text-slate-500 uppercase">
                    <tr>
                      <th className="px-3 py-2.5">Seq / Tx</th>
                      <th className="px-3 py-2.5">Type / Channel</th>
                      <th className="px-3 py-2.5 text-right">Amount</th>
                      <th className="px-3 py-2.5 text-right">Suspense</th>
                      <th className="px-3 py-2.5">State</th>
                      <th className="px-3 py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {selectedTransactions.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-6 text-center font-sans text-slate-500"
                        >
                          No transactions recorded for this contract yet.
                        </td>
                      </tr>
                    ) : (
                      selectedTransactions.map((tx) => {
                        const isLifoTop = tx.txId === latestEligibleLifoTxId;
                        const isRepayment = tx.txType === "REPAYMENT";
                        return (
                          <tr
                            key={tx.txId}
                            data-testid={`lifo-tx-row-${tx.txId}`}
                            className="hover:bg-slate-50/70"
                          >
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <div className="font-bold text-slate-900">
                                #{tx.seqNo} · {tx.txId}
                              </div>
                              <div className="text-[10px] text-slate-500">
                                JE: {tx.journalEntryId}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <div className="font-semibold text-slate-800">
                                {tx.txType}
                              </div>
                              <div className="text-[10px] text-slate-500">
                                {tx.paymentType ?? "—"} · {tx.businessDate}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right font-bold whitespace-nowrap text-slate-900 tabular-nums">
                              {fmtAsset(tx.totalAmountMinor, "USD")}
                            </td>
                            <td className="px-3 py-2.5 text-right whitespace-nowrap text-amber-800 tabular-nums">
                              {fmtAsset(
                                tx.overpaymentSuspenseDeltaMinor,
                                "USD"
                              )}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              {tx.reversed ? (
                                <span className="inline-block rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">
                                  REVERSED
                                </span>
                              ) : isLifoTop && isRepayment ? (
                                <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                                  LIFO TOP
                                </span>
                              ) : tx.txType === "REVERSAL" ? (
                                <span className="inline-block rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                                  MIRROR
                                </span>
                              ) : (
                                <span className="inline-block rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                  POSTED
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right whitespace-nowrap">
                              {isRepayment && (
                                <button
                                  id={`btn-lifo-reverse-${tx.txId}`}
                                  data-testid={`btn-lifo-reverse-seq-${tx.seqNo}`}
                                  type="button"
                                  disabled={isPending}
                                  onClick={() => handleReverseTx(tx.txId)}
                                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-sans text-[11px] font-semibold whitespace-nowrap disabled:opacity-50 ${
                                    isLifoTop && !tx.reversed
                                      ? "border-rose-300 bg-rose-600 text-white hover:bg-rose-700"
                                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                                  }`}
                                >
                                  <RotateCcw className="h-3 w-3 shrink-0" />
                                  <span>LIFO Reverse</span>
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
          </div>
        </div>
      )}

      {/* TAB 5: PERIODIC MARGIN ACCRUALS & SOLVENCY-GATED TA'ZIR / TA'WIDH (STEP 08C) */}
      {activeTab === "murabaha_accruals_overdue" && (
        <div className="space-y-6">
          {/* Overdue & Charity GL Telemetry Strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>
                  Charity / Ta&apos;zir Pool ({cb.charityTazirGlCode || "2410"})
                </span>
                <HeartHandshake className="h-4 w-4 text-emerald-700" />
              </div>
              <div
                data-testid="mrb-gl-2410"
                className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums"
              >
                {fmtAsset(cb.charityTazirMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-emerald-800">
                Strict LIABILITY segregation · Zero 4xxx Income
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>
                  Ta&apos;widh Receivable ({lb.tawidhReceivableGlCode || "1240"})
                </span>
                <FileWarning className="h-4 w-4 text-amber-700" />
              </div>
              <div
                data-testid="mrb-gl-1240"
                className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums"
              >
                {fmtAsset(lb.tawidhReceivableMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Verified direct-cost receivable
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                <span>
                  Ta&apos;widh Recovery Income (
                  {lb.tawidhRecoveryIncomeGlCode || "4230"})
                </span>
                <ShieldCheck className="h-4 w-4 text-sky-700" />
              </div>
              <div
                data-testid="mrb-gl-4230"
                className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums"
              >
                {fmtAsset(lb.tawidhRecoveryIncomeMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Evidence-capped actual cost recovery
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Left: Periodic Margin Accrual Panel */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Periodic Margin Accrual
                  </h2>
                  <p className="text-xs text-slate-500">
                    Recognizes earned deferred margin (DR{" "}
                    {cb.unearnedMarginGlCode || "2310"} / CR{" "}
                    {cb.recognizedMarginGlCode || "4110"})
                  </p>
                </div>
                <span className="font-mono text-[11px] font-semibold text-slate-400">
                  MRB:ACCRUE
                </span>
              </div>

              <form onSubmit={handleAccrueMargin} className="mt-4 space-y-3.5">
                <div>
                  <label
                    htmlFor="select-accrual-contract"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Target Murabaha Contract
                  </label>
                  <select
                    id="select-accrual-contract"
                    value={effectiveContractId}
                    onChange={(e) => setSelectedContractId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                  >
                    {data.contracts.map((c) => (
                      <option key={c.contractId} value={c.contractId}>
                        {c.contractNumber} · {c.partyId} · {c.status} (Unaccrued{" "}
                        {fmtAsset(c.unaccruedMarginMinor, "USD")})
                      </option>
                    ))}
                  </select>
                </div>

                {selectedContract && (
                  <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Accrued Margin
                      </div>
                      <div
                        data-testid="selected-contract-accrued-margin"
                        className="font-bold text-emerald-800 tabular-nums"
                      >
                        {fmtAsset(selectedContract.accruedMarginMinor, "USD")}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">
                        Unaccrued Margin
                      </div>
                      <div
                        data-testid="selected-contract-unaccrued-margin"
                        className="font-bold text-slate-900 tabular-nums"
                      >
                        {fmtAsset(selectedContract.unaccruedMarginMinor, "USD")}
                      </div>
                    </div>
                  </div>
                )}

                <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-xs text-slate-700">
                  <input
                    id="input-accrue-next-unaccrued"
                    type="checkbox"
                    checked={accrueNextUnaccrued}
                    onChange={(e) => setAccrueNextUnaccrued(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-emerald-700"
                  />
                  <span>
                    <strong className="text-slate-900">
                      Accrue next unaccrued installment
                    </strong>{" "}
                    (demo trigger when{" "}
                    <span className="font-mono">dueDate &gt; businessDate</span>
                    ; EOD COB runs strictly with{" "}
                    <span className="font-mono">dueDate &lt;= businessDate</span>
                    )
                  </span>
                </label>

                <button
                  id="btn-accrue-margin"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <Clock className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Posting Margin Accrual..."
                      : "Dispatch MURABAHA_CONTRACT:ACCRUE_MARGIN"}
                  </span>
                </button>
              </form>

              {selectedInstallments.length > 0 && (
                <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
                  <table className="min-w-full divide-y divide-slate-200 text-left font-mono text-[11px]">
                    <thead className="bg-slate-50 text-slate-500 uppercase">
                      <tr>
                        <th className="px-2.5 py-2">#</th>
                        <th className="px-2.5 py-2">Due Date</th>
                        <th className="px-2.5 py-2 text-right">Margin Due</th>
                        <th className="px-2.5 py-2 text-right">Accrued</th>
                        <th className="px-2.5 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {selectedInstallments.map((inst) => (
                        <tr key={inst.installmentId}>
                          <td className="px-2.5 py-1.5 font-bold">#{inst.seq}</td>
                          <td className="px-2.5 py-1.5 whitespace-nowrap">
                            {inst.dueDate}
                          </td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums">
                            {fmtAsset(inst.marginDueMinor, "USD")}
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-semibold text-emerald-800 tabular-nums">
                            {fmtAsset(inst.accruedMarginMinor, "USD")}
                          </td>
                          <td className="px-2.5 py-1.5 whitespace-nowrap">
                            <span
                              className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-bold ${installmentStatusStyle(inst.status)}`}
                            >
                              {inst.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Right: Solvency-Gated Overdue Charges (Ta'zir & Ta'widh) */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Solvency-Gated Overdue Charges (Ta&apos;zir &amp; Ta&apos;widh)
                  </h2>
                  <p className="text-xs text-slate-500">
                    AAOIFI Shariah Standard 8: Ta&apos;zir requires verified
                    solvency &amp; posts strictly to Charity Liability (
                    {cb.charityTazirGlCode || "2410"})
                  </p>
                </div>
                <span className="font-mono text-[11px] font-semibold text-slate-400">
                  MRB:OVERDUE
                </span>
              </div>

              <form onSubmit={handleApplyOverdue} className="mt-4 space-y-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label
                      htmlFor="input-overdue-mode"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Overdue Policy Mode
                    </label>
                    <select
                      id="input-overdue-mode"
                      value={overduePolicyMode}
                      onChange={(e) =>
                        setOverduePolicyMode(
                          e.target.value as OverduePolicyOption
                        )
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      <option value="TAZIR_CHARITY">
                        TAZIR_CHARITY (Charity 2410)
                      </option>
                      <option value="TAWIDH_RECOVERY">
                        TAWIDH_RECOVERY (Actual Cost)
                      </option>
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="input-overdue-amount"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Amount (USD)
                    </label>
                    <input
                      id="input-overdue-amount"
                      type="text"
                      value={overdueAmountStr}
                      onChange={(e) => setOverdueAmountStr(e.target.value)}
                      placeholder="25.00"
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="input-overdue-channel"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Funding Channel
                    </label>
                    <select
                      id="input-overdue-channel"
                      value={overduePaymentType}
                      onChange={(e) =>
                        setOverduePaymentType(
                          e.target.value as PaymentChannelOption
                        )
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      <option value="VAULT">VAULT (1110)</option>
                      <option value="WIRE">WIRE (1140)</option>
                      <option value="TELLER">TELLER (1120)</option>
                      <option value="DEPOSIT_AUTO">DEPOSIT_AUTO (2110)</option>
                    </select>
                  </div>
                </div>

                {overduePaymentType === "DEPOSIT_AUTO" && (
                  <div>
                    <label
                      htmlFor="input-overdue-account"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Customer Deposit Account
                    </label>
                    <select
                      id="input-overdue-account"
                      value={effectiveOverdueAccountId}
                      onChange={(e) => setOverdueAccountId(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      {data.depositAccounts.map((a) => (
                        <option key={a.accountId} value={a.accountId}>
                          {a.accountNumber} ({a.partyId}) · Avail{" "}
                          {fmtAsset(a.availableBalanceMinor, "USD")}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {overduePaymentType === "TELLER" && (
                  <div>
                    <label
                      htmlFor="input-overdue-teller"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Open Teller Shift
                    </label>
                    <select
                      id="input-overdue-teller"
                      value={effectiveOverdueTellerId}
                      onChange={(e) =>
                        setOverdueTellerSessionId(e.target.value)
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      {data.openTellerSessions.map((s) => (
                        <option key={s.sessionId} value={s.sessionId}>
                          {s.sessionId} · {s.tellerUserId}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {overduePolicyMode === "TAZIR_CHARITY" ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-bold text-amber-950">
                        <ShieldAlert className="h-3.5 w-3.5 text-amber-700" />
                        Shariah Solvency Hard Gate
                      </span>
                      <span className="rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-[10px] font-bold text-amber-900">
                        Debtor:{" "}
                        {selectedContractParty?.solvencyStatus ?? "UNKNOWN"}
                      </span>
                    </div>
                    <label className="flex items-start gap-2 text-xs text-amber-950">
                      <input
                        id="input-tazir-solvency-verified"
                        type="checkbox"
                        checked={tazirSolvencyVerified}
                        onChange={(e) =>
                          setTazirSolvencyVerified(e.target.checked)
                        }
                        className="mt-0.5 h-3.5 w-3.5 rounded border-amber-400 text-emerald-700"
                      />
                      <span>
                        <strong>I confirm debtor solvency verified</strong>{" "}
                        (wilful procrastination / Mumatalah). Unchecked requests
                        are strictly rejected with{" "}
                        <span className="font-mono font-semibold">
                          SOLVENCY_VERIFICATION_REQUIRED
                        </span>
                        .
                      </span>
                    </label>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="input-tawidh-evidence"
                        className="block text-xs font-semibold text-slate-700"
                      >
                        Actual Cost Evidence Ref
                      </label>
                      <input
                        id="input-tawidh-evidence"
                        type="text"
                        value={tawidhEvidenceRef}
                        onChange={(e) => setTawidhEvidenceRef(e.target.value)}
                        placeholder="LEGAL-INV-2026-001"
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="input-tawidh-direct-cost"
                        className="block text-xs font-semibold text-slate-700"
                      >
                        Verified Direct Cost Cap (USD)
                      </label>
                      <input
                        id="input-tawidh-direct-cost"
                        type="text"
                        value={tawidhDirectCostStr}
                        onChange={(e) =>
                          setTawidhDirectCostStr(e.target.value)
                        }
                        placeholder="40.00"
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                      />
                    </div>
                    <label className="col-span-full flex items-center gap-2 text-xs text-slate-700">
                      <input
                        id="input-tawidh-collect-now"
                        type="checkbox"
                        checked={tawidhCollectImmediately}
                        onChange={(e) =>
                          setTawidhCollectImmediately(e.target.checked)
                        }
                        className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-700"
                      />
                      <span>
                        Collect cash immediately (otherwise accrues to{" "}
                        <span className="font-mono">
                          TAWIDH_RECEIVABLE ({lb.tawidhReceivableGlCode || "1240"})
                        </span>
                        )
                      </span>
                    </label>
                  </div>
                )}

                <button
                  id="btn-apply-overdue"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Enforcing Overdue Policy..."
                      : "Dispatch MURABAHA_CONTRACT:APPLY_OVERDUE"}
                  </span>
                </button>
              </form>

              {/* Overdue Events Audit Trail */}
              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-slate-700">
                  <span>Overdue Events Audit ({selectedOverdueEvents.length})</span>
                  <span className="font-mono text-[11px] text-slate-400">
                    murabaha_overdue_events
                  </span>
                </div>
                <div className="overflow-x-auto rounded-lg border border-slate-200">
                  <table
                    data-testid="overdue-events-table"
                    className="min-w-full divide-y divide-slate-200 text-left font-mono text-[11px]"
                  >
                    <thead className="bg-slate-50 text-slate-500 uppercase">
                      <tr>
                        <th className="px-2.5 py-2">Event / JE</th>
                        <th className="px-2.5 py-2">Policy</th>
                        <th className="px-2.5 py-2 text-right">Amount</th>
                        <th className="px-2.5 py-2">Gate / Evidence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {selectedOverdueEvents.length === 0 ? (
                        <tr>
                          <td
                            colSpan={4}
                            className="px-3 py-4 text-center font-sans text-slate-500"
                          >
                            No overdue policy events recorded for this contract.
                          </td>
                        </tr>
                      ) : (
                        selectedOverdueEvents.map((ev) => (
                          <tr key={ev.eventId}>
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              <div className="font-bold text-slate-900">
                                {ev.eventId}
                              </div>
                              <div className="text-[10px] text-slate-500">
                                {ev.journalEntryId} · {ev.businessDate}
                              </div>
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap font-semibold text-slate-800">
                              {ev.policyMode}
                            </td>
                            <td className="px-2.5 py-2 text-right font-bold tabular-nums">
                              {fmtAsset(ev.amountMinor, "USD")}
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap text-slate-600">
                              {ev.policyMode === "TAZIR_CHARITY"
                                ? `Solvency=${String(ev.solvencyVerified)} (${ev.partySolvencyStatusSnapshot})`
                                : `Ref=${ev.actualCostEvidenceRef ?? "—"}`}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 6: PAR AGING, PROVISIONING, ZERO-RIBA RESCHEDULE, WRITE-OFF & RECOVERY (STEP 08C) */}
      {activeTab === "murabaha_par_recovery" && (
        <div className="space-y-6">
          {/* Risk, Provisioning & Recovery Control GL Strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="text-xs font-medium text-slate-500">
                Loss Allowance ({cb.lossAllowanceGlCode || "1310"})
              </div>
              <div
                data-testid="mrb-gl-1310"
                className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums"
              >
                {fmtAsset(cb.lossAllowanceMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Contra-Asset (Credit-normal)
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="text-xs font-medium text-slate-500">
                Provision Expense ({lb.provisionExpenseGlCode || "5110"})
              </div>
              <div
                data-testid="mrb-gl-5110"
                className="mt-1.5 font-mono text-xl font-bold text-slate-900 tabular-nums"
              >
                {fmtAsset(lb.provisionExpenseMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Incremental PAR expense
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="text-xs font-medium text-slate-500">
                Write-Off Expense ({lb.writeOffExpenseGlCode || "5120"})
              </div>
              <div
                data-testid="mrb-gl-5120"
                className="mt-1.5 font-mono text-xl font-bold text-rose-800 tabular-nums"
              >
                {fmtAsset(lb.writeOffExpenseMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Direct shortfall beyond 1310
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="text-xs font-medium text-slate-500">
                Bad Debt Recovery ({lb.badDebtRecoveryGlCode || "4240"})
              </div>
              <div
                data-testid="mrb-gl-4240"
                className="mt-1.5 font-mono text-xl font-bold text-emerald-800 tabular-nums"
              >
                {fmtAsset(lb.badDebtRecoveryMinor, "USD")}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                Post-write-off principal recovered
              </div>
            </div>
          </div>

          {/* Contract Selector & Risk Telemetry Bar */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="select-par-contract"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Select Murabaha Contract for PAR / Reschedule / Write-Off /
                  Recovery
                </label>
                <select
                  id="select-par-contract"
                  value={effectiveContractId}
                  onChange={(e) => setSelectedContractId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  {data.contracts.map((c) => (
                    <option key={c.contractId} value={c.contractId}>
                      {c.contractNumber} · {c.partyId} · {c.status} ·{" "}
                      {c.parBucket} ({c.daysPastDue} DPD) · Rem P{" "}
                      {fmtAsset(c.outstandingPrincipalMinor, "USD")}
                    </option>
                  ))}
                </select>
              </div>
              {selectedContract && (
                <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-xs sm:grid-cols-4">
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      Status
                    </div>
                    <div
                      data-testid="par-contract-status"
                      className="font-bold text-slate-900"
                    >
                      {selectedContract.status}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      PAR / DPD
                    </div>
                    <div
                      data-testid="par-contract-bucket"
                      className="font-bold text-amber-800"
                    >
                      {selectedContract.parBucket} ({selectedContract.daysPastDue}
                      d)
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      Allowance
                    </div>
                    <div
                      data-testid="par-contract-allowance"
                      className="font-bold text-slate-900 tabular-nums"
                    >
                      {fmtAsset(selectedContract.currentAllowanceMinor, "USD")}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500 uppercase">
                      WO / Recov
                    </div>
                    <div className="font-bold text-slate-900 tabular-nums">
                      {fmtAsset(selectedContract.writtenOffPrincipalMinor, "USD")}{" "}
                      / {fmtAsset(selectedContract.recoveredPrincipalMinor, "USD")}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {/* Card A: PAR Aging & Incremental Provisioning */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-slate-900">
                    PAR Aging &amp; Provisioning
                  </h2>
                  <span className="font-mono text-[11px] font-semibold text-slate-400">
                    MRB:PAR
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Evaluates overdue installments &amp; posts incremental delta to{" "}
                  {lb.provisionExpenseGlCode || "5110"} /{" "}
                  {cb.lossAllowanceGlCode || "1310"}.
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-700 space-y-1">
                <div className="font-semibold text-slate-900">
                  Standard PAR Provisioning Buckets:
                </div>
                <div className="flex justify-between">
                  <span>CURRENT (0 DPD)</span>
                  <span>0% (0 bps)</span>
                </div>
                <div className="flex justify-between">
                  <span>PAR_1_30 (1–30 DPD)</span>
                  <span>5% (500 bps)</span>
                </div>
                <div className="flex justify-between">
                  <span>PAR_31_60 (31–60 DPD)</span>
                  <span>25% (2500 bps)</span>
                </div>
                <div className="flex justify-between">
                  <span>PAR_61_90 (61–90 DPD)</span>
                  <span>50% (5000 bps)</span>
                </div>
                <div className="flex justify-between">
                  <span>PAR_90_PLUS (&gt; 90 DPD)</span>
                  <span>100% (10000 bps)</span>
                </div>
              </div>

              <button
                id="btn-provision-par"
                type="button"
                disabled={isPending || !selectedContract}
                onClick={handleProvisionPar}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <TrendingDown className="h-3.5 w-3.5" />
                <span>
                  {isPending
                    ? "Evaluating PAR..."
                    : "Dispatch MURABAHA_CONTRACT:PROVISION_PAR"}
                </span>
              </button>
            </div>

            {/* Card B: Zero-Riba Rescheduling (4-Eyes Checker Gated) */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-slate-900">
                    Zero-Riba Rescheduling
                  </h2>
                  <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-900">
                    4-EYES REQUIRED
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Extends tenor preserving exact remaining Principal + Margin
                  with ZERO added profit and ZERO GL entry.
                </p>
              </div>

              <form onSubmit={handleReschedule} className="space-y-3">
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label
                      htmlFor="input-resched-count"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      New Installments
                    </label>
                    <input
                      id="input-resched-count"
                      type="number"
                      min={1}
                      max={360}
                      value={reschedCount}
                      onChange={(e) => setReschedCount(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="input-resched-first-due"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      New First Due Date
                    </label>
                    <input
                      id="input-resched-first-due"
                      type="date"
                      value={reschedFirstDueDate}
                      onChange={(e) => setReschedFirstDueDate(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="input-resched-reason"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Reschedule Justification
                  </label>
                  <input
                    id="input-resched-reason"
                    type="text"
                    value={reschedReason}
                    onChange={(e) => setReschedReason(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-900"
                  />
                </div>

                <button
                  id="btn-reschedule-murabaha"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <Calendar className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Staging Reschedule..."
                      : "Dispatch MURABAHA_CONTRACT:RESCHEDULE"}
                  </span>
                </button>
              </form>
            </div>

            {/* Card C: Write-Off (4-Eyes) & Post-Write-Off Recovery */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-5">
              <form onSubmit={handleWriteOff} className="space-y-3">
                <div className="border-b border-slate-100 pb-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-bold text-slate-900">
                      Contract Write-Off
                    </h2>
                    <span className="rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-900">
                      4-EYES REQUIRED
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    Cancels unaccrued margin, consumes{" "}
                    {cb.lossAllowanceGlCode || "1310"} first, expenses shortfall
                    to {lb.writeOffExpenseGlCode || "5120"}.
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="input-writeoff-reason"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Write-Off Reason
                  </label>
                  <input
                    id="input-writeoff-reason"
                    type="text"
                    value={writeOffReason}
                    onChange={(e) => setWriteOffReason(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-xs text-slate-900"
                  />
                </div>

                <button
                  id="btn-writeoff-murabaha"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-rose-700 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                >
                  <FileWarning className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Staging Write-Off..."
                      : "Dispatch MURABAHA_CONTRACT:WRITE_OFF"}
                  </span>
                </button>
              </form>

              <form
                onSubmit={handleRecoverWriteOff}
                className="space-y-3 border-t border-slate-200 pt-4"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold text-slate-900 uppercase">
                    Post-Write-Off Recovery (4240)
                  </h3>
                  <span className="font-mono text-[10px] text-slate-400">
                    MRB:RECOVER
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label
                      htmlFor="input-recovery-amount"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Recovery (USD)
                    </label>
                    <input
                      id="input-recovery-amount"
                      type="text"
                      value={recoveryAmountStr}
                      onChange={(e) => setRecoveryAmountStr(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="input-recovery-channel"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Channel
                    </label>
                    <select
                      id="input-recovery-channel"
                      value={recoveryPaymentType}
                      onChange={(e) =>
                        setRecoveryPaymentType(
                          e.target.value as PaymentChannelOption
                        )
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                    >
                      <option value="VAULT">VAULT (1110)</option>
                      <option value="WIRE">WIRE (1140)</option>
                      <option value="TELLER">TELLER (1120)</option>
                      <option value="DEPOSIT_AUTO">DEPOSIT_AUTO (2110)</option>
                    </select>
                  </div>
                </div>

                {recoveryPaymentType === "DEPOSIT_AUTO" && (
                  <select
                    id="input-recovery-account"
                    value={effectiveRecoveryAccountId}
                    onChange={(e) => setRecoveryAccountId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                  >
                    {data.depositAccounts.map((a) => (
                      <option key={a.accountId} value={a.accountId}>
                        {a.accountNumber} ({a.partyId})
                      </option>
                    ))}
                  </select>
                )}

                {recoveryPaymentType === "TELLER" && (
                  <select
                    id="input-recovery-teller"
                    value={effectiveRecoveryTellerId}
                    onChange={(e) => setRecoveryTellerSessionId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                  >
                    {data.openTellerSessions.map((s) => (
                      <option key={s.sessionId} value={s.sessionId}>
                        {s.sessionId} ({s.tellerUserId})
                      </option>
                    ))}
                  </select>
                )}

                <input
                  id="input-recovery-note"
                  type="text"
                  value={recoveryNote}
                  onChange={(e) => setRecoveryNote(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
                />

                <button
                  id="btn-recover-writeoff"
                  type="submit"
                  disabled={isPending || !selectedContract}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>
                    {isPending
                      ? "Posting Recovery..."
                      : "Dispatch MURABAHA_CONTRACT:RECOVER_WRITEOFF"}
                  </span>
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {activeTab === "salam_advance_delivery" && (
        <SalamWorkbenchPanel
          officeId={data.officeId}
          businessDate={data.businessDate}
          defaultMaturityDate={data.defaultSalamMaturityDate}
          salamContracts={data.salamContracts}
          salamDeliveries={data.salamDeliveries}
          salamControlBalances={data.salamControlBalances}
          eligibleSellers={data.eligibleSalamSellers}
          depositAccounts={data.depositAccounts}
          onRefresh={() => refreshData()}
          onFeedback={setFeedback}
        />
      )}

      {activeTab === "salam_lifecycle" && (
        <SalamLifecyclePanel
          officeId={data.officeId}
          businessDate={data.businessDate}
          salamContracts={data.salamContracts}
          salamSpotSales={data.salamSpotSales}
          salamControlBalances={data.salamControlBalances}
          salamPartBBalances={data.salamPartBBalances}
          inventoryLots={data.inventoryLots}
          eligibleBuyers={data.eligibleSalamSellers}
          depositAccounts={data.depositAccounts}
          onRefresh={() => refreshData()}
          onFeedback={setFeedback}
        />
      )}

      {/* @SLOT:CONTRACTS_TABS_PANELS */}
    </div>
  );
}
