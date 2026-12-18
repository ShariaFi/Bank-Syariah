"use client";

import { useMemo, useState, useTransition } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle,
  ArrowDownUp,
  Banknote,
  CheckCircle2,
  Coins,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Unlock,
  Vault,
  Wallet,
} from "lucide-react";
import { formatMinor, type AssetCode } from "@/lib/money";
import {
  allocateVaultToTellerAction,
  closeTellerShiftAction,
  fundVaultAction,
  getDepositsWorkbenchDataAction,
  openDepositAccountAction,
  openTellerShiftAction,
  placeHoldAction,
  postDepositTxAction,
  releaseHoldAction,
  transitionDepositStatusAction,
} from "./actions";

export interface DepositAccountDto {
  accountId: string;
  accountNumber: string;
  officeId: string;
  partyId: string;
  productCode: "WAD-USD-01" | "GLD-CUST-01";
  assetCode: "USD" | "GOLD_G";
  status: "PENDING" | "ACTIVE" | "DORMANT" | "FROZEN" | "CLOSED";
  ledgerBalanceMinor: string;
  activeHoldsMinor: string;
  availableBalanceMinor: string;
  openedBusinessDate: string;
  lastActivityBusinessDate: string;
  closedBusinessDate: string | null;
  statusReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DepositTransactionDto {
  txId: string;
  accountId: string;
  officeId: string;
  partyId: string;
  productCode: "WAD-USD-01" | "GLD-CUST-01";
  assetCode: "USD" | "GOLD_G";
  txType: string;
  direction: "CREDIT" | "DEBIT";
  amountMinor: string;
  runningLedgerMinor: string;
  runningAvailableMinor: string;
  businessDate: string;
  tellerSessionId: string | null;
  journalEntryId: string;
  referenceId: string | null;
  note: string;
  createdByUserId: string;
  createdAt: string;
}

export interface AccountHoldDto {
  holdId: string;
  accountId: string;
  officeId: string;
  productCode: "WAD-USD-01" | "GLD-CUST-01";
  assetCode: "USD" | "GOLD_G";
  originalAmountMinor: string;
  releasedAmountMinor: string;
  capturedAmountMinor: string;
  remainingAmountMinor: string;
  status: "ACTIVE" | "PARTIALLY_RELEASED" | "RELEASED" | "CAPTURED";
  reason: string;
  referenceId: string | null;
  placedBusinessDate: string;
  lastModifiedBusinessDate: string;
  placeJournalEntryId: string;
  releaseJournalEntryIds: string[];
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface TellerSessionDto {
  sessionId: string;
  officeId: string;
  tellerUserId: string;
  assetCode: "USD";
  businessDate: string;
  isFullDay: boolean;
  shiftStartTime: string | null;
  shiftEndTime: string | null;
  status: "OPEN" | "CLOSED";
  allocatedMinor: string;
  cashInMinor: string;
  cashOutMinor: string;
  settledMinor: string;
  expectedCashMinor: string;
  declaredCashMinor: string | null;
  varianceMinor: string | null;
  closeJournalEntryId: string | null;
  openedAt: string;
  closedAt: string | null;
  version: number;
}

export interface TellerCashEventDto {
  eventId: string;
  sessionId: string | null;
  officeId: string;
  actorUserId: string;
  eventType: string;
  assetCode: "USD" | "GOLD_G";
  amountMinor: string;
  businessDate: string;
  journalEntryId: string;
  referenceId: string | null;
  note: string;
  createdAt: string;
}

export interface ActivePartyOptionDto {
  partyId: string;
  legalName: string;
  partyType: string;
  officeId: string;
}

export interface GoldReserveCoverageDto {
  officeId: string;
  vaultBullionGlCode: string;
  custodyLiabilityGlCode: string;
  holdEscrowGlCode: string;
  openingContraGlCode: string;
  vaultGoldMinor: string;
  custodyLiabilityMinor: string;
  holdEscrowGoldMinor: string;
  totalCustomerGoldMinor: string;
  proprietaryContraCreditMinor: string;
  coverageHealthy: boolean;
  exactIdentityBalanced: boolean;
}

export interface DepositsControlBalancesDto {
  vaultUsdGlCode: string;
  vaultUsdMinor: string;
  tellerUsdGlCode: string;
  tellerUsdMinor: string;
  wadiahDepositGlCode: string;
  wadiahDepositMinor: string;
  holdEscrowUsdGlCode: string;
  holdEscrowUsdMinor: string;
  cashVarianceGlCode: string;
  cashVarianceMinor: string;
  feeIncomeGlCode: string;
  feeIncomeMinor: string;
  goldReserve: GoldReserveCoverageDto;
}

export interface DepositsWorkbenchState {
  tenantId: string;
  epochId: string;
  officeId: string;
  actorId: string;
  role: string;
  businessDate: string;
  dayStatus: string;
  accounts: DepositAccountDto[];
  transactions: DepositTransactionDto[];
  holds: AccountHoldDto[];
  tellerSessions: TellerSessionDto[];
  cashEvents: TellerCashEventDto[];
  activeParties: ActivePartyOptionDto[];
  controlBalances: DepositsControlBalancesDto;
}

interface Props {
  initialData: DepositsWorkbenchState;
  initialError: string | null;
}

type ActiveTab = "deposits" | "holds" | "vault_teller";

interface FeedbackBanner {
  tone: "success" | "error";
  code?: string;
  message: string;
}

function fmtAsset(minorStr: string | null | undefined, asset: AssetCode): string {
  return formatMinor(BigInt(minorStr || "0"), asset);
}

function accountStatusStyle(status: DepositAccountDto["status"]): string {
  switch (status) {
    case "ACTIVE":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "PENDING":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "DORMANT":
      return "border-amber-200 bg-amber-50 text-amber-800";
    case "FROZEN":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "CLOSED":
      return "border-slate-300 bg-slate-100 text-slate-600";
  }
}

function holdStatusStyle(status: AccountHoldDto["status"]): string {
  switch (status) {
    case "ACTIVE":
      return "border-amber-200 bg-amber-50 text-amber-900";
    case "PARTIALLY_RELEASED":
      return "border-sky-200 bg-sky-50 text-sky-800";
    case "RELEASED":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "CAPTURED":
      return "border-slate-300 bg-slate-100 text-slate-700";
  }
}

export function DepositsWorkbench({ initialData, initialError }: Props) {
  const [data, setData] = useState<DepositsWorkbenchState>(initialData);
  const [activeTab, setActiveTab] = useState<ActiveTab>("deposits");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(
    initialError ? { tone: "error", message: initialError } : null
  );
  const [isPending, startTransition] = useTransition();

  // Tab 1: Open Account Form
  const defaultCustomer =
    initialData.activeParties.find((p) => p.partyType === "CUSTOMER")
      ?.partyId ??
    initialData.activeParties[0]?.partyId ??
    "CUST-001";
  const [openPartyId, setOpenPartyId] = useState(defaultCustomer);
  const [openProductCode, setOpenProductCode] = useState<
    "WAD-USD-01" | "GLD-CUST-01"
  >("WAD-USD-01");
  const [openAccountId, setOpenAccountId] = useState("");
  const [openPendingFlag, setOpenPendingFlag] = useState(false);

  // Tab 1: Deposit Tx & Lifecycle Form
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    initialData.accounts[0]?.accountId ?? ""
  );
  const [txType, setTxType] = useState<
    | "CASH_DEPOSIT"
    | "CASH_WITHDRAWAL"
    | "VAULT_BULLION_DEPOSIT"
    | "VAULT_BULLION_WITHDRAWAL"
    | "CUSTODY_FEE"
  >("CASH_DEPOSIT");
  const [txAmountStr, setTxAmountStr] = useState("2000.00");
  const [txTellerSessionId, setTxTellerSessionId] = useState<string>(
    initialData.tellerSessions.find((s) => s.status === "OPEN")?.sessionId ?? ""
  );
  const [txNote, setTxNote] = useState("Counter cash operation");
  const [statusReason, setStatusReason] = useState("");

