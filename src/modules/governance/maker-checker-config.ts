import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDoc,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { AssetCode } from "@/lib/money";
import type {
  CommandExecutionMode,
  MakerCheckerConfigDoc,
  MakerCheckerPolicyMode,
  UpdateMakerCheckerConfigPayload,
} from "./types";

export interface CanonicalMakerCheckerSeedRow {
  readonly commandKey: string;
  readonly domain: string;
  readonly executionMode: CommandExecutionMode;
  readonly policyMode: MakerCheckerPolicyMode;
  readonly thresholdMinor: bigint;
  readonly thresholdAsset: AssetCode;
}

/**
 * Locked V3 Canonical 49-Key ENTITY:ACTION Command Registry & Maker-Checker Threshold Matrix.
 * ZERO spelling drift from Spec 03 Section 1.2.
 */
export const CANONICAL_MAKER_CHECKER_MATRIX: readonly CanonicalMakerCheckerSeedRow[] =
  [
    // Ledger & Rules (1–9)
    {
      commandKey: "JOURNAL:POST_MANUAL",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 500000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "JOURNAL:REVERSE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 500000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "COA:CREATE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "COA:UPDATE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "ACCOUNTING_RULE:CREATE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "GL_CLOSURE:CREATE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "GL_CLOSURE:DELETE",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "BUSINESS_DATE:ADVANCE",
      domain: "Ledger & Rules",
      executionMode: "MULTI_TX_ORCHESTRATOR",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MAKER_CHECKER:UPDATE_CONFIG",
      domain: "Ledger & Rules",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Products & Parties (10–15)
    {
      commandKey: "PRODUCT_MAPPING:UPSERT",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "OFFICE:CREATE",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PARTY:CREATE",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PARTY:TRANSITION_STATUS",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SUPPLIER:CREATE",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SUPPLIER:VERIFY",
      domain: "Products & Parties",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Procurement (16–20)
    {
      commandKey: "PROCUREMENT_PO:CREATE",
      domain: "Procurement",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PROCUREMENT_PO:APPROVE",
      domain: "Procurement",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PROCUREMENT_PO:RECEIVE_GOODS",
      domain: "Procurement",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PROCUREMENT_PO:SETTLE_SUPPLIER",
      domain: "Procurement",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 1000000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "PROCUREMENT_PO:CANCEL",
      domain: "Procurement",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Deposits & Teller (21–29)
    {
      commandKey: "TELLER_VAULT:FUND_VAULT",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "TELLER_VAULT:ALLOCATE",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "TELLER_SHIFT:OPEN",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "TELLER_SHIFT:CLOSE",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 5000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "DEPOSIT:OPEN",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "DEPOSIT:TX",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "DEPOSIT:PLACE_HOLD",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "DEPOSIT:RELEASE_HOLD",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "DEPOSIT:TRANSITION_STATUS",
      domain: "Deposits & Teller",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Murabaha (30–39)
    {
      commandKey: "MURABAHA_CONTRACT:EXECUTE",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 2500000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:REPAY",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:EARLY_SETTLE",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:REVERSE_TX",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "THRESHOLD_GATED",
      thresholdMinor: 500000n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:ACCRUE_MARGIN",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:APPLY_OVERDUE",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:PROVISION_PAR",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:RESCHEDULE",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:WRITE_OFF",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "MURABAHA_CONTRACT:RECOVER_WRITEOFF",
      domain: "Murabaha",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Salam (40–45)
    {
      commandKey: "SALAM_CONTRACT:EXECUTE_ADVANCE",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SALAM_CONTRACT:FULFILL_DELIVERY",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SALAM_INVENTORY:SPOT_SALE",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SALAM_CONTRACT:EXTEND_MATURITY",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SALAM_CONTRACT:DECLARE_DEFAULT",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "SALAM_CONTRACT:CANCEL_REFUND",
      domain: "Salam",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },

    // Investment & Equity (46–49)
    {
      commandKey: "INVESTMENT_POOL:SUBSCRIBE",
      domain: "Investment & Equity",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "INVESTMENT_POOL:REDEEM",
      domain: "Investment & Equity",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "INVESTMENT_POOL:DECLARE_DISTRIBUTION",
      domain: "Investment & Equity",
      executionMode: "SINGLE_TX_HANDLER",
      policyMode: "ALWAYS_REQUIRED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
    {
      commandKey: "INVESTMENT_POOL:SETTLE_BATCH",
      domain: "Investment & Equity",
      executionMode: "MULTI_TX_ORCHESTRATOR",
      policyMode: "DISABLED",
      thresholdMinor: 0n,
      thresholdAsset: "USD",
    },
  ] as const;

if (CANONICAL_MAKER_CHECKER_MATRIX.length !== 49) {
  throw new Error(
    `CANONICAL_MAKER_CHECKER_MATRIX integrity violation: expected 49 keys, got ${CANONICAL_MAKER_CHECKER_MATRIX.length}.`
  );
}

const DEFAULT_POLICY_BY_KEY = new Map<string, CanonicalMakerCheckerSeedRow>(
  CANONICAL_MAKER_CHECKER_MATRIX.map((row) => [row.commandKey, row])
);

/**
 * Returns the canonical default Maker-Checker policy for a commandKey so that
 * even before explicit UI seeding, 4-eyes policies are strictly enforced by default.
 */
export function getDefaultMakerCheckerConfig(
  commandKey: string
): MakerCheckerConfigDoc | null {
  const row = DEFAULT_POLICY_BY_KEY.get(commandKey);
  if (!row) return null;
  return {
    commandKey: row.commandKey,
    domain: row.domain,
    executionMode: row.executionMode,
    policyMode: row.policyMode,
    thresholdMinor: row.thresholdMinor.toString(10),
    thresholdAsset: row.thresholdAsset,
    updatedByActorId: "system_seed",
    updatedAtIso: "2026-01-15T00:00:00.000Z",
    version: 1,
  };
}

/**
 * Idempotently seeds all 49 canonical Maker-Checker config documents into the active epoch.
 */
export async function seedMakerCheckerConfigs(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<{
  seededCount: number;
  existingCount: number;
  totalCount: number;
}> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const colRef = epochColFromCtx(db, ctx, "maker_checker_configs");
  const existingSnap = await colRef.get();
  const existingKeys = new Set(existingSnap.docs.map((d) => d.id));

  const nowIso = new Date().toISOString();
  const batch = db.batch();
  let seededCount = 0;

  for (const row of CANONICAL_MAKER_CHECKER_MATRIX) {
    if (existingKeys.has(row.commandKey)) continue;
    const ref = epochDocFromCtx(
      db,
      ctx,
      "maker_checker_configs",
      row.commandKey
    );
    const doc: MakerCheckerConfigDoc = {
      commandKey: row.commandKey,
      domain: row.domain,
      executionMode: row.executionMode,
      policyMode: row.policyMode,
      thresholdMinor: row.thresholdMinor.toString(10),
      thresholdAsset: row.thresholdAsset,
      updatedByActorId: ctx.actorId,
      updatedAtIso: nowIso,
      version: 1,
    };
    batch.set(ref, doc);
    seededCount += 1;
  }

  if (seededCount > 0) {
    await batch.commit();
  }

  return {
    seededCount,
    existingCount: CANONICAL_MAKER_CHECKER_MATRIX.length - seededCount,
    totalCount: CANONICAL_MAKER_CHECKER_MATRIX.length,
  };
}

/**
 * Lists all 49 Maker-Checker policy configs (merging persisted overrides with canonical defaults
 * in deterministic canonical order).
 */
export async function listMakerCheckerConfigs(
  ctx: ExecutionContext
): Promise<{
  configs: MakerCheckerConfigDoc[];
  persistedCount: number;
}> {
  const { db } = getFirebaseAdmin();
  const snap = await epochColFromCtx(db, ctx, "maker_checker_configs").get();
  const persisted = new Map<string, MakerCheckerConfigDoc>();
  for (const doc of snap.docs) {
    persisted.set(doc.id, doc.data() as MakerCheckerConfigDoc);
  }

  const configs: MakerCheckerConfigDoc[] = CANONICAL_MAKER_CHECKER_MATRIX.map(
    (row) => {
      const stored = persisted.get(row.commandKey);
      if (stored) {
        return {
          ...stored,
          domain: stored.domain ?? row.domain,
        };
      }
      return {
        commandKey: row.commandKey,
        domain: row.domain,
        executionMode: row.executionMode,
        policyMode: row.policyMode,
        thresholdMinor: row.thresholdMinor.toString(10),
        thresholdAsset: row.thresholdAsset,
        updatedByActorId: "canonical_default",
        updatedAtIso: "2026-01-15T00:00:00.000Z",
        version: 0,
      };
    }
  );

  return {
    configs,
    persistedCount: persisted.size,
  };
}

/**
 * 2-Phase transactional handler for MAKER_CHECKER:UPDATE_CONFIG.
 */
export async function prepareUpdateMakerCheckerConfigTx(
  tx: Transaction,
  ctx: ExecutionContext,
  payload: UpdateMakerCheckerConfigPayload,
  dbOverride?: Firestore
): Promise<{
  result: MakerCheckerConfigDoc;
  commit: (tx: Transaction) => void;
}> {
  const seedRow = DEFAULT_POLICY_BY_KEY.get(payload.commandKey);
  if (!seedRow) {
    throw new BankingError(
      "UNKNOWN_COMMAND_KEY",
      400,
      `Unknown canonical commandKey "${payload.commandKey}".`
    );
  }

  if (
    payload.policyMode !== "DISABLED" &&
    payload.policyMode !== "ALWAYS_REQUIRED" &&
    payload.policyMode !== "THRESHOLD_GATED"
  ) {
    throw new BankingError(
      "INVALID_MAKER_CHECKER_POLICY",
      400,
      `Invalid policyMode "${String(payload.policyMode)}".`
    );
  }

  let thresholdBigInt: bigint;
  try {
    thresholdBigInt = BigInt(payload.thresholdMinor);
  } catch {
    throw new BankingError(
      "INVALID_MONETARY_AMOUNT",
      400,
      `Invalid thresholdMinor "${payload.thresholdMinor}".`
    );
  }
  if (thresholdBigInt < 0n) {
    throw new BankingError(
      "INVALID_MONETARY_AMOUNT",
      400,
      "Maker-Checker thresholdMinor must be >= 0."
    );
  }

  const normalizedThreshold =
    payload.policyMode === "THRESHOLD_GATED" ? thresholdBigInt : 0n;

  const db = dbOverride ?? getFirebaseAdmin().db;
  const configRef = epochDoc(
    db,
    ctx.tenantId,
    ctx.epochId,
    "maker_checker_configs",
    payload.commandKey
  );
  const snap = await tx.get(configRef);
  const currentVersion = snap.exists
    ? (snap.data() as MakerCheckerConfigDoc).version
    : 0;

  const nowIso = new Date().toISOString();
  const nextDoc: MakerCheckerConfigDoc = {
    commandKey: seedRow.commandKey,
    domain: seedRow.domain,
    executionMode: seedRow.executionMode,
    policyMode: payload.policyMode,
    thresholdMinor: normalizedThreshold.toString(10),
    thresholdAsset: payload.thresholdAsset ?? seedRow.thresholdAsset,
    updatedByActorId: ctx.actorId,
    updatedAtIso: nowIso,
    version: currentVersion + 1,
  };

  return {
    result: nextDoc,
    commit: (commitTx) => {
      commitTx.set(configRef, nextDoc);
    },
  };
}
