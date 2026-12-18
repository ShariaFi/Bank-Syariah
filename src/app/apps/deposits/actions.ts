"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext, type ExecutionContext } from "@/lib/context";
import {
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import { parseMinor, serializeBigInts } from "@/lib/money";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import {
  listAccountHolds,
  listDepositAccounts,
  listDepositTransactions,
} from "@/modules/deposits/deposit-service";
import {
  computeShiftCloseVariance,
  getDepositsTellerControlBalances,
  listTellerCashEvents,
  listTellerSessions,
} from "@/modules/deposits/teller-service";
import type {
  AccountHoldDoc,
  DepositAccountDoc,
  DepositAssetCode,
  DepositProductCode,
  DepositStatusAction,
  DepositTransactionDoc,
  OperatorDepositTxType,
  TellerCashEventDoc,
  TellerSessionDoc,
} from "@/modules/deposits/types";
import { listParties } from "@/modules/parties/party-service";

type ActionResult<T> = { ok: true; data: T } | SerializedBankingError;

export async function loadDepositsWorkbenchState(ctx: ExecutionContext) {
  const [
    accounts,
    transactions,
    holds,
    tellerSessions,
    cashEvents,
    parties,
    controlBalances,
  ] = await Promise.all([
    listDepositAccounts(ctx),
    listDepositTransactions(ctx),
    listAccountHolds(ctx),
    listTellerSessions(ctx),
    listTellerCashEvents(ctx),
    listParties(ctx),
    getDepositsTellerControlBalances(ctx),
  ]);

  const activeParties = parties
    .filter((p) => p.kycStatus === "ACTIVE")
    .map((p) => ({
      partyId: p.partyId,
      legalName: p.legalName,
      partyType: p.partyType,
      officeId: p.officeId,
    }));

  return serializeBigInts({
    tenantId: ctx.tenantId,
    epochId: ctx.epochId,
    officeId: ctx.officeId,
    actorId: ctx.actorId,
    role: ctx.role,
    businessDate: ctx.businessDate,
    dayStatus: ctx.dayStatus,
    accounts,
    transactions,
    holds,
    tellerSessions,
    cashEvents,
    activeParties,
    controlBalances,
  });
}

export async function getDepositsWorkbenchDataAction(): Promise<
  ActionResult<Awaited<ReturnType<typeof loadDepositsWorkbenchState>>>
> {
  try {
    const ctx = await getExecutionContext();
    const state = await loadDepositsWorkbenchState(ctx);
    return { ok: true, data: state };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function fundVaultAction(input: {
  assetCode: DepositAssetCode;
  amountStr: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    eventId?: string;
    journalEntryId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, input.assetCode);
    const idemKey = `fund-vault-${input.assetCode}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "TELLER_VAULT:FUND_VAULT",
      {
        officeId: ctx.officeId,
        assetCode: input.assetCode,
        amountMinor: amountMinor.toString(10),
        note: input.note?.trim() || `Fund Main Vault (${input.assetCode})`,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: input.assetCode,
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/");

    const res = dispatched.result as
      | { eventId?: string; journalEntryId?: string }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        eventId: res?.eventId,
        journalEntryId: res?.journalEntryId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function openTellerShiftAction(input: {
  tellerUserId: string;
  isFullDay: boolean;
  shiftStartTime?: string;
  shiftEndTime?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    session?: TellerSessionDoc;
    sessionId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `open-shift-${input.tellerUserId.trim()}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:OPEN",
      {
        officeId: ctx.officeId,
        tellerUserId: input.tellerUserId.trim(),
        isFullDay: input.isFullDay,
        shiftStartTime: input.isFullDay
          ? null
          : input.shiftStartTime?.trim() || null,
        shiftEndTime: input.isFullDay
          ? null
          : input.shiftEndTime?.trim() || null,
        idempotencyKey: idemKey,
      },
      { idempotencyKey: idemKey }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/");

    const res = dispatched.result as
      | { session?: TellerSessionDoc; sessionId?: string }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        session: res?.session,
        sessionId: res?.sessionId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function allocateVaultToTellerAction(input: {
  sessionId: string;
  amountStr: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    session?: TellerSessionDoc;
    journalEntryId?: string;
    expectedCashMinor?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, "USD");
    const idemKey = `alloc-${input.sessionId}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "TELLER_VAULT:ALLOCATE",
      {
        sessionId: input.sessionId.trim(),
        amountMinor: amountMinor.toString(10),
        note: input.note?.trim() || "Vault-to-Teller float allocation",
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");

    const res = dispatched.result as
      | {
          session?: TellerSessionDoc;
          journalEntryId?: string;
          expectedCashMinor?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        session: res?.session,
        journalEntryId: res?.journalEntryId,
        expectedCashMinor: res?.expectedCashMinor,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function closeTellerShiftAction(input: {
  sessionId: string;
  declaredCashStr: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    session?: TellerSessionDoc;
    varianceMinor?: string;
    journalEntryId?: string | null;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const declaredCashMinor = parseMinor(input.declaredCashStr, "USD");
    const { varianceMinor } = await computeShiftCloseVariance(
      ctx,
      input.sessionId,
      declaredCashMinor
    );
    const idemKey = `close-shift-${input.sessionId}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "TELLER_SHIFT:CLOSE",
      {
        sessionId: input.sessionId.trim(),
        declaredCashMinor: declaredCashMinor.toString(10),
        note: input.note?.trim() || "End-of-shift physical drawer count",
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor: varianceMinor,
        assetCode: "USD",
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    const res = dispatched.result as
      | {
          session?: TellerSessionDoc;
          varianceMinor?: string;
          journalEntryId?: string | null;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        session: res?.session,
        varianceMinor: res?.varianceMinor ?? varianceMinor.toString(10),
        journalEntryId: res?.journalEntryId ?? null,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function openDepositAccountAction(input: {
  accountId?: string;
  partyId: string;
  productCode: DepositProductCode;
  initialApprovalRequired?: boolean;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    account?: DepositAccountDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `open-dep-${input.productCode}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "DEPOSIT:OPEN",
      {
        accountId: input.accountId?.trim() || undefined,
        officeId: ctx.officeId,
        partyId: input.partyId.trim(),
        productCode: input.productCode,
        initialApprovalRequired: input.initialApprovalRequired ?? false,
        note: input.note?.trim() || undefined,
        idempotencyKey: idemKey,
      },
      { idempotencyKey: idemKey }
    );

    revalidatePath("/apps/deposits");

    const res = dispatched.result as { account?: DepositAccountDoc } | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        account: res?.account,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function postDepositTxAction(input: {
  accountId: string;
  assetCode: DepositAssetCode;
  txType: OperatorDepositTxType;
  amountStr: string;
  tellerSessionId?: string;
  note?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    account?: DepositAccountDoc;
    transaction?: DepositTransactionDoc;
    journalEntryId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, input.assetCode);
    const idemKey = `dep-tx-${input.accountId}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "DEPOSIT:TX",
      {
        accountId: input.accountId.trim(),
        txType: input.txType,
        amountMinor: amountMinor.toString(10),
        tellerSessionId: input.tellerSessionId?.trim() || null,
        note: input.note?.trim() || input.txType,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: input.assetCode,
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");

    const res = dispatched.result as
      | {
          account?: DepositAccountDoc;
          transaction?: DepositTransactionDoc;
          journalEntryId?: string;
        }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        account: res?.account,
        transaction: res?.transaction,
        journalEntryId: res?.journalEntryId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function placeHoldAction(input: {
  accountId: string;
  assetCode: DepositAssetCode;
  amountStr: string;
  reason: string;
  referenceId?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    hold?: AccountHoldDoc;
    journalEntryId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const amountMinor = parseMinor(input.amountStr, input.assetCode);
    const idemKey = `hold-place-${input.accountId}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "DEPOSIT:PLACE_HOLD",
      {
        accountId: input.accountId.trim(),
        amountMinor: amountMinor.toString(10),
        reason: input.reason.trim(),
        referenceId: input.referenceId?.trim() || null,
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        amountMinor,
        assetCode: input.assetCode,
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");

    const res = dispatched.result as
      | { hold?: AccountHoldDoc; journalEntryId?: string }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        hold: res?.hold,
        journalEntryId: res?.journalEntryId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function releaseHoldAction(input: {
  holdId: string;
  assetCode: DepositAssetCode;
  releaseAmountStr?: string;
  reason?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    hold?: AccountHoldDoc;
    journalEntryId?: string;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const releaseAmountMinor =
      input.releaseAmountStr && input.releaseAmountStr.trim().length > 0
        ? parseMinor(input.releaseAmountStr, input.assetCode)
        : null;
    const idemKey = `hold-rel-${input.holdId}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "DEPOSIT:RELEASE_HOLD",
      {
        holdId: input.holdId.trim(),
        releaseAmountMinor:
          releaseAmountMinor !== null ? releaseAmountMinor.toString(10) : null,
        reason: input.reason?.trim() || "Hold release",
        idempotencyKey: idemKey,
      },
      {
        idempotencyKey: idemKey,
        ...(releaseAmountMinor !== null
          ? { amountMinor: releaseAmountMinor, assetCode: input.assetCode }
          : { assetCode: input.assetCode }),
      }
    );

    revalidatePath("/apps/deposits");
    revalidatePath("/apps/ledger");

    const res = dispatched.result as
      | { hold?: AccountHoldDoc; journalEntryId?: string }
      | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        hold: res?.hold,
        journalEntryId: res?.journalEntryId,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function transitionDepositStatusAction(input: {
  accountId: string;
  action: DepositStatusAction;
  reason?: string;
  expectedVersion?: number;
}): Promise<
  ActionResult<{
    commandId: string;
    status: string;
    account?: DepositAccountDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const idemKey = `dep-stat-${input.accountId}-${input.action}-${randomUUID()}`;

    const dispatched = await dispatchCommand(
      ctx,
      "DEPOSIT:TRANSITION_STATUS",
      {
        accountId: input.accountId.trim(),
        action: input.action,
        reason: input.reason?.trim() || null,
        expectedVersion: input.expectedVersion,
      },
      {
        idempotencyKey: idemKey,
        ...(input.expectedVersion !== undefined
          ? { expectedVersion: input.expectedVersion }
          : {}),
      }
    );

    revalidatePath("/apps/deposits");

    const res = dispatched.result as { account?: DepositAccountDoc } | undefined;

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        account: res?.account,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export type DepositsWorkbenchActionState = Awaited<
  ReturnType<typeof loadDepositsWorkbenchState>
>;
export type { TellerCashEventDoc };
