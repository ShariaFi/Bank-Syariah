import { getRequestExecutionContext } from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import { listOffices } from "@/modules/parties/office-service";
import { listParties } from "@/modules/parties/party-service";
import {
  PartiesWorkbench,
  type PartiesWorkbenchState,
} from "./PartiesWorkbench";

export const dynamic = "force-dynamic";

export default async function PartiesPage() {
  let initialData: PartiesWorkbenchState = {
    tenantId: "default",
    epochId: "ep_001",
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-16",
    dayStatus: "OPEN",
    offices: [],
    parties: [],
  };
  let initialError: string | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    const [offices, parties] = await Promise.all([
      listOffices(ctx),
      listParties(ctx),
    ]);

    initialData = serializeBigInts({
      tenantId: ctx.tenantId,
      epochId: ctx.epochId,
      officeId: ctx.officeId,
      actorId: ctx.actorId,
      role: ctx.role,
      businessDate: ctx.businessDate,
      dayStatus: ctx.dayStatus,
      offices,
      parties,
    }) as PartiesWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Unable to load Parties & Offices data from Firestore.";
  }

  return (
    <PartiesWorkbench
      key={`${initialData.epochId}:${initialData.actorId}:${initialData.officeId}`}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
