"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext } from "@/lib/context";
import {
  BankingError,
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import {
  parseMinor,
  serializeBigInts,
  type AssetCode,
  type SerializedBigInts,
} from "@/lib/money";
import { epochDocFromCtx, getFirebaseAdmin } from "@/lib/firebase-admin";
import {
  getCoaRollupForOffice,
  seedCanonicalCoa,
} from "@/modules/ledger/coa-service";
import { listJournalEntries } from "@/modules/ledger/ledger-engine";
import {
  expandAccountingRuleTemplate,
  listAccountingRules,
  updateAccountingRule,
} from "@/modules/ledger/accounting-rules-service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import type {
  JournalPostManualCommandPayload,
  JournalReverseCommandPayload,
} from "@/lib/registry/command-handlers";
import type {
  AccountingRuleDoc,
  AllowedAssetSpec,
  CoaRollupNode,
  GlAccountDoc,
  GlClassification,
  GlUsage,
  JournalEntryDoc,
  JournalSide,
  NormalSide,
} from "@/modules/ledger/types";

export type LedgerActionResult<T> =
  | { readonly ok: true; readonly data: SerializedBigInts<T> }
  | SerializedBankingError;

export interface LedgerWorkbenchPayload {
  readonly officeId: string;
  readonly businessDate: string;
  readonly epochId: string;
  readonly assetCode: AssetCode;
  readonly totalAccounts: number;
  readonly headerCount: number;
  readonly detailCount: number;
  readonly tree: CoaRollupNode[];
  readonly accounts: GlAccountDoc[];
  readonly journals: JournalEntryDoc[];
  readonly rules: AccountingRuleDoc[];
}