  // Tab 2: Holds Manager
  const [holdAccountId, setHoldAccountId] = useState<string>(
    initialData.accounts[0]?.accountId ?? ""
  );
  const [holdAmountStr, setHoldAmountStr] = useState("500.00");
  const [holdReason, setHoldReason] = useState("Murabaha Hamish Jiddiyyah earmark");
  const [holdRefId, setHoldRefId] = useState("");
  const [releaseAmounts, setReleaseAmounts] = useState<Record<string, string>>(
    {}
  );

  // Tab 3: Vault & Teller Shift Desk
  const [fundAssetCode, setFundAssetCode] = useState<"USD" | "GOLD_G">("USD");
  const [fundAmountStr, setFundAmountStr] = useState("25000.00");
  const [fundNote, setFundNote] = useState("Branch vault liquidity funding");

  const [shiftTellerUser, setShiftTellerUser] = useState("teller_ali");
  const [shiftIsFullDay, setShiftIsFullDay] = useState(true);
  const [shiftStartTime, setShiftStartTime] = useState("09:00");
  const [shiftEndTime, setShiftEndTime] = useState("13:00");

  const [selectedSessionId, setSelectedSessionId] = useState<string>(
    initialData.tellerSessions.find((s) => s.status === "OPEN")?.sessionId ??
      initialData.tellerSessions[0]?.sessionId ??
      ""
  );
  const [allocAmountStr, setAllocAmountStr] = useState("5000.00");
  const [allocNote, setAllocNote] = useState("Opening teller drawer float");
  const [declaredCashStr, setDeclaredCashStr] = useState("6990.00");
  const [closeShiftNote, setCloseShiftNote] = useState("End-of-day physical count");

  const openSessions = useMemo(
    () => data.tellerSessions.filter((s) => s.status === "OPEN"),
    [data.tellerSessions]
  );

  const effectiveAccountId = useMemo(() => {
    if (data.accounts.some((a) => a.accountId === selectedAccountId)) {
      return selectedAccountId;
    }
    return data.accounts[0]?.accountId ?? "";
  }, [data.accounts, selectedAccountId]);

  const selectedAccount = useMemo(
    () => data.accounts.find((a) => a.accountId === effectiveAccountId) ?? null,
    [data.accounts, effectiveAccountId]
  );

  const effectiveTxType = useMemo(() => {
    if (!selectedAccount) return txType;
    if (selectedAccount.assetCode === "GOLD_G") {
      if (
        txType !== "VAULT_BULLION_DEPOSIT" &&
        txType !== "VAULT_BULLION_WITHDRAWAL"
      ) {
        return "VAULT_BULLION_DEPOSIT" as const;
      }
      return txType;
    }
    if (
      txType === "VAULT_BULLION_DEPOSIT" ||
      txType === "VAULT_BULLION_WITHDRAWAL"
    ) {
      return "CASH_DEPOSIT" as const;
    }
    return txType;
  }, [selectedAccount, txType]);

  const effectiveTxTellerSessionId = useMemo(() => {
    if (openSessions.some((s) => s.sessionId === txTellerSessionId)) {
      return txTellerSessionId;
    }
    return openSessions[0]?.sessionId ?? "";
  }, [openSessions, txTellerSessionId]);

  const effectiveHoldAccountId = useMemo(() => {
    if (data.accounts.some((a) => a.accountId === holdAccountId)) {
      return holdAccountId;
    }
    return data.accounts[0]?.accountId ?? "";
  }, [data.accounts, holdAccountId]);

  const selectedHoldAccount = useMemo(
    () =>
      data.accounts.find((a) => a.accountId === effectiveHoldAccountId) ?? null,
    [data.accounts, effectiveHoldAccountId]
  );

  const effectiveSessionId = useMemo(() => {
    if (openSessions.some((s) => s.sessionId === selectedSessionId)) {
      return selectedSessionId;
    }
    return openSessions[0]?.sessionId ?? data.tellerSessions[0]?.sessionId ?? "";
  }, [openSessions, data.tellerSessions, selectedSessionId]);

  const selectedSession = useMemo(
    () =>
      data.tellerSessions.find((s) => s.sessionId === effectiveSessionId) ??
      null,
    [data.tellerSessions, effectiveSessionId]
  );

  const closeVariancePreview = useMemo(() => {
    if (!selectedSession || selectedSession.status !== "OPEN") return null;
    const trimmed = declaredCashStr.trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null;
    const parts = trimmed.split(".");
    const declaredMinor =
      BigInt(parts[0]) * 100n + BigInt((parts[1] ?? "").padEnd(2, "0"));
    const expectedMinor = BigInt(selectedSession.expectedCashMinor);
    const variance = declaredMinor - expectedMinor;
    const absVar = variance < 0n ? -variance : variance;
    return {
      variance,
      requiresChecker: absVar >= 5000n,
    };
  }, [selectedSession, declaredCashStr]);

