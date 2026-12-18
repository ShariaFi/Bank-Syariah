import { getRequestExecutionContext } from "@/lib/context";
import { loadDepositsWorkbenchState } from "./actions";
import {
  DepositsWorkbench,
  type DepositsWorkbenchState,
} from "./DepositsWorkbench";

export const dynamic = "force-dynamic";

export default async function DepositsPage() {
  let initialData: DepositsWorkbenchState = {
    tenantId: "default",
    epochId: "ep_001",
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-16",
    dayStatus: "OPEN",
    accounts: [],
    transactions: [],
    holds: [],
    tellerSessions: [],
    cashEvents: [],
    activeParties: [],
    controlBalances: {
      vaultUsdGlCode: "1110",
      vaultUsdMinor: "0",
      tellerUsdGlCode: "1120",
      tellerUsdMinor: "0",
      wadiahDepositGlCode: "2110",
      wadiahDepositMinor: "0",
      holdEscrowUsdGlCode: "2130",
      holdEscrowUsdMinor: "0",
      cashVarianceGlCode: "5210",
      cashVarianceMinor: "0",
      feeIncomeGlCode: "4210",
      feeIncomeMinor: "0",
      goldReserve: {
        officeId: "HO-001",
        vaultBullionGlCode: "1110",
        custodyLiabilityGlCode: "2120",
        holdEscrowGlCode: "2130",
        openingContraGlCode: "1930",
        vaultGoldMinor: "0",
        custodyLiabilityMinor: "0",
        holdEscrowGoldMinor: "0",
        totalCustomerGoldMinor: "0",
        proprietaryContraCreditMinor: "0",
        coverageHealthy: true,
        exactIdentityBalanced: true,
      },
    },
  };
  let initialError: string | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    initialData = (await loadDepositsWorkbenchState(
      ctx
    )) as unknown as DepositsWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Unable to load Deposits & Teller data from Firestore.";
  }

  return (
    <DepositsWorkbench
      key={`${initialData.epochId}:${initialData.actorId}:${initialData.officeId}`}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
