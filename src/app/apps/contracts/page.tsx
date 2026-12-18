import { getRequestExecutionContext } from "@/lib/context";
import { loadContractsWorkbenchState } from "./actions";
import {
  ContractsWorkbench,
  type ContractsWorkbenchState,
} from "./ContractsWorkbench";

export const dynamic = "force-dynamic";

export default async function ContractsPage() {
  let initialError: string | null = null;
  let initialData: ContractsWorkbenchState | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    initialData = (await loadContractsWorkbenchState(
      ctx
    )) as unknown as ContractsWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Failed to load Contracts workbench data.";
    initialData = {
      tenantId: "bank-syariah",
      epochId: "ep_001",
      officeId: "HO-001",
      actorId: "maker_omar",
      role: "MAKER",
      businessDate: "2026-01-16",
      dayStatus: "OPEN",
      defaultFirstDueDate: "2026-02-16",
      defaultSalamMaturityDate: "2026-04-16",
      murabahaAccountingRegime: "ACCRUAL_PERIODIC",
      murabahaProductStatus: "ACTIVE",
      contracts: [],
      installments: [],
      transactions: [],
      inventoryLots: [],
      activeCustomers: [],
      eligibleSalamSellers: [],
      depositAccounts: [],
      openTellerSessions: [],
      overpaymentSuspenseGlCode: "",
      overpaymentSuspenseMinor: "0",
      controlBalances: {
        inventoryGlCode: "",
        inventoryMinor: "0",
        receivableControlGlCode: "",
        receivableControlMinor: "0",
        deferredMarginRecvGlCode: "",
        deferredMarginRecvMinor: "0",
        unearnedMarginGlCode: "",
        unearnedMarginMinor: "0",
        recognizedMarginGlCode: "",
        recognizedMarginMinor: "0",
        lossAllowanceGlCode: "",
        lossAllowanceMinor: "0",
        charityTazirGlCode: "",
        charityTazirMinor: "0",
      },
      overdueEvents: [],
      lifecycleBalances: {
        provisionExpenseGlCode: "",
        provisionExpenseMinor: "0",
        writeOffExpenseGlCode: "",
        writeOffExpenseMinor: "0",
        tawidhReceivableGlCode: "",
        tawidhReceivableMinor: "0",
        tawidhRecoveryIncomeGlCode: "",
        tawidhRecoveryIncomeMinor: "0",
        badDebtRecoveryGlCode: "",
        badDebtRecoveryMinor: "0",
      },
      salamContracts: [],
      salamDeliveries: [],
      salamControlBalances: {
        salamAdvanceGlCode: "",
        salamAdvanceMinor: "0",
        salamInventoryGlCode: "",
        salamInventoryMinor: "0",
        specControlGlCode: "",
        specControlMinor: "0",
        specMemoGlCode: "",
        specMemoMinor: "0",
        multiAssetBridgeGlCode: "",
        multiAssetBridgeUsdMinor: "0",
        multiAssetBridgeSpecMinor: "0",
      },
      salamSpotSales: [],
      salamPartBBalances: {
        tradingGainGlCode: "",
        tradingGainMinor: "0",
        operatingLossGlCode: "",
        operatingLossMinor: "0",
        correspondentBankGlCode: "",
        correspondentBankMinor: "0",
        cashVaultGlCode: "",
        cashVaultMinor: "0",
      },
    };
  }

  return (
    <ContractsWorkbench initialData={initialData} initialError={initialError} />
  );
}
