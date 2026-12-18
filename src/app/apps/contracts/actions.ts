"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext, type ExecutionContext } from "@/lib/context";
import {
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import { parseMinor, serializeBigInts } from "@/lib/money";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { GlBalanceDoc } from "@/modules/ledger/types";
import type { ProductGlMappingDoc } from "@/modules/products/types";
import {
  listMurabahaContracts,
  listMurabahaInstallments,
  listMurabahaTransactions,
  previewMurabahaOriginationTotal,
} from "@/modules/contracts/murabaha-origination";
import { lookupMurabahaTransactionAmountMinor } from "@/modules/contracts/murabaha-ibra-reversal";
import { listMurabahaOverdueEvents } from "@/modules/contracts/murabaha-lifecycle-ops";
import { addMonthsClamped } from "@/modules/contracts/murabaha-schedule";
import type {
  MurabahaContractDoc,
  MurabahaInstallmentDoc,
  MurabahaOverdueEventDoc,
  MurabahaPaymentType,
  MurabahaTransactionDoc,
  OverduePolicyMode,
} from "@/modules/contracts/murabaha-types";
import { listDepositAccounts } from "@/modules/deposits/deposit-service";
import { listTellerSessions } from "@/modules/deposits/teller-service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import { listParties } from "@/modules/parties/party-service";
import { listInventoryLots } from "@/modules/procurement/inventory-service";
import {
  listSalamContracts,
  listSalamDeliveries,
} from "@/modules/contracts/salam-core";
import {
  listSalamSpotSales,
  type SalamSpotSaleRecord,
} from "@/modules/contracts/salam-lifecycle-ops";
import type {
  SalamContractDoc,
  SalamDeliveryDoc,
  SalamPaymentType,
} from "@/modules/contracts/salam-types";

type ActionResult<T> = { ok: true; data: T } | SerializedBankingError;

export async function loadContractsWorkbenchState(ctx: ExecutionContext) {
  const { db } = getFirebaseAdmin();
  const mrbProductRef = epochDocFromCtx(
    db,
    ctx,
    "product_gl_mappings",
    "MRB-RETAIL-01"
  );
  const slmProductRef = epochDocFromCtx(
    db,
    ctx,
    "product_gl_mappings",
    "SLM-AGRI-01"
  );

  const [
    contracts,
    installments,
    transactions,
    allInventoryLots,
    parties,
    allDepositAccounts,
    allTellerSessions,
    overdueEvents,
    salamContracts,
    salamDeliveries,
    salamSpotSales,
    productSnaps,
    officeBalancesSnap,
  ] = await Promise.all([
    listMurabahaContracts(ctx),
    listMurabahaInstallments(ctx),
    listMurabahaTransactions(ctx),
    listInventoryLots(ctx),
    listParties(ctx),
    listDepositAccounts(ctx).catch(() => []),
    listTellerSessions(ctx).catch(() => []),
    listMurabahaOverdueEvents(ctx).catch(() => [] as MurabahaOverdueEventDoc[]),
    listSalamContracts(ctx).catch(() => [] as SalamContractDoc[]),
    listSalamDeliveries(ctx).catch(() => [] as SalamDeliveryDoc[]),
    listSalamSpotSales(ctx).catch(() => [] as SalamSpotSaleRecord[]),
    db.getAll(mrbProductRef, slmProductRef).catch(() => [null, null] as const),
    epochColFromCtx(db, ctx, "gl_balances")
      .where("officeId", "==", ctx.officeId)
      .get()
      .catch(() => null),
  ]);

  const mrbProduct =
    productSnaps[0] && productSnaps[0].exists
      ? (productSnaps[0].data() as ProductGlMappingDoc)
      : null;
  const slmProduct =
    productSnaps[1] && productSnaps[1].exists
      ? (productSnaps[1].data() as ProductGlMappingDoc)
      : null;

  const balMap = new Map<string, bigint>();
  if (officeBalancesSnap) {
    for (const d of officeBalancesSnap.docs) {
      const b = d.data() as GlBalanceDoc;
      balMap.set(`${b.glCode}__${b.assetCode}`, BigInt(b.netBalanceMinor));
    }
  }

  const readBal = (glCode: string, asset: "USD" | "SPEC_UNIT" = "USD"): bigint =>
    glCode ? (balMap.get(`${glCode}__${asset}`) ?? 0n) : 0n;

  const mrbRoles = mrbProduct?.roleBindings ?? {};
  const slmRoles = slmProduct?.roleBindings ?? {};

  const inventoryGlCode = mrbRoles.INVENTORY_ASSET ?? "";
  const receivableControlGlCode = mrbRoles.RECEIVABLE_CONTROL ?? "";
  const deferredMarginRecvGlCode = mrbRoles.DEFERRED_MARGIN_RECV ?? "";
  const unearnedMarginGlCode = mrbRoles.UNEARNED_MARGIN ?? "";
  const recognizedMarginGlCode = mrbRoles.RECOGNIZED_MARGIN_INCOME ?? "";
  const lossAllowanceGlCode = mrbRoles.LOSS_ALLOWANCE ?? "";
  const charityTazirGlCode = mrbRoles.CHARITY_TAZIR_POOL ?? "";
  const overpaymentSuspenseGlCode = mrbRoles.OVERPAYMENT_SUSPENSE ?? "";

  const controlBalances = {
    inventoryGlCode,
    inventoryMinor: readBal(inventoryGlCode),
    receivableControlGlCode,
    receivableControlMinor: readBal(receivableControlGlCode),
    deferredMarginRecvGlCode,
    deferredMarginRecvMinor: readBal(deferredMarginRecvGlCode),
    unearnedMarginGlCode,
    unearnedMarginMinor: readBal(unearnedMarginGlCode),
    recognizedMarginGlCode,
    recognizedMarginMinor: readBal(recognizedMarginGlCode),
    lossAllowanceGlCode,
    lossAllowanceMinor: readBal(lossAllowanceGlCode),
    charityTazirGlCode,
    charityTazirMinor: readBal(charityTazirGlCode),
  };

  const provisionExpenseGlCode = mrbRoles.PROVISION_EXPENSE ?? "";
  const writeOffExpenseGlCode = mrbRoles.WRITE_OFF_EXPENSE ?? "";
  const tawidhReceivableGlCode = mrbRoles.TAWIDH_RECEIVABLE ?? "";
  const tawidhRecoveryIncomeGlCode = mrbRoles.TAWIDH_RECOVERY_INCOME ?? "";
  const badDebtRecoveryGlCode = mrbRoles.BAD_DEBT_RECOVERY ?? "";

  const lifecycleBalances = {
    provisionExpenseGlCode,
    provisionExpenseMinor: readBal(provisionExpenseGlCode),
    writeOffExpenseGlCode,
    writeOffExpenseMinor: readBal(writeOffExpenseGlCode),
    tawidhReceivableGlCode,
    tawidhReceivableMinor: readBal(tawidhReceivableGlCode),
    tawidhRecoveryIncomeGlCode,
    tawidhRecoveryIncomeMinor: readBal(tawidhRecoveryIncomeGlCode),
    badDebtRecoveryGlCode,
    badDebtRecoveryMinor: readBal(badDebtRecoveryGlCode),
  };

  const salamAdvanceGlCode = slmRoles.SALAM_ADVANCE ?? "";
  const salamInventoryGlCode = slmRoles.SALAM_INVENTORY ?? "";
  const specControlGlCode = slmRoles.SALAM_SPEC_CONTROL ?? "";
  const specMemoGlCode = slmRoles.SALAM_SPEC_MEMO ?? "";
  const multiAssetBridgeGlCode = slmRoles.MULTI_ASSET_BRIDGE ?? "";

  const salamControlBalances = {
    salamAdvanceGlCode,
    salamAdvanceMinor: readBal(salamAdvanceGlCode, "USD").toString(10),
    salamInventoryGlCode,
    salamInventoryMinor: readBal(salamInventoryGlCode, "USD").toString(10),
    specControlGlCode,
    specControlMinor: readBal(specControlGlCode, "SPEC_UNIT").toString(10),
    specMemoGlCode,
    specMemoMinor: readBal(specMemoGlCode, "SPEC_UNIT").toString(10),
    multiAssetBridgeGlCode,
    multiAssetBridgeUsdMinor: readBal(multiAssetBridgeGlCode, "USD").toString(10),
    multiAssetBridgeSpecMinor: readBal(
      multiAssetBridgeGlCode,
      "SPEC_UNIT"
    ).toString(10),
  };

  const tradingGainGlCode = slmRoles.SALAM_TRADING_GAIN ?? "";
  const operatingLossGlCode = slmRoles.OPERATING_LOSS_EXPENSE ?? "";
  const cashVaultGlCode = slmRoles.FUND_SOURCE ?? "";
  const correspondentBankGlCode =
    slmProduct?.paymentTypeOverrides?.WIRE ?? cashVaultGlCode;

  const salamPartBBalances = {
    tradingGainGlCode,
    tradingGainMinor: readBal(tradingGainGlCode, "USD").toString(10),
    operatingLossGlCode,
    operatingLossMinor: readBal(operatingLossGlCode, "USD").toString(10),
    correspondentBankGlCode,
    correspondentBankMinor: readBal(correspondentBankGlCode, "USD").toString(10),
    cashVaultGlCode,
    cashVaultMinor: readBal(cashVaultGlCode, "USD").toString(10),
  };

  const officeLots = allInventoryLots.filter((l) => l.officeId === ctx.officeId);
  const activeCustomers = parties
    .filter((p) => p.partyType === "CUSTOMER" && p.kycStatus === "ACTIVE")
    .map((p) => ({
      partyId: p.partyId,
      legalName: p.legalName,
      officeId: p.officeId,
      solvencyStatus: p.solvencyStatus,
      singleObligorOverrideLimitMinor: p.singleObligorOverrideLimitMinor,
    }));

  const eligibleSalamSellers = parties
    .filter(
      (p) =>
        p.kycStatus === "ACTIVE" &&
        (p.partyType === "CUSTOMER" ||
          (p.partyType === "SUPPLIER" &&
            p.supplierProfile?.verificationStatus === "VERIFIED"))
    )
    .map((p) => ({
      partyId: p.partyId,
      legalName: p.legalName,
      partyType: p.partyType,
    }));

  const depositAccounts = allDepositAccounts
    .filter((a) => a.assetCode === "USD" && a.status === "ACTIVE")
    .map((a) => ({
      accountId: a.accountId,
      accountNumber: a.accountNumber,
      partyId: a.partyId,
      availableBalanceMinor: a.availableBalanceMinor,
      ledgerBalanceMinor: a.ledgerBalanceMinor,
      status: a.status,
    }));

  const openTellerSessions = allTellerSessions
    .filter((s) => s.status === "OPEN")
    .map((s) => ({
      sessionId: s.sessionId,
      tellerUserId: s.tellerUserId,
      expectedCashMinor: s.expectedCashMinor,
      businessDate: s.businessDate,
    }));

  const defaultFirstDueDate = addMonthsClamped(ctx.businessDate, 1);
  const defaultSalamMaturityDate = addMonthsClamped(ctx.businessDate, 3);

  return serializeBigInts({
    tenantId: ctx.tenantId,
    epochId: ctx.epochId,
    officeId: ctx.officeId,
    actorId: ctx.actorId,
    role: ctx.role,
    businessDate: ctx.businessDate,
    dayStatus: ctx.dayStatus,
    defaultFirstDueDate,
    defaultSalamMaturityDate,
    murabahaAccountingRegime: mrbProduct?.accountingRegime ?? "ACCRUAL_PERIODIC",
    murabahaProductStatus: mrbProduct?.status ?? "ACTIVE",
    contracts,
    installments,
    transactions,
    inventoryLots: officeLots,
    activeCustomers,
    eligibleSalamSellers,
    depositAccounts,
    openTellerSessions,
    overpaymentSuspenseGlCode,
    overpaymentSuspenseMinor: readBal(overpaymentSuspenseGlCode).toString(10),
    controlBalances,
    overdueEvents,
    lifecycleBalances,
    salamContracts,
    salamDeliveries,
    salamControlBalances,
    salamSpotSales,
    salamPartBBalances,
  });
}

export async function getContractsWorkbenchDataAction(): Promise<
  ActionResult<Awaited<ReturnType<typeof loadContractsWorkbenchState>>>
> {
  try {
    const ctx = await getExecutionContext();
    const state = await loadContractsWorkbenchState(ctx);
    return { ok: true, data: state };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function executeMurabahaContractAction(input: {
  partyId: string;
  lotId: string;
  qtyStr: string;
  marginStr: string;
  installmentCount: number;
  firstDueDate: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    contractId?: string;
    contract?: MurabahaContractDoc;
    installments?: MurabahaInstallmentDoc[];
    originationTx?: MurabahaTransactionDoc;
    costPriceMinor?: string;
    marginMinor?: string;
    totalSalePriceMinor?: string;
    journalEntryId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const qtyMinor = parseMinor(input.qtyStr, "SPEC_UNIT");
    const marginMinor = parseMinor(input.marginStr, "USD");
    const idemKey = `mrb-exec-${input.partyId.trim()}-${randomUUID()}`;

    const preview = await previewMurabahaOriginationTotal(
      ctx,
      input.lotId,
      qtyMinor,
      marginMinor
    );
    const thresholdEvalMinor = preview
      ? preview.totalSalePriceMinor
      : marginMinor;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EXECUTE",
      {
        officeId: ctx.officeId,
        partyId: input.partyId.trim(),
        lotId: input.lotId.trim(),
        qtyMinor: qtyMinor.toString(10),
        marginMinor: marginMinor.toString(10),
        installmentCount: Number(input.installmentCount),
        firstDueDate: input.firstDueDate.trim(),
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: thresholdEvalMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/procurement");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          contractId?: string;
          contract?: MurabahaContractDoc;
          installments?: MurabahaInstallmentDoc[];
          originationTx?: MurabahaTransactionDoc;
          costPriceMinor?: string;
          marginMinor?: string;
          totalSalePriceMinor?: string;
          journalEntryId?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        contractId: res?.contractId,
        contract: res?.contract,
        installments: res?.installments,
        originationTx: res?.originationTx,
        costPriceMinor: res?.costPriceMinor,
        marginMinor: res?.marginMinor,
        totalSalePriceMinor: res?.totalSalePriceMinor,
        journalEntryId: res?.journalEntryId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function repayMurabahaContractAction(input: {
  contractId: string;
  amountStr: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    txId?: string;
    journalEntryId?: string;
    allocatedPrincipalMinor?: string;
    allocatedMarginMinor?: string;
    allocatedTawidhMinor?: string;
    overpaymentSuspenseMinor?: string;
    contractStatus?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, "USD");
    const idemKey = `mrb-repay-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REPAY",
      {
        contractId: input.contractId.trim(),
        amountMinor: amountMinor.toString(10),
        paymentType: input.paymentType,
        sourceAccountId: input.sourceAccountId?.trim() || undefined,
        tellerSessionId: input.tellerSessionId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          txId?: string;
          journalEntryId?: string;
          allocatedPrincipalMinor?: string;
          allocatedMarginMinor?: string;
          allocatedTawidhMinor?: string;
          overpaymentSuspenseMinor?: string;
          contractStatus?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        txId: res?.txId,
        journalEntryId: res?.journalEntryId,
        allocatedPrincipalMinor: res?.allocatedPrincipalMinor,
        allocatedMarginMinor: res?.allocatedMarginMinor,
        allocatedTawidhMinor: res?.allocatedTawidhMinor,
        overpaymentSuspenseMinor: res?.overpaymentSuspenseMinor,
        contractStatus: res?.contractStatus,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function earlySettleMurabahaAction(input: {
  contractId: string;
  ibraRebateStr: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    txId?: string;
    journalEntryId?: string;
    netPayoffMinor?: string;
    ibraRebateMinor?: string;
    recognizedFinalMarginMinor?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const ibraRebateMinor = parseMinor(input.ibraRebateStr || "0.00", "USD");
    const idemKey = `mrb-ibra-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:EARLY_SETTLE",
      {
        contractId: input.contractId.trim(),
        ibraRebateMinor: ibraRebateMinor.toString(10),
        paymentType: input.paymentType,
        sourceAccountId: input.sourceAccountId?.trim() || undefined,
        tellerSessionId: input.tellerSessionId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: ibraRebateMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          txId?: string;
          journalEntryId?: string;
          netPayoffMinor?: string;
          ibraRebateMinor?: string;
          recognizedFinalMarginMinor?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        txId: res?.txId,
        journalEntryId: res?.journalEntryId,
        netPayoffMinor: res?.netPayoffMinor,
        ibraRebateMinor: res?.ibraRebateMinor,
        recognizedFinalMarginMinor: res?.recognizedFinalMarginMinor,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function reverseMurabahaTxAction(input: {
  contractId: string;
  targetTxId: string;
  reason: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    reversalTxId?: string;
    mirrorJournalEntryId?: string;
    contractStatus?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const targetTxId = input.targetTxId.trim();
    const idemKey = `mrb-rev-${targetTxId}-${randomUUID()}`;
    const lookedUpAmt = await lookupMurabahaTransactionAmountMinor(
      ctx,
      targetTxId
    );

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:REVERSE_TX",
      {
        contractId: input.contractId.trim(),
        targetTxId,
        reason: input.reason.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: lookedUpAmt ?? 0n,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          reversalTxId?: string;
          mirrorJournalEntryId?: string;
          contractStatus?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        reversalTxId: res?.reversalTxId,
        mirrorJournalEntryId: res?.mirrorJournalEntryId,
        contractStatus: res?.contractStatus,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function accrueMurabahaMarginAction(input: {
  contractId: string;
  accrueNextUnaccrued?: boolean;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    accruedDeltaMinor?: string;
    installmentsAccrued?: number;
    journalEntryId?: string | null;
    txId?: string | null;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `mrb-accrue-${input.contractId.trim()}-${randomUUID()}`;
    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      {
        contractId: input.contractId.trim(),
        accrueNextUnaccrued: Boolean(input.accrueNextUnaccrued),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          accruedDeltaMinor?: string;
          installmentsAccrued?: number;
          journalEntryId?: string | null;
          txId?: string | null;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        accruedDeltaMinor: res?.accruedDeltaMinor,
        installmentsAccrued: res?.installmentsAccrued,
        journalEntryId: res?.journalEntryId ?? null,
        txId: res?.txId ?? null,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function provisionMurabahaParAction(input: {
  contractId: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    daysPastDue?: number;
    parBucket?: string;
    rateBps?: number;
    targetAllowanceMinor?: string;
    previousAllowanceMinor?: string;
    deltaMinor?: string;
    journalEntryId?: string | null;
    overdueInstallmentsMarked?: number;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `mrb-par-${input.contractId.trim()}-${randomUUID()}`;
    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:PROVISION_PAR",
      {
        contractId: input.contractId.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          daysPastDue?: number;
          parBucket?: string;
          rateBps?: number;
          targetAllowanceMinor?: string;
          previousAllowanceMinor?: string;
          deltaMinor?: string;
          journalEntryId?: string | null;
          overdueInstallmentsMarked?: number;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        daysPastDue: res?.daysPastDue,
        parBucket: res?.parBucket,
        rateBps: res?.rateBps,
        targetAllowanceMinor: res?.targetAllowanceMinor,
        previousAllowanceMinor: res?.previousAllowanceMinor,
        deltaMinor: res?.deltaMinor,
        journalEntryId: res?.journalEntryId ?? null,
        overdueInstallmentsMarked: res?.overdueInstallmentsMarked,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function applyMurabahaOverdueAction(input: {
  contractId: string;
  policyMode: OverduePolicyMode;
  amountStr: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  solvencyVerified?: boolean;
  actualCostEvidenceRef?: string;
  verifiedDirectCostStr?: string;
  collectImmediately?: boolean;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    eventId?: string;
    txId?: string;
    journalEntryId?: string;
    policyMode?: OverduePolicyMode;
    amountMinor?: string;
    creditGlCode?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, "USD");
    const verifiedDirectCostMinor =
      input.verifiedDirectCostStr && input.verifiedDirectCostStr.trim().length > 0
        ? parseMinor(input.verifiedDirectCostStr, "USD").toString(10)
        : undefined;
    const idemKey = `mrb-overdue-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:APPLY_OVERDUE",
      {
        contractId: input.contractId.trim(),
        policyMode: input.policyMode,
        amountMinor: amountMinor.toString(10),
        paymentType: input.paymentType,
        sourceAccountId: input.sourceAccountId?.trim() || undefined,
        tellerSessionId: input.tellerSessionId?.trim() || undefined,
        solvencyVerified: Boolean(input.solvencyVerified),
        actualCostEvidenceRef: input.actualCostEvidenceRef?.trim() || undefined,
        verifiedDirectCostMinor,
        collectImmediately: Boolean(input.collectImmediately),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          eventId?: string;
          txId?: string;
          journalEntryId?: string;
          policyMode?: OverduePolicyMode;
          amountMinor?: string;
          creditGlCode?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        eventId: res?.eventId,
        txId: res?.txId,
        journalEntryId: res?.journalEntryId,
        policyMode: res?.policyMode,
        amountMinor: res?.amountMinor,
        creditGlCode: res?.creditGlCode,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function rescheduleMurabahaAction(input: {
  contractId: string;
  newInstallmentCount: number;
  newFirstDueDate: string;
  reason: string;
  additionalMarginStr?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    supersededCount?: number;
    remainingPrincipalMinor?: string;
    remainingMarginMinor?: string;
    rescheduleCount?: number;
    txId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `mrb-resched-${input.contractId.trim()}-${randomUUID()}`;
    const additionalMarginMinor =
      input.additionalMarginStr && input.additionalMarginStr.trim().length > 0
        ? parseMinor(input.additionalMarginStr, "USD").toString(10)
        : undefined;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:RESCHEDULE",
      {
        contractId: input.contractId.trim(),
        newInstallmentCount: Number(input.newInstallmentCount),
        newFirstDueDate: input.newFirstDueDate.trim(),
        reason: input.reason.trim(),
        additionalMarginMinor,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          supersededCount?: number;
          remainingPrincipalMinor?: string;
          remainingMarginMinor?: string;
          rescheduleCount?: number;
          txId?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        supersededCount: res?.supersededCount,
        remainingPrincipalMinor: res?.remainingPrincipalMinor,
        remainingMarginMinor: res?.remainingMarginMinor,
        rescheduleCount: res?.rescheduleCount,
        txId: res?.txId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function writeOffMurabahaAction(input: {
  contractId: string;
  reason: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    writtenOffPrincipalMinor?: string;
    writtenOffMarginMinor?: string;
    allowanceUsedMinor?: string;
    shortfallExpenseMinor?: string;
    journalEntryId?: string;
    txId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `mrb-wo-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:WRITE_OFF",
      {
        contractId: input.contractId.trim(),
        reason: input.reason.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          writtenOffPrincipalMinor?: string;
          writtenOffMarginMinor?: string;
          allowanceUsedMinor?: string;
          shortfallExpenseMinor?: string;
          journalEntryId?: string;
          txId?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        writtenOffPrincipalMinor: res?.writtenOffPrincipalMinor,
        writtenOffMarginMinor: res?.writtenOffMarginMinor,
        allowanceUsedMinor: res?.allowanceUsedMinor,
        shortfallExpenseMinor: res?.shortfallExpenseMinor,
        journalEntryId: res?.journalEntryId,
        txId: res?.txId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function recoverWriteOffMurabahaAction(input: {
  contractId: string;
  recoveryAmountStr: string;
  paymentType: MurabahaPaymentType;
  sourceAccountId?: string;
  tellerSessionId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    recoveryAmountMinor?: string;
    totalRecoveredPrincipalMinor?: string;
    contractStatus?: string;
    journalEntryId?: string;
    txId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const recoveryAmountMinor = parseMinor(input.recoveryAmountStr, "USD");
    const idemKey = `mrb-rec-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
      {
        contractId: input.contractId.trim(),
        recoveryAmountMinor: recoveryAmountMinor.toString(10),
        paymentType: input.paymentType,
        sourceAccountId: input.sourceAccountId?.trim() || undefined,
        tellerSessionId: input.tellerSessionId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: recoveryAmountMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          recoveryAmountMinor?: string;
          totalRecoveredPrincipalMinor?: string;
          contractStatus?: string;
          journalEntryId?: string;
          txId?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        recoveryAmountMinor: res?.recoveryAmountMinor,
        totalRecoveredPrincipalMinor: res?.totalRecoveredPrincipalMinor,
        contractStatus: res?.contractStatus,
        journalEntryId: res?.journalEntryId,
        txId: res?.txId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function executeSalamAdvanceAction(input: {
  sellerPartyId: string;
  sku: string;
  itemName: string;
  commodityGradeSpec: string;
  warehouseId: string;
  totalAdvanceStr: string;
  contractedQtyStr: string;
  maturityDate: string;
  paymentType: SalamPaymentType;
  sellerDepositAccountId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    contractId?: string;
    journalEntryId?: string;
    totalAdvanceMinor?: string;
    contractedQtyMinor?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const totalAdvanceMinor = parseMinor(input.totalAdvanceStr, "USD");
    const contractedQtyMinor = parseMinor(input.contractedQtyStr, "SPEC_UNIT");
    const idemKey = `salam-adv-${input.sellerPartyId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_CONTRACT:EXECUTE_ADVANCE",
      {
        sellerPartyId: input.sellerPartyId.trim(),
        sku: input.sku.trim(),
        itemName: input.itemName.trim(),
        commodityGradeSpec: input.commodityGradeSpec.trim(),
        warehouseId: input.warehouseId.trim(),
        totalAdvanceMinor: totalAdvanceMinor.toString(10),
        contractedQtyMinor: contractedQtyMinor.toString(10),
        maturityDate: input.maturityDate.trim(),
        paymentType: input.paymentType,
        sellerDepositAccountId:
          input.sellerDepositAccountId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: totalAdvanceMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/procurement");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          contractId?: string;
          journalEntryId?: string;
          totalAdvanceMinor?: string;
          contractedQtyMinor?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        contractId: res?.contractId,
        journalEntryId: res?.journalEntryId,
        totalAdvanceMinor: res?.totalAdvanceMinor,
        contractedQtyMinor: res?.contractedQtyMinor,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function fulfillSalamDeliveryAction(input: {
  contractId: string;
  deliveredQtyStr: string;
  qualityInspectionRef: string;
  batchId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    deliveryId?: string;
    lotId?: string;
    journalEntryId?: string;
    deliveryMode?: string;
    deliveredQtyMinor?: string;
    costTransferMinor?: string;
    remainingQtyAfterMinor?: string;
    remainingAdvanceAfterMinor?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const deliveredQtyMinor = parseMinor(input.deliveredQtyStr, "SPEC_UNIT");
    const idemKey = `salam-del-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_CONTRACT:FULFILL_DELIVERY",
      {
        contractId: input.contractId.trim(),
        deliveredQtyMinor: deliveredQtyMinor.toString(10),
        qualityInspectionRef: input.qualityInspectionRef.trim(),
        batchId: input.batchId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: deliveredQtyMinor,
        assetCode: "SPEC_UNIT",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/procurement");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          deliveryId?: string;
          lotId?: string;
          journalEntryId?: string;
          deliveryMode?: string;
          deliveredQtyMinor?: string;
          costTransferMinor?: string;
          remainingQtyAfterMinor?: string;
          remainingAdvanceAfterMinor?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        deliveryId: res?.deliveryId,
        lotId: res?.lotId,
        journalEntryId: res?.journalEntryId,
        deliveryMode: res?.deliveryMode,
        deliveredQtyMinor: res?.deliveredQtyMinor,
        costTransferMinor: res?.costTransferMinor,
        remainingQtyAfterMinor: res?.remainingQtyAfterMinor,
        remainingAdvanceAfterMinor: res?.remainingAdvanceAfterMinor,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function spotSellSalamInventoryAction(input: {
  lotId: string;
  buyerPartyId: string;
  soldQtyStr: string;
  saleProceedsStr: string;
  paymentType: SalamPaymentType;
  buyerDepositAccountId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    saleId?: string;
    journalEntryId?: string;
    soldQtyMinor?: string;
    carryingCostMinor?: string;
    saleProceedsMinor?: string;
    outcome?: "GAIN" | "BREAKEVEN" | "LOSS";
    realizedGainMinor?: string;
    realizedLossMinor?: string;
    legsCount?: number;
    pnlGlCode?: string | null;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const soldQtyMinor = parseMinor(input.soldQtyStr, "SPEC_UNIT");
    const saleProceedsMinor = parseMinor(input.saleProceedsStr, "USD");
    const idemKey = `salam-spot-${input.lotId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_INVENTORY:SPOT_SALE",
      {
        lotId: input.lotId.trim(),
        buyerPartyId: input.buyerPartyId.trim(),
        soldQtyMinor: soldQtyMinor.toString(10),
        saleProceedsMinor: saleProceedsMinor.toString(10),
        paymentType: input.paymentType,
        buyerDepositAccountId:
          input.buyerDepositAccountId?.trim() || undefined,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: saleProceedsMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/procurement");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          saleId?: string;
          journalEntryId?: string;
          soldQtyMinor?: string;
          carryingCostMinor?: string;
          saleProceedsMinor?: string;
          outcome?: "GAIN" | "BREAKEVEN" | "LOSS";
          realizedGainMinor?: string;
          realizedLossMinor?: string;
          legsCount?: number;
          pnlGlCode?: string | null;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        saleId: res?.saleId,
        journalEntryId: res?.journalEntryId,
        soldQtyMinor: res?.soldQtyMinor,
        carryingCostMinor: res?.carryingCostMinor,
        saleProceedsMinor: res?.saleProceedsMinor,
        outcome: res?.outcome,
        realizedGainMinor: res?.realizedGainMinor,
        realizedLossMinor: res?.realizedLossMinor,
        legsCount: res?.legsCount,
        pnlGlCode: res?.pnlGlCode ?? null,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function extendSalamMaturityAction(input: {
  contractId: string;
  newMaturityDate: string;
  reason: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    contractId?: string;
    previousMaturityDate?: string;
    newMaturityDate?: string;
    extensionCount?: number;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `salam-ext-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_CONTRACT:EXTEND_MATURITY",
      {
        contractId: input.contractId.trim(),
        newMaturityDate: input.newMaturityDate.trim(),
        reason: input.reason.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          contractId?: string;
          previousMaturityDate?: string;
          newMaturityDate?: string;
          extensionCount?: number;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        contractId: res?.contractId,
        previousMaturityDate: res?.previousMaturityDate,
        newMaturityDate: res?.newMaturityDate,
        extensionCount: res?.extensionCount,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function declareSalamDefaultAction(input: {
  contractId: string;
  reason: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    contractId?: string;
    defaultMarkedDate?: string;
    defaultReason?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `salam-def-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_CONTRACT:DECLARE_DEFAULT",
      {
        contractId: input.contractId.trim(),
        reason: input.reason.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          contractId?: string;
          defaultMarkedDate?: string;
          defaultReason?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        contractId: res?.contractId,
        defaultMarkedDate: res?.defaultMarkedDate,
        defaultReason: res?.defaultReason,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function cancelSalamRefundAction(input: {
  contractId: string;
  refundPaymentType: SalamPaymentType;
  sellerDepositAccountId?: string;
  reason: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    contractId?: string;
    journalEntryId?: string;
    refundedAdvanceMinor?: string;
    cancelledQtyMinor?: string;
    fundSourceGlCode?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `salam-cancel-${input.contractId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "SALAM_CONTRACT:CANCEL_REFUND",
      {
        contractId: input.contractId.trim(),
        refundPaymentType: input.refundPaymentType,
        sellerDepositAccountId:
          input.sellerDepositAccountId?.trim() || undefined,
        reason: input.reason.trim(),
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
      }
    );

    revalidatePath("/apps/contracts");
    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          contractId?: string;
          journalEntryId?: string;
          refundedAdvanceMinor?: string;
          cancelledQtyMinor?: string;
          fundSourceGlCode?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        contractId: res?.contractId,
        journalEntryId: res?.journalEntryId,
        refundedAdvanceMinor: res?.refundedAdvanceMinor,
        cancelledQtyMinor: res?.cancelledQtyMinor,
        fundSourceGlCode: res?.fundSourceGlCode,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export type ContractsWorkbenchActionState = Awaited<
  ReturnType<typeof loadContractsWorkbenchState>
>;
