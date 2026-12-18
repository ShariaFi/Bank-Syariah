import { getShellBootstrapState } from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import type { DynamicBadgeKey } from "@/lib/registry/app-registry";
import { AppLauncherGrid } from "@/components/AppLauncherGrid";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const bootstrap = await getShellBootstrapState();

  const badgeMap: Partial<Record<DynamicBadgeKey, number | string>> = {
    PENDING_APPROVALS_COUNT: bootstrap.snapshot.pendingApprovalCount,
    RECONCILIATION_HEALTH: bootstrap.firestoreConnected ? "Live" : "Offline",
  };

  return <AppLauncherGrid badgeMap={serializeBigInts(badgeMap)} />;
}