  async function refreshData(opts?: {
    selectAccountId?: string;
    selectSessionId?: string;
  }) {
    const res = await getDepositsWorkbenchDataAction();
    if (res.ok) {
      const next = res.data as unknown as DepositsWorkbenchState;
      setData(next);
      if (opts?.selectAccountId) {
        setSelectedAccountId(opts.selectAccountId);
        setHoldAccountId(opts.selectAccountId);
      }
      if (opts?.selectSessionId) {
        setSelectedSessionId(opts.selectSessionId);
        setTxTellerSessionId(opts.selectSessionId);
      }
    } else {
      setFeedback({ tone: "error", code: res.code, message: res.message });
    }
  }

  function handleFundVault(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await fundVaultAction({
        assetCode: fundAssetCode,
        amountStr: fundAmountStr,
        note: fundNote,
      });
      if (res.ok) {
        await refreshData();
        setFeedback({
          tone: "success",
          message: `Main Vault funded with ${fundAmountStr} ${fundAssetCode} (Journal ${res.data.journalEntryId ?? ""}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleOpenShift(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await openTellerShiftAction({
        tellerUserId: shiftTellerUser,
        isFullDay: shiftIsFullDay,
        shiftStartTime: shiftIsFullDay ? undefined : shiftStartTime,
        shiftEndTime: shiftIsFullDay ? undefined : shiftEndTime,
      });
      if (res.ok) {
        const sid = res.data.sessionId;
        await refreshData({ selectSessionId: sid });
        setFeedback({
          tone: "success",
          message: `Teller shift ${sid ?? ""} opened for ${shiftTellerUser} (${shiftIsFullDay ? "Full Day" : `${shiftStartTime}-${shiftEndTime}`}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleAllocateToTeller(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSession) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await allocateVaultToTellerAction({
        sessionId: selectedSession.sessionId,
        amountStr: allocAmountStr,
        note: allocNote,
      });
      if (res.ok) {
        await refreshData({ selectSessionId: selectedSession.sessionId });
        setFeedback({
          tone: "success",
          message: `Allocated $${allocAmountStr} from Main Vault to shift ${selectedSession.sessionId} (Journal ${res.data.journalEntryId ?? ""}). Expected drawer: ${fmtAsset(res.data.expectedCashMinor, "USD")}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleCloseShift(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedSession) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await closeTellerShiftAction({
        sessionId: selectedSession.sessionId,
        declaredCashStr,
        note: closeShiftNote,
      });
      if (res.ok) {
        await refreshData();
        if (res.data.status === "AWAITING_APPROVAL") {
          setFeedback({
            tone: "success",
            message: `Shift close staged for 4-eyes Maker-Checker approval (command ${res.data.commandId}; variance ${fmtAsset(res.data.varianceMinor, "USD")} >= $50.00 threshold).`,
          });
        } else {
          setFeedback({
            tone: "success",
            message: `Shift ${selectedSession.sessionId} CLOSED. Variance: ${fmtAsset(res.data.varianceMinor, "USD")} (Journal ${res.data.journalEntryId ?? "ZERO_BALANCE"}). Drawer zeroed.`,
          });
        }
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleOpenAccount(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await openDepositAccountAction({
        accountId: openAccountId.trim() || undefined,
        partyId: openPartyId,
        productCode: openProductCode,
        initialApprovalRequired: openPendingFlag,
      });
      if (res.ok) {
        const acc = res.data.account;
        setOpenAccountId("");
        await refreshData({ selectAccountId: acc?.accountId });
        setFeedback({
          tone: "success",
          message: `Opened ${acc?.productCode ?? openProductCode} account ${acc?.accountNumber ?? ""} (${acc?.accountId ?? ""}) for ${acc?.partyId ?? openPartyId} in status ${acc?.status ?? ""}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handlePostDepositTx(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAccount) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await postDepositTxAction({
        accountId: selectedAccount.accountId,
        assetCode: selectedAccount.assetCode,
        txType: effectiveTxType,
        amountStr: txAmountStr,
        tellerSessionId:
          effectiveTxType === "CASH_DEPOSIT" ||
          effectiveTxType === "CASH_WITHDRAWAL"
            ? effectiveTxTellerSessionId
            : undefined,
        note: txNote,
      });
      if (res.ok) {
        await refreshData({ selectAccountId: selectedAccount.accountId });
        setFeedback({
          tone: "success",
          message: `${effectiveTxType} posted on ${selectedAccount.accountNumber} (${res.data.journalEntryId ?? ""}). Available: ${fmtAsset(res.data.account?.availableBalanceMinor, selectedAccount.assetCode)}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleTransitionStatus(
    account: DepositAccountDto,
    action:
      | "ACTIVATE"
      | "MARK_DORMANT"
      | "REACTIVATE"
      | "FREEZE"
      | "UNFREEZE"
      | "CLOSE"
  ) {
    setFeedback(null);
    startTransition(async () => {
      const res = await transitionDepositStatusAction({
        accountId: account.accountId,
        action,
        reason: statusReason || undefined,
        expectedVersion: account.version,
      });
      if (res.ok) {
        await refreshData({ selectAccountId: account.accountId });
        setFeedback({
          tone: "success",
          message: `Account ${account.accountNumber} transitioned ${account.status} → ${res.data.account?.status ?? action}.`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handlePlaceHold(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedHoldAccount) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await placeHoldAction({
        accountId: selectedHoldAccount.accountId,
        assetCode: selectedHoldAccount.assetCode,
        amountStr: holdAmountStr,
        reason: holdReason,
        referenceId: holdRefId.trim() || undefined,
      });
      if (res.ok) {
        await refreshData({ selectAccountId: selectedHoldAccount.accountId });
        setFeedback({
          tone: "success",
          message: `Hold ${res.data.hold?.holdId ?? ""} placed for ${holdAmountStr} ${selectedHoldAccount.assetCode} (Journal ${res.data.journalEntryId ?? ""}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  function handleReleaseHold(hold: AccountHoldDto, fullRelease: boolean) {
    setFeedback(null);
    const defaultPartial = hold.assetCode === "USD" ? "200.00" : "40.000";
    const partialStr = (releaseAmounts[hold.holdId] ?? defaultPartial).trim();
    startTransition(async () => {
      const res = await releaseHoldAction({
        holdId: hold.holdId,
        assetCode: hold.assetCode,
        releaseAmountStr: fullRelease ? undefined : partialStr,
        reason: fullRelease
          ? "Full hold release"
          : `Partial hold release (${partialStr})`,
      });
      if (res.ok) {
        await refreshData({ selectAccountId: hold.accountId });
        setFeedback({
          tone: "success",
          message: `Hold ${hold.holdId} updated → ${res.data.hold?.status ?? ""} (Remaining: ${fmtAsset(res.data.hold?.remainingAmountMinor, hold.assetCode)}, Journal ${res.data.journalEntryId ?? ""}).`,
        });
      } else {
        setFeedback({ tone: "error", code: res.code, message: res.message });
      }
    });
  }

  const gold = data.controlBalances.goldReserve;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22 }}
      className="mx-auto max-w-7xl space-y-5"
    >
      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-700">
            <Vault className="h-4 w-4" />
            <span>Wadiah Custody &amp; Cash Operations</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            Deposits, Gold Custody &amp; Teller Desk
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Multi-asset USD demand deposits, physical GOLD_G bullion custody,
            earmarked escrow holds, and reconciled vault-to-teller cash shifts.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-700 whitespace-nowrap">
            Office: <strong>{data.officeId}</strong> · Actor:{" "}
            <strong>{data.actorId}</strong>
          </div>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(() => refreshData())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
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
            <span>Main Vault ({data.controlBalances.vaultUsdGlCode})</span>
            <Vault className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-1110-usd"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(data.controlBalances.vaultUsdMinor, "USD")}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Bullion:{" "}
            <span
              data-testid="gl-bal-1110-gold"
              className="font-mono font-semibold text-amber-800 tabular-nums"
            >
              {fmtAsset(gold.vaultGoldMinor, "GOLD_G")}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Teller Drawers ({data.controlBalances.tellerUsdGlCode})</span>
            <Banknote className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-1120-usd"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(data.controlBalances.tellerUsdMinor, "USD")}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {openSessions.length} open shift(s) · Over/Short ({data.controlBalances.cashVarianceGlCode}):{" "}
            <span
              data-testid="gl-bal-5210-usd"
              className="font-mono font-semibold text-slate-700 tabular-nums"
            >
              {fmtAsset(data.controlBalances.cashVarianceMinor, "USD")}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              Deposits ({data.controlBalances.wadiahDepositGlCode} /{" "}
              {gold.custodyLiabilityGlCode})
            </span>
            <Wallet className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-2110-usd"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(data.controlBalances.wadiahDepositMinor, "USD")}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Gold Custody:{" "}
            <span
              data-testid="gl-bal-2120-gold"
              className="font-mono font-semibold text-amber-800 tabular-nums"
            >
              {fmtAsset(gold.custodyLiabilityMinor, "GOLD_G")}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              Holds Escrow ({data.controlBalances.holdEscrowUsdGlCode})
            </span>
            <Lock className="h-4 w-4 text-emerald-700" />
          </div>
          <div
            data-testid="gl-bal-2130-usd"
            className="mt-2 font-mono text-xl font-bold text-slate-900 tabular-nums"
          >
            {fmtAsset(data.controlBalances.holdEscrowUsdMinor, "USD")}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Gold Holds:{" "}
            <span
              data-testid="gl-bal-2130-gold"
              className="font-mono font-semibold text-amber-800 tabular-nums"
            >
              {fmtAsset(gold.holdEscrowGoldMinor, "GOLD_G")}
            </span>
          </div>
        </div>
      </div>

      {/* Gold Reserve Coverage Identity Bar */}
      <div
        data-testid="gold-reserve-banner"
        className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
          gold.coverageHealthy && gold.exactIdentityBalanced
            ? "border-emerald-200 bg-emerald-50/60 text-emerald-900"
            : "border-rose-200 bg-rose-50 text-rose-900"
        }`}
      >
        <div className="flex items-center gap-2">
          <Coins className="h-4 w-4 shrink-0 text-amber-700" />
          <span className="font-semibold">Gold Reserve Coverage Identity:</span>
          <span className="font-mono tabular-nums">
            Vault ({gold.vaultBullionGlCode}){" "}
            <strong>{fmtAsset(gold.vaultGoldMinor, "GOLD_G")}</strong> =
            Custody ({gold.custodyLiabilityGlCode}){" "}
            <strong>{fmtAsset(gold.custodyLiabilityMinor, "GOLD_G")}</strong> +
            Holds ({gold.holdEscrowGlCode}){" "}
            <strong>{fmtAsset(gold.holdEscrowGoldMinor, "GOLD_G")}</strong> +
            Proprietary ({gold.openingContraGlCode}){" "}
            <strong>
              {fmtAsset(gold.proprietaryContraCreditMinor, "GOLD_G")}
            </strong>
          </span>
        </div>
        <span className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-800">
          <ShieldCheck className="h-3.5 w-3.5" />
          {gold.coverageHealthy && gold.exactIdentityBalanced
            ? "EXACT 1:1 COVERED"
            : "RESERVE MISMATCH"}
        </span>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="alert"
          data-testid="deposits-feedback"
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
          id="tab-deposits"
          role="tab"
          type="button"
          aria-selected={activeTab === "deposits"}
          onClick={() => setActiveTab("deposits")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "deposits"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Wallet className="h-3.5 w-3.5" />
          <span>Customer Deposits &amp; Gold Custody ({data.accounts.length})</span>
        </button>

        <button
          id="tab-holds"
          role="tab"
          type="button"
          aria-selected={activeTab === "holds"}
          onClick={() => setActiveTab("holds")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "holds"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Lock className="h-3.5 w-3.5" />
          <span>
            Holds Manager (
            {
              data.holds.filter(
                (h) =>
                  h.status === "ACTIVE" || h.status === "PARTIALLY_RELEASED"
              ).length
            }
            )
          </span>
        </button>

        <button
          id="tab-vault-teller"
          role="tab"
          type="button"
          aria-selected={activeTab === "vault_teller"}
          onClick={() => setActiveTab("vault_teller")}
          className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
            activeTab === "vault_teller"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Vault className="h-3.5 w-3.5" />
          <span>
            Vault &amp; Teller Shift Desk ({openSessions.length} open)
          </span>
        </button>
      </div>

      {/* TAB 1: CUSTOMER DEPOSITS & GOLD CUSTODY */}
      {activeTab === "deposits" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Open Deposit / Gold Custody Account */}
            <form
              onSubmit={handleOpenAccount}
              className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <Plus className="h-4 w-4 text-emerald-700" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Open Deposit or Gold Custody Account
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  DEPOSIT:OPEN
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="input-open-party"
                    className="text-xs font-semibold text-slate-700"
                  >
                    Active Party (KYC Verified)
                  </label>
                  {data.activeParties.length > 0 ? (
                    <select
                      id="input-open-party"
                      value={openPartyId}
                      onChange={(e) => setOpenPartyId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    >
                      {data.activeParties.map((p) => (
                        <option key={p.partyId} value={p.partyId}>
                          {p.partyId} — {p.legalName} ({p.partyType})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="input-open-party"
                      type="text"
                      required
                      value={openPartyId}
                      onChange={(e) => setOpenPartyId(e.target.value)}
                      placeholder="CUST-001"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                    />
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="input-open-product"
                    className="text-xs font-semibold text-slate-700"
                  >
                    Product Mapping
                  </label>
                  <select
                    id="input-open-product"
                    value={openProductCode}
                    onChange={(e) =>
                      setOpenProductCode(
                        e.target.value as "WAD-USD-01" | "GLD-CUST-01"
                      )
                    }
                    className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  >
                    <option value="WAD-USD-01">
                      WAD-USD-01 — Wadiah Deposit (USD)
                    </option>
                    <option value="GLD-CUST-01">
                      GLD-CUST-01 — Gold Custody (GOLD_G)
                    </option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="input-open-account-id"
                    className="text-xs font-semibold text-slate-700"
                  >
                    Custom Account ID (optional)
                  </label>
                  <input
                    id="input-open-account-id"
                    type="text"
                    value={openAccountId}
                    onChange={(e) => setOpenAccountId(e.target.value)}
                    placeholder="Auto-generated if blank"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div className="flex items-end pb-1">
                  <label className="flex items-center gap-2 text-xs text-slate-600">
                    <input
                      type="checkbox"
                      checked={openPendingFlag}
                      onChange={(e) => setOpenPendingFlag(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                    />
                    <span>Open in PENDING status</span>
                  </label>
                </div>
              </div>

              <button
                id="btn-open-account"
                type="submit"
                disabled={isPending}
                className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
              >
                Dispatch DEPOSIT:OPEN
              </button>
            </form>

            {/* Post Deposit Transaction & Lifecycle Controls */}
            <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <ArrowDownUp className="h-4 w-4 text-emerald-700" />
                  <h2 className="text-sm font-bold text-slate-900">
                    Account Transaction &amp; Lifecycle Console
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  DEPOSIT:TX
                </span>
              </div>

              {!selectedAccount ? (
                <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                  Open a USD Wadiah or Gold Custody account to transact or
                  manage lifecycle states.
                </div>
              ) : (
                <>
                  <form onSubmit={handlePostDepositTx} className="space-y-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="input-tx-account"
                          className="text-xs font-semibold text-slate-700"
                        >
                          Target Account
                        </label>
                        <select
                          id="input-tx-account"
                          value={effectiveAccountId}
                          onChange={(e) => setSelectedAccountId(e.target.value)}
                          className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                        >
                          {data.accounts.map((a) => (
                            <option key={a.accountId} value={a.accountId}>
                              {a.accountNumber} ({a.assetCode} ·{" "}
                              {fmtAsset(a.availableBalanceMinor, a.assetCode)}{" "}
                              avail)
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="input-tx-type"
                          className="text-xs font-semibold text-slate-700"
                        >
                          Transaction Type
                        </label>
                        <select
                          id="input-tx-type"
                          value={effectiveTxType}
                          onChange={(e) =>
                            setTxType(
                              e.target.value as typeof effectiveTxType
                            )
                          }
                          className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                        >
                          {selectedAccount.assetCode === "USD" ? (
                            <>
                              <option value="CASH_DEPOSIT">
                                CASH_DEPOSIT (DR 1120 / CR 2110)
                              </option>
                              <option value="CASH_WITHDRAWAL">
                                CASH_WITHDRAWAL (DR 2110 / CR 1120)
                              </option>
                              <option value="CUSTODY_FEE">
                                CUSTODY_FEE (DR 2110 / CR 4210)
                              </option>
                            </>
                          ) : (
                            <>
                              <option value="VAULT_BULLION_DEPOSIT">
                                VAULT_BULLION_DEPOSIT (DR 1110 / CR 2120)
                              </option>
                              <option value="VAULT_BULLION_WITHDRAWAL">
                                VAULT_BULLION_WITHDRAWAL (DR 2120 / CR 1110)
                              </option>
                            </>
                          )}
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="input-tx-amount"
                          className="text-xs font-semibold text-slate-700"
                        >
                          Amount ({selectedAccount.assetCode})
                        </label>
                        <input
                          id="input-tx-amount"
                          type="text"
                          required
                          value={txAmountStr}
                          onChange={(e) => setTxAmountStr(e.target.value)}
                          placeholder={
                            selectedAccount.assetCode === "USD"
                              ? "2000.00"
                              : "25.000"
                          }
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                        />
                      </div>

                      {selectedAccount.assetCode === "USD" &&
                        effectiveTxType !== "CUSTODY_FEE" && (
                          <div className="space-y-1">
                            <label
                              htmlFor="input-tx-teller"
                              className="text-xs font-semibold text-slate-700"
                            >
                              Open Teller Shift
                            </label>
                            <select
                              id="input-tx-teller"
                              value={effectiveTxTellerSessionId}
                              onChange={(e) =>
                                setTxTellerSessionId(e.target.value)
                              }
                              className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                            >
                              {openSessions.length === 0 ? (
                                <option value="">
                                  No OPEN shift — open one in Vault &amp; Teller tab
                                </option>
                              ) : (
                                openSessions.map((s) => (
                                  <option key={s.sessionId} value={s.sessionId}>
                                    {s.tellerUserId} ({s.sessionId} ·{" "}
                                    {fmtAsset(s.expectedCashMinor, "USD")})
                                  </option>
                                ))
                              )}
                            </select>
                          </div>
                        )}
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <input
                        id="input-tx-note"
                        type="text"
                        value={txNote}
                        onChange={(e) => setTxNote(e.target.value)}
                        placeholder="Transaction note"
                        className="rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 sm:col-span-2"
                      />
                      <button
                        id="btn-post-deposit-tx"
                        type="submit"
                        disabled={isPending}
                        className="rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
                      >
                        Post Transaction
                      </button>
                    </div>
                  </form>

                  {/* Account Lifecycle Controls */}
                  {selectedAccount.status !== "CLOSED" && (
                    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-slate-700">
                          Status Controls ({selectedAccount.accountNumber})
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono font-bold ${accountStatusStyle(
                            selectedAccount.status
                          )}`}
                        >
                          {selectedAccount.status}
                        </span>
                      </div>
                      <input
                        type="text"
                        value={statusReason}
                        onChange={(e) => setStatusReason(e.target.value)}
                        placeholder="Reason (required for Freeze / Unfreeze)"
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                      />
                      <div className="flex flex-wrap gap-1.5">
                        {selectedAccount.status === "PENDING" && (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() =>
                              handleTransitionStatus(selectedAccount, "ACTIVATE")
                            }
                            className="rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            Activate
                          </button>
                        )}
                        {selectedAccount.status === "ACTIVE" && (
                          <>
                            <button
                              type="button"
                              disabled={isPending}
                              onClick={() =>
                                handleTransitionStatus(
                                  selectedAccount,
                                  "MARK_DORMANT"
                                )
                              }
                              className="rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-50 disabled:opacity-50"
                            >
                              Mark Dormant
                            </button>
                            <button
                              type="button"
                              disabled={isPending}
                              onClick={() =>
                                handleTransitionStatus(selectedAccount, "FREEZE")
                              }
                              className="rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-800 hover:bg-rose-50 disabled:opacity-50"
                            >
                              Freeze
                            </button>
                          </>
                        )}
                        {selectedAccount.status === "DORMANT" && (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() =>
                              handleTransitionStatus(
                                selectedAccount,
                                "REACTIVATE"
                              )
                            }
                            className="rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            Reactivate
                          </button>
                        )}
                        {selectedAccount.status === "FROZEN" && (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() =>
                              handleTransitionStatus(selectedAccount, "UNFREEZE")
                            }
                            className="rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            Unfreeze
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() =>
                            handleTransitionStatus(selectedAccount, "CLOSE")
                          }
                          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                        >
                          Close Account
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Deposit Accounts Register */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Customer Deposit &amp; Gold Custody Accounts
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Account</th>
                    <th className="px-4 py-2.5">Party &amp; Product</th>
                    <th className="px-4 py-2.5">Ledger Balance</th>
                    <th className="px-4 py-2.5">Active Holds</th>
                    <th className="px-4 py-2.5">Available Balance</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Select</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.accounts.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No customer deposit or custody accounts opened yet.
                      </td>
                    </tr>
                  ) : (
                    data.accounts.map((acc) => {
                      const isSel = acc.accountId === effectiveAccountId;
                      return (
                        <tr
                          key={acc.accountId}
                          data-testid={`account-row-${acc.accountId}`}
                          className={
                            isSel ? "bg-emerald-50/40" : "hover:bg-slate-50"
                          }
                        >
                          <td className="px-4 py-3">
                            <div className="font-mono font-bold text-slate-900">
                              {acc.accountNumber}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">
                              {acc.accountId}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-mono font-semibold text-slate-800">
                              {acc.partyId}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500">
                              {acc.productCode} ({acc.assetCode})
                            </div>
                          </td>
                          <td
                            data-testid={`acc-ledger-${acc.accountId}`}
                            className="px-4 py-3 font-mono font-semibold text-slate-900 tabular-nums"
                          >
                            {fmtAsset(acc.ledgerBalanceMinor, acc.assetCode)}
                          </td>
                          <td
                            data-testid={`acc-holds-${acc.accountId}`}
                            className="px-4 py-3 font-mono text-amber-800 tabular-nums"
                          >
                            {fmtAsset(acc.activeHoldsMinor, acc.assetCode)}
                          </td>
                          <td
                            data-testid={`acc-avail-${acc.accountId}`}
                            className="px-4 py-3 font-mono font-bold text-emerald-800 tabular-nums"
                          >
                            {fmtAsset(acc.availableBalanceMinor, acc.assetCode)}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${accountStatusStyle(
                                acc.status
                              )}`}
                            >
                              {acc.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAccountId(acc.accountId);
                                setHoldAccountId(acc.accountId);
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                                isSel
                                  ? "border-emerald-700 bg-emerald-700 text-white"
                                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                              }`}
                            >
                              {isSel ? "Selected" : "Manage"}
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

          {/* Deposit Transactions Ledger */}
          {data.transactions.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-5 py-3">
                <h2 className="text-sm font-bold text-slate-900">
                  Recent Deposit &amp; Custody Transactions (
                  {data.transactions.length})
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2">Tx ID</th>
                      <th className="px-4 py-2">Account</th>
                      <th className="px-4 py-2">Type</th>
                      <th className="px-4 py-2">Amount</th>
                      <th className="px-4 py-2">Running Avail</th>
                      <th className="px-4 py-2">Journal ID</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {data.transactions.slice(0, 15).map((t) => (
                      <tr key={t.txId}>
                        <td className="px-4 py-2.5 font-bold text-slate-900">
                          {t.txId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">
                          {t.accountId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">
                          {t.txType}
                        </td>
                        <td
                          className={`px-4 py-2.5 font-semibold tabular-nums ${
                            t.direction === "CREDIT"
                              ? "text-emerald-800"
                              : "text-rose-800"
                          }`}
                        >
                          {t.direction === "CREDIT" ? "+" : "-"}
                          {fmtAsset(t.amountMinor, t.assetCode)}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 tabular-nums">
                          {fmtAsset(t.runningAvailableMinor, t.assetCode)}
                        </td>
                        <td className="px-4 py-2.5 text-[11px] text-slate-500">
                          {t.journalEntryId}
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

      {/* TAB 2: HOLDS MANAGER */}
      {activeTab === "holds" && (
        <div className="space-y-5">
          <form
            onSubmit={handlePlaceHold}
            className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-emerald-700" />
                <h2 className="text-sm font-bold text-slate-900">
                  Place Earmarked Hold (Deposit / Gold Custody → Escrow 2130)
                </h2>
              </div>
              <span className="font-mono text-[11px] text-slate-400">
                DEPOSIT:PLACE_HOLD
              </span>
            </div>

            {data.accounts.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                Open and fund an account first before placing an earmarked hold.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="input-hold-account"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Account
                    </label>
                    <select
                      id="input-hold-account"
                      value={effectiveHoldAccountId}
                      onChange={(e) => setHoldAccountId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      {data.accounts.map((a) => (
                        <option key={a.accountId} value={a.accountId}>
                          {a.accountNumber} ({a.assetCode} · Avail:{" "}
                          {fmtAsset(a.availableBalanceMinor, a.assetCode)})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="input-hold-amount"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Hold Amount ({selectedHoldAccount?.assetCode ?? "USD"})
                    </label>
                    <input
                      id="input-hold-amount"
                      type="text"
                      required
                      value={holdAmountStr}
                      onChange={(e) => setHoldAmountStr(e.target.value)}
                      placeholder="500.00"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="input-hold-ref"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Reference ID (optional)
                    </label>
                    <input
                      id="input-hold-ref"
                      type="text"
                      value={holdRefId}
                      onChange={(e) => setHoldRefId(e.target.value)}
                      placeholder="MRB-2026-001"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1 md:col-span-2">
                    <label
                      htmlFor="input-hold-reason"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Earmark Reason
                    </label>
                    <input
                      id="input-hold-reason"
                      type="text"
                      required
                      value={holdReason}
                      onChange={(e) => setHoldReason(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      id="btn-place-hold"
                      type="submit"
                      disabled={isPending}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
                    >
                      Place Hold
                    </button>
                  </div>
                </div>
              </>
            )}
          </form>

          {/* Holds Register with Partial / Full Release */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Earmarked Holds Register ({data.holds.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Hold ID &amp; Account</th>
                    <th className="px-4 py-2.5">Original</th>
                    <th className="px-4 py-2.5">Released</th>
                    <th className="px-4 py-2.5">Remaining</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Release Controls</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.holds.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No holds recorded yet.
                      </td>
                    </tr>
                  ) : (
                    data.holds.map((h) => {
                      const canRelease =
                        h.status === "ACTIVE" ||
                        h.status === "PARTIALLY_RELEASED";
                      const defaultPartial =
                        h.assetCode === "USD" ? "200.00" : "40.000";
                      const currentInput =
                        releaseAmounts[h.holdId] ?? defaultPartial;

                      return (
                        <tr key={h.holdId} data-testid={`hold-row-${h.holdId}`}>
                          <td className="px-4 py-3">
                            <div className="font-mono font-bold text-slate-900">
                              {h.holdId}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500">
                              {h.accountId} · {h.reason}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                            {fmtAsset(h.originalAmountMinor, h.assetCode)}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-emerald-800">
                            {fmtAsset(h.releasedAmountMinor, h.assetCode)}
                          </td>
                          <td
                            data-testid={`hold-remaining-${h.holdId}`}
                            className="px-4 py-3 font-mono font-bold text-amber-900 tabular-nums"
                          >
                            {fmtAsset(h.remainingAmountMinor, h.assetCode)}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              data-testid={`hold-status-${h.holdId}`}
                              className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${holdStatusStyle(
                                h.status
                              )}`}
                            >
                              {h.status}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            {canRelease ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <input
                                  aria-label={`Partial release amount for ${h.holdId}`}
                                  data-testid={`input-release-${h.holdId}`}
                                  type="text"
                                  value={currentInput}
                                  onChange={(e) =>
                                    setReleaseAmounts((prev) => ({
                                      ...prev,
                                      [h.holdId]: e.target.value,
                                    }))
                                  }
                                  className="w-24 rounded-lg border border-slate-300 px-2 py-1 font-mono text-xs text-slate-900"
                                />
                                <button
                                  type="button"
                                  data-testid={`btn-release-partial-${h.holdId}`}
                                  disabled={isPending}
                                  onClick={() => handleReleaseHold(h, false)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                                >
                                  <Unlock className="h-3 w-3" />
                                  <span>Partial</span>
                                </button>
                                <button
                                  type="button"
                                  data-testid={`btn-release-full-${h.holdId}`}
                                  disabled={isPending}
                                  onClick={() => handleReleaseHold(h, true)}
                                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                >
                                  Full
                                </button>
                              </div>
                            ) : (
                              <span className="font-mono text-[11px] text-slate-400">
                                Terminal
                              </span>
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
      )}

      {/* TAB 3: VAULT & TELLER SHIFT DESK */}
      {activeTab === "vault_teller" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
            {/* Card 1: Fund Main Vault */}
            <form
              onSubmit={handleFundVault}
              className="space-y-3 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                <h2 className="text-sm font-bold text-slate-900">
                  1. Fund Main Vault
                </h2>
                <span className="font-mono text-[10px] text-slate-400">
                  FUND_VAULT
                </span>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="input-fund-asset"
                  className="text-xs font-semibold text-slate-700"
                >
                  Asset &amp; Contra GL
                </label>
                <select
                  id="input-fund-asset"
                  value={fundAssetCode}
                  onChange={(e) => {
                    const nextAsset = e.target.value as "USD" | "GOLD_G";
                    setFundAssetCode(nextAsset);
                    setFundAmountStr(nextAsset === "USD" ? "25000.00" : "100.000");
                  }}
                  className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
                >
                  <option value="USD">USD (DR 1110 / CR 3220)</option>
                  <option value="GOLD_G">GOLD_G (DR 1110 / CR 1930)</option>
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="input-fund-amount"
                  className="text-xs font-semibold text-slate-700"
                >
                  Amount ({fundAssetCode})
                </label>
                <input
                  id="input-fund-amount"
                  type="text"
                  required
                  value={fundAmountStr}
                  onChange={(e) => setFundAmountStr(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="input-fund-note"
                  className="text-xs font-semibold text-slate-700"
                >
                  Note
                </label>
                <input
                  id="input-fund-note"
                  type="text"
                  value={fundNote}
                  onChange={(e) => setFundNote(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                />
              </div>

              <button
                id="btn-fund-vault"
                type="submit"
                disabled={isPending}
                className="w-full rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
              >
                Fund Main Vault
              </button>
            </form>

            {/* Card 2: Open Teller Shift */}
            <form
              onSubmit={handleOpenShift}
              className="space-y-3 rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                <h2 className="text-sm font-bold text-slate-900">
                  2. Open Teller Shift
                </h2>
                <span className="font-mono text-[10px] text-slate-400">
                  SHIFT:OPEN
                </span>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="input-shift-teller"
                  className="text-xs font-semibold text-slate-700"
                >
                  Teller User ID
                </label>
                <input
                  id="input-shift-teller"
                  type="text"
                  required
                  value={shiftTellerUser}
                  onChange={(e) => setShiftTellerUser(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700">
                <input
                  id="input-shift-fullday"
                  type="checkbox"
                  checked={shiftIsFullDay}
                  onChange={(e) => setShiftIsFullDay(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700"
                />
                <span>Full-day shift (00:00–23:59)</span>
              </label>

              {!shiftIsFullDay && (
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="input-shift-start"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Start (HH:MM)
                    </label>
                    <input
                      id="input-shift-start"
                      type="text"
                      required
                      value={shiftStartTime}
                      onChange={(e) => setShiftStartTime(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="input-shift-end"
                      className="text-xs font-semibold text-slate-700"
                    >
                      End (HH:MM)
                    </label>
                    <input
                      id="input-shift-end"
                      type="text"
                      required
                      value={shiftEndTime}
                      onChange={(e) => setShiftEndTime(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-2.5 py-2 font-mono text-xs text-slate-900"
                    />
                  </div>
                </div>
              )}

              <button
                id="btn-open-shift"
                type="submit"
                disabled={isPending}
                className="w-full rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
              >
                Open Teller Shift
              </button>
            </form>

            {/* Card 3: Allocate & Close Active Shift */}
            <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                <h2 className="text-sm font-bold text-slate-900">
                  3. Allocate Float &amp; Close Shift
                </h2>
                <span className="font-mono text-[10px] text-slate-400">
                  ALLOC / CLOSE
                </span>
              </div>

              {openSessions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500">
                  No OPEN teller shift. Open a shift to allocate vault cash or
                  close &amp; reconcile.
                </div>
              ) : (
                <>
                  <div className="space-y-1">
                    <label
                      htmlFor="input-active-session"
                      className="text-xs font-semibold text-slate-700"
                    >
                      Active Shift
                    </label>
                    <select
                      id="input-active-session"
                      value={effectiveSessionId}
                      onChange={(e) => setSelectedSessionId(e.target.value)}
                      className="w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                    >
                      {openSessions.map((s) => (
                        <option key={s.sessionId} value={s.sessionId}>
                          {s.tellerUserId} · {s.sessionId} (Exp:{" "}
                          {fmtAsset(s.expectedCashMinor, "USD")})
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Allocate Cash Sub-Form */}
                  <form
                    onSubmit={handleAllocateToTeller}
                    className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3"
                  >
                    <div className="text-[11px] font-bold text-slate-700">
                      Vault → Teller Allocation (DR 1120 / CR 1110)
                    </div>
                    <div className="flex gap-2">
                      <input
                        id="input-alloc-amount"
                        type="text"
                        required
                        value={allocAmountStr}
                        onChange={(e) => setAllocAmountStr(e.target.value)}
                        placeholder="5000.00"
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                      />
                      <button
                        id="btn-allocate-teller"
                        type="submit"
                        disabled={isPending}
                        className="shrink-0 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                      >
                        Allocate
                      </button>
                    </div>
                  </form>

                  {/* Close Shift Sub-Form */}
                  <form
                    onSubmit={handleCloseShift}
                    className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/40 p-3"
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-bold text-slate-800">
                        Close &amp; Count Drawer
                      </span>
                      <span className="font-mono text-slate-600">
                        Exp:{" "}
                        <strong>
                          {fmtAsset(selectedSession?.expectedCashMinor, "USD")}
                        </strong>
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <input
                        id="input-close-declared"
                        type="text"
                        required
                        value={declaredCashStr}
                        onChange={(e) => setDeclaredCashStr(e.target.value)}
                        placeholder="Declared USD"
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900"
                      />
                      <button
                        id="btn-close-shift"
                        type="submit"
                        disabled={isPending}
                        className="shrink-0 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        Close Shift
                      </button>
                    </div>
                    {closeVariancePreview && (
                      <div className="font-mono text-[11px] text-slate-700">
                        Variance:{" "}
                        <strong
                          className={
                            closeVariancePreview.variance === 0n
                              ? "text-emerald-800"
                              : "text-amber-900"
                          }
                        >
                          {fmtAsset(
                            closeVariancePreview.variance.toString(10),
                            "USD"
                          )}
                        </strong>{" "}
                        {closeVariancePreview.requiresChecker
                          ? "(>= $50 -> Maker-Checker)"
                          : "(Direct settle)"}
                      </div>
                    )}
                  </form>
                </>
              )}
            </div>
          </div>

          {/* Teller Shifts Table */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-bold text-slate-900">
                Teller Shifts &amp; Variance Reconciliation (
                {data.tellerSessions.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Session &amp; Teller</th>
                    <th className="px-4 py-2.5">Allocated</th>
                    <th className="px-4 py-2.5">Cash In / Out</th>
                    <th className="px-4 py-2.5">Expected</th>
                    <th className="px-4 py-2.5">Declared / Variance</th>
                    <th className="px-4 py-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.tellerSessions.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-8 text-center text-slate-500"
                      >
                        No teller shifts opened yet.
                      </td>
                    </tr>
                  ) : (
                    data.tellerSessions.map((s) => (
                      <tr key={s.sessionId} data-testid={`shift-row-${s.sessionId}`}>
                        <td className="px-4 py-3">
                          <div className="font-mono font-bold text-slate-900">
                            {s.tellerUserId} · {s.sessionId}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {s.businessDate} ·{" "}
                            {s.isFullDay
                              ? "Full Day"
                              : `${s.shiftStartTime}-${s.shiftEndTime}`}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums text-slate-800">
                          {fmtAsset(s.allocatedMinor, "USD")}
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums">
                          <span className="text-emerald-800">
                            +{fmtAsset(s.cashInMinor, "USD")}
                          </span>{" "}
                          /{" "}
                          <span className="text-rose-800">
                            -{fmtAsset(s.cashOutMinor, "USD")}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono font-bold text-slate-900 tabular-nums">
                          {fmtAsset(s.expectedCashMinor, "USD")}
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums">
                          {s.declaredCashMinor !== null ? (
                            <>
                              <div>{fmtAsset(s.declaredCashMinor, "USD")}</div>
                              <div
                                data-testid={`shift-variance-${s.sessionId}`}
                                className="text-[11px] font-bold text-amber-800"
                              >
                                Var: {fmtAsset(s.varianceMinor, "USD")}
                              </div>
                            </>
                          ) : (
                            <span className="text-slate-400">Open drawer</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            data-testid={`shift-status-${s.sessionId}`}
                            className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${
                              s.status === "OPEN"
                                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                : "border-slate-300 bg-slate-100 text-slate-700"
                            }`}
                          >
                            {s.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Vault & Cash Events Table */}
          {data.cashEvents.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-5 py-3">
                <h2 className="text-sm font-bold text-slate-900">
                  Vault &amp; Teller Cash Event Log ({data.cashEvents.length})
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-2">Event ID</th>
                      <th className="px-4 py-2">Type</th>
                      <th className="px-4 py-2">Amount</th>
                      <th className="px-4 py-2">Session</th>
                      <th className="px-4 py-2">Journal ID</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {data.cashEvents.slice(0, 15).map((ev) => (
                      <tr key={ev.eventId}>
                        <td className="px-4 py-2.5 font-bold text-slate-900">
                          {ev.eventId}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">
                          {ev.eventType}
                        </td>
                        <td className="px-4 py-2.5 font-semibold text-slate-900 tabular-nums">
                          {fmtAsset(ev.amountMinor, ev.assetCode)}
                        </td>
                        <td className="px-4 py-2.5 text-slate-500">
                          {ev.sessionId ?? "MAIN_VAULT"}
                        </td>
                        <td className="px-4 py-2.5 text-[11px] text-slate-500">
                          {ev.journalEntryId}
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
    </motion.div>
  );
}