export async function getLedgerWorkbenchDataAction(
  assetCode: AssetCode = "USD",
  officeIdOverride?: string
): Promise<LedgerActionResult<LedgerWorkbenchPayload>> {
  try {
    const ctx = await getExecutionContext();
    const effectiveOffice = officeIdOverride?.trim() || ctx.officeId;

    const [rollup, journals, rules] = await Promise.all([
      getCoaRollupForOffice(ctx, effectiveOffice, assetCode),
      listJournalEntries(ctx, { officeId: effectiveOffice, limit: 100 }),
      listAccountingRules(ctx),
    ]);

    return {
      ok: true,
      data: serializeBigInts({
        officeId: effectiveOffice,
        businessDate: ctx.businessDate,
        epochId: ctx.epochId,
        assetCode,
        totalAccounts: rollup.totalAccounts,
        headerCount: rollup.headerCount,
        detailCount: rollup.detailCount,
        tree: rollup.tree,
        accounts: rollup.accounts,
        journals,
        rules,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function seedCanonicalCoaAction(): Promise<
  LedgerActionResult<{
    seededCount: number;
    existingCount: number;
    totalCount: number;
    headerCount: number;
    detailCount: number;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const res = await seedCanonicalCoa(ctx);
    revalidatePath("/apps/ledger");
    return {
      ok: true,
      data: serializeBigInts(res),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createGlAccountAction(input: {
  glCode: string;
  name: string;
  parentId: string | null;
  classification: GlClassification;
  usage: GlUsage;
  normalSide: NormalSide;
  manualEntriesAllowed: boolean;
  allowedAssets: AllowedAssetSpec[];
  tagCode?: string | null;
  description?: string | null;
  idempotencyKey?: string;
}): Promise<
  LedgerActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    account?: GlAccountDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const dispatched = await dispatchCommand<typeof input, GlAccountDoc>(
      ctx,
      "COA:CREATE",
      input,
      {
        idempotencyKey:
          input.idempotencyKey?.trim() || `COA-CREATE-${randomUUID()}`,
      }
    );
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        account: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function updateGlAccountAction(input: {
  glCode: string;
  name?: string;
  parentId?: string | null;
  usage?: GlUsage;
  manualEntriesAllowed?: boolean;
  disabled?: boolean;
  allowedAssets?: AllowedAssetSpec[];
  tagCode?: string | null;
  description?: string | null;
  idempotencyKey?: string;
}): Promise<
  LedgerActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    account?: GlAccountDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const dispatched = await dispatchCommand<typeof input, GlAccountDoc>(
      ctx,
      "COA:UPDATE",
      input,
      {
        idempotencyKey:
          input.idempotencyKey?.trim() || `COA-UPDATE-${randomUUID()}`,
      }
    );
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        account: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function postManualJournalAction(input: {
  description: string;
  effectiveDate?: string;
  accountingRuleId?: string | null;
  idempotencyKey?: string;
  legs: Array<{
    glCode: string;
    assetCode: AssetCode;
    side: JournalSide;
    amountDecimal: string;
    memo?: string;
  }>;
}): Promise<
  LedgerActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    entryId?: string;
    idempotentReplay: boolean;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const description = input.description.trim();
    if (!description) {
      throw new BankingError(
        "MISSING_JOURNAL_DESCRIPTION",
        400,
        "Journal entry description is required."
      );
    }

    const parsedLegs = input.legs.map((leg) => {
      const amountMinor = parseMinor(leg.amountDecimal, leg.assetCode);
      return {
        glCode: leg.glCode.trim(),
        assetCode: leg.assetCode,
        side: leg.side,
        amountMinor,
        memo: leg.memo?.trim() || undefined,
      };
    });

    // Compute Maker-Checker evaluated amount (total USD debit minor, or max asset debit total)
    const debitByAsset = new Map<AssetCode, bigint>();
    for (const leg of parsedLegs) {
      if (leg.side === "DEBIT") {
        debitByAsset.set(
          leg.assetCode,
          (debitByAsset.get(leg.assetCode) ?? 0n) + leg.amountMinor
        );
      }
    }
    let thresholdEvalAmount = debitByAsset.get("USD") ?? 0n;
    let thresholdAsset: AssetCode = "USD";
    if (thresholdEvalAmount === 0n && debitByAsset.size > 0) {
      const [firstAsset, firstTotal] = Array.from(debitByAsset.entries())[0];
      thresholdAsset = firstAsset;
      thresholdEvalAmount = firstTotal;
    }

    const idemKey = input.idempotencyKey?.trim() || `MANUAL-${randomUUID()}`;
    const commandPayload: JournalPostManualCommandPayload = {
      idempotencyKey: idemKey,
      sourceModule: input.accountingRuleId ? "ACCOUNTING_RULE" : "MANUAL",
      accountingRuleId: input.accountingRuleId?.trim() || undefined,
      effectiveDate: input.effectiveDate?.trim() || ctx.businessDate,
      officeId: ctx.officeId,
      isManual: true,
      description,
      legs: parsedLegs.map((l) => ({
        glCode: l.glCode,
        assetCode: l.assetCode,
        side: l.side,
        amountMinor: l.amountMinor.toString(10),
        memo: l.memo,
      })),
    };

    const dispatched = await dispatchCommand<
      JournalPostManualCommandPayload,
      { entryId: string; idempotentReplay: boolean }
    >(ctx, "JOURNAL:POST_MANUAL", commandPayload, {
      idempotencyKey: idemKey,
      amountMinor: thresholdEvalAmount,
      assetCode: thresholdAsset,
    });

    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        entryId: dispatched.result?.entryId,
        idempotentReplay: dispatched.idempotentReplay,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function reverseJournalEntryAction(input: {
  originalEntryId: string;
  reason: string;
  idempotencyKey?: string;
}): Promise<
  LedgerActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    reversalEntryId?: string;
    originalEntryId: string;
    idempotentReplay: boolean;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const reason = input.reason.trim();
    if (!reason) {
      throw new BankingError(
        "MISSING_REVERSAL_REASON",
        400,
        "A reason is required to post a mirror reversal."
      );
    }

    const originalEntryId = input.originalEntryId.trim();
    const { db } = getFirebaseAdmin();
    const origSnap = await epochDocFromCtx(
      db,
      ctx,
      "journal_entries",
      originalEntryId
    ).get();
    let evalAmount = 0n;
    let evalAsset: AssetCode = "USD";
    if (origSnap.exists) {
      const orig = origSnap.data() as JournalEntryDoc;
      if (orig.assetTotals?.USD?.debitMinor) {
        evalAmount = BigInt(orig.assetTotals.USD.debitMinor);
      } else {
        const firstEntry = Object.entries(orig.assetTotals ?? {})[0];
        if (firstEntry) {
          evalAsset = firstEntry[0] as AssetCode;
          evalAmount = BigInt(firstEntry[1].debitMinor);
        }
      }
    }

    const idemKey = input.idempotencyKey?.trim() || `REV-${randomUUID()}`;
    const commandPayload: JournalReverseCommandPayload = {
      originalEntryId,
      reason,
      idempotencyKey: idemKey,
      reversalDate: ctx.businessDate,
    };

    const dispatched = await dispatchCommand<
      JournalReverseCommandPayload,
      {
        reversalEntryId: string;
        originalEntryId: string;
        idempotentReplay: boolean;
      }
    >(ctx, "JOURNAL:REVERSE", commandPayload, {
      idempotencyKey: idemKey,
      amountMinor: evalAmount,
      assetCode: evalAsset,
    });

    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        reversalEntryId: dispatched.result?.reversalEntryId,
        originalEntryId,
        idempotentReplay: dispatched.idempotentReplay,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createAccountingRuleAction(input: {
  ruleId?: string;
  name: string;
  officeId?: string | null;
  debitGlCode?: string | null;
  debitTagCode?: string | null;
  allowMultipleDebits?: boolean;
  creditGlCode?: string | null;
  creditTagCode?: string | null;
  allowMultipleCredits?: boolean;
  description?: string | null;
  idempotencyKey?: string;
}): Promise<
  LedgerActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    rule?: AccountingRuleDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const dispatched = await dispatchCommand<typeof input, AccountingRuleDoc>(
      ctx,
      "ACCOUNTING_RULE:CREATE",
      input,
      {
        idempotencyKey:
          input.idempotencyKey?.trim() || `RULE-CREATE-${randomUUID()}`,
      }
    );
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        rule: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function toggleAccountingRuleAction(
  ruleId: string,
  disabled: boolean
): Promise<LedgerActionResult<AccountingRuleDoc>> {
  try {
    const ctx = await getExecutionContext();
    const updated = await updateAccountingRule(ctx, { ruleId, disabled });
    revalidatePath("/apps/ledger");
    return {
      ok: true,
      data: serializeBigInts(updated),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function expandAccountingRuleAction(ruleId: string): Promise<
  LedgerActionResult<{
    rule: AccountingRuleDoc;
    eligibleDebitAccounts: GlAccountDoc[];
    eligibleCreditAccounts: GlAccountDoc[];
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const expanded = await expandAccountingRuleTemplate(ctx, ruleId);
    return {
      ok: true,
      data: serializeBigInts(expanded),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}
