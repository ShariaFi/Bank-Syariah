import { getRequestExecutionContext } from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import { EOD_COB_HOOKS } from "@/modules/governance/business-date-service";
import {
  listCommandSources,
  loadAuditLogsAndVerifyChain,
} from "@/modules/governance/command-pipeline";
import { listGlClosures } from "@/modules/governance/gl-closure-service";
import { listMakerCheckerConfigs } from "@/modules/governance/maker-checker-config";
import {
  GovernanceWorkbench,
  type GovernanceWorkbenchState,
} from "./GovernanceWorkbench";

export const dynamic = "force-dynamic";

export default async function GovernancePage() {
  let initialData: GovernanceWorkbenchState = {
    tenantId: "default",
    epochId: "ep_001",
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-15",
    cobDate: "2026-01-14",
    dateEpoch: 1,
    dayStatus: "OPEN",
    commands: [],
    pendingCount: 0,
    auditLogs: [],
    auditVerification: {
      valid: true,
      totalEntries: 0,
      headAuditSeq: 0,
      headEntryHash: "GENESIS",
      checkedAtIso: new Date().toISOString(),
      brokenAtSeq: null,
      brokenReason: null,
    },
    closures: [],
    latestByOffice: {},
    policies: [],
    persistedPolicyCount: 0,
    registeredCobHooksCount: EOD_COB_HOOKS.length,
  };
  let initialError: string | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    const [commands, auditBundle, closureData, policyData] =
      await Promise.all([
        listCommandSources(ctx, { limit: 150 }),
        loadAuditLogsAndVerifyChain(ctx, 150),
        listGlClosures(ctx),
        listMakerCheckerConfigs(ctx),
      ]);
    const { auditLogs, auditVerification } = auditBundle;

    const pendingCount = commands.filter(
      (c) => c.status === "AWAITING_APPROVAL"
    ).length;

    initialData = serializeBigInts({
      tenantId: ctx.tenantId,
      epochId: ctx.epochId,
      officeId: ctx.officeId,
      actorId: ctx.actorId,
      role: ctx.role,
      businessDate: ctx.businessDate,
      cobDate: ctx.cobDate,
      dateEpoch: ctx.dateEpoch,
      dayStatus: ctx.dayStatus,
      commands,
      pendingCount,
      auditLogs,
      auditVerification,
      closures: closureData.closures,
      latestByOffice: closureData.latestByOffice,
      policies: policyData.configs,
      persistedPolicyCount: policyData.persistedCount,
      registeredCobHooksCount: EOD_COB_HOOKS.length,
    }) as GovernanceWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Unable to load Governance & COB data from Firestore.";
  }

  return (
    <GovernanceWorkbench
      key={`${initialData.epochId}:${initialData.actorId}:${initialData.officeId}`}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
