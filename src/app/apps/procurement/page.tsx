import { getRequestExecutionContext } from "@/lib/context";
import { loadProcurementWorkbenchState } from "./actions";
import {
  ProcurementWorkbench,
  type ProcurementWorkbenchState,
} from "./ProcurementWorkbench";

export const dynamic = "force-dynamic";

export default async function ProcurementPage() {
  let initialData: ProcurementWorkbenchState = {
    tenantId: "default",
    epochId: "ep_001",
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-16",
    dayStatus: "OPEN",
    purchaseOrders: [],
    grns: [],
    settlements: [],
    lots: [],
    verifiedSuppliers: [],
    controlBalances: {
      inventoryGlCode: "1410",
      inventoryBalanceMinor: "0",
      gitGlCode: "1430",
      gitBalanceMinor: "0",
      payableGlCode: "2210",
      payableBalanceMinor: "0",
      wireGlCode: "1140",
      wireBalanceMinor: "0",
      vaultGlCode: "1110",
      vaultBalanceMinor: "0",
    },
  };
  let initialError: string | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    initialData = (await loadProcurementWorkbenchState(
      ctx
    )) as unknown as ProcurementWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Unable to load Procurement & Inventory data from Firestore.";
  }

  return (
    <ProcurementWorkbench
      key={`${initialData.epochId}:${initialData.actorId}:${initialData.officeId}`}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
