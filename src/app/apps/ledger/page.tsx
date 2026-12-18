import { getDemoActorSession } from "@/lib/auth";
import {
  BOOTSTRAP_BUSINESS_DATE,
  getRequestExecutionContext,
} from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import { getCoaRollupForOffice } from "@/modules/ledger/coa-service";
import { listJournalEntries } from "@/modules/ledger/ledger-engine";
import { listAccountingRules } from "@/modules/ledger/accounting-rules-service";
import {
  LedgerWorkbench,
  type InitialLedgerWorkbenchState,
} from "./LedgerWorkbench";

export const dynamic = "force-dynamic";

export default async function LedgerPage() {
  const session = await getDemoActorSession();

  let initialState: InitialLedgerWorkbenchState;
  try {
    const ctx = await getRequestExecutionContext();
    const [rollup, journals, rules] = await Promise.all([
      getCoaRollupForOffice(ctx, ctx.officeId, "USD"),
      listJournalEntries(ctx, { officeId: ctx.officeId, limit: 100 }),
      listAccountingRules(ctx),
    ]);

    initialState = serializeBigInts({
      officeId: ctx.officeId,
      businessDate: ctx.businessDate,
      epochId: ctx.epochId,
      assetCode: "USD" as const,
      totalAccounts: rollup.totalAccounts,
      headerCount: rollup.headerCount,
      detailCount: rollup.detailCount,
      tree: rollup.tree,
      accounts: rollup.accounts,
      journals,
      rules,
      loadError: null,
    }) as unknown as InitialLedgerWorkbenchState;
  } catch (err: unknown) {
    initialState = {
      officeId: session.officeId,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      epochId: "ep_001",
      assetCode: "USD",
      totalAccounts: 0,
      headerCount: 0,
      detailCount: 0,
      tree: [],
      accounts: [],
      journals: [],
      rules: [],
      loadError:
        err instanceof Error
          ? err.message
          : "Firestore connection unavailable.",
    };
  }

  return <LedgerWorkbench initialState={initialState} />;
}
