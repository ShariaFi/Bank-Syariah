"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext } from "@/lib/context";
import {
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import { parseMinor, serializeBigInts } from "@/lib/money";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import { computeUnifiedClientExposure } from "@/modules/parties/exposure-service";
import {
  listOffices,
  seedDefaultOffices,
} from "@/modules/parties/office-service";
import { listParties } from "@/modules/parties/party-service";
import type {
  CreateOfficeInput,
  CreatePartyInput,
  CreateSupplierInput,
  OfficeDoc,
  OfficeScopeMode,
  PartyDoc,
  PartyKycStatus,
  PartyType,
  SolvencyStatus,
  SupplierVerificationStatus,
  TransitionPartyStatusInput,
  VerifySupplierInput,
} from "@/modules/parties/types";

type ActionResult<T> = { ok: true; data: T } | SerializedBankingError;

export async function getPartiesWorkbenchDataAction(): Promise<
  ActionResult<Record<string, unknown>>
> {
  try {
    const ctx = await getExecutionContext();
    const [offices, parties] = await Promise.all([
      listOffices(ctx),
      listParties(ctx),
    ]);

    return {
      ok: true,
      data: serializeBigInts({
        tenantId: ctx.tenantId,
        epochId: ctx.epochId,
        officeId: ctx.officeId,
        actorId: ctx.actorId,
        role: ctx.role,
        businessDate: ctx.businessDate,
        dayStatus: ctx.dayStatus,
        offices,
        parties,
      }) as Record<string, unknown>,
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function seedDefaultOfficesAction(): Promise<
  ActionResult<{
    seededCount: number;
    existingCount: number;
    totalCount: number;
    offices: OfficeDoc[];
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const res = await seedDefaultOffices(ctx);
    revalidatePath("/apps/parties");
    revalidatePath("/");
    return { ok: true, data: serializeBigInts(res) };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createOfficeAction(input: {
  officeId: string;
  name: string;
  parentOfficeId: string | null;
  openingDate: string;
  singleObligorLimitUsd: string;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    office?: OfficeDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const limitMinor = parseMinor(input.singleObligorLimitUsd, "USD").toString();

    const payload: CreateOfficeInput = {
      officeId: input.officeId.trim().toUpperCase(),
      name: input.name.trim(),
      parentOfficeId:
        input.parentOfficeId && input.parentOfficeId.trim().length > 0
          ? input.parentOfficeId.trim().toUpperCase()
          : null,
      openingDate: input.openingDate.trim(),
      singleObligorLimitMinor: limitMinor,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `OFFICE-CREATE-${payload.officeId}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<CreateOfficeInput, OfficeDoc>(
      ctx,
      "OFFICE:CREATE",
      payload,
      { idempotencyKey: key }
    );

    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        office: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createPartyAction(input: {
  partyId?: string;
  officeId: string;
  partyType: Exclude<PartyType, "SUPPLIER">;
  legalName: string;
  taxOrIdRef: string;
  solvencyStatus?: SolvencyStatus;
  singleObligorOverrideLimitUsd?: string;
  activateImmediately?: boolean;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    party?: PartyDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const rawOverride = input.singleObligorOverrideLimitUsd?.trim() ?? "";
    const overrideMinor =
      rawOverride.length > 0
        ? parseMinor(rawOverride, "USD").toString()
        : null;

    const payload: CreatePartyInput = {
      partyId: input.partyId?.trim() || undefined,
      officeId: input.officeId.trim().toUpperCase(),
      partyType: input.partyType,
      legalName: input.legalName.trim(),
      taxOrIdRef: input.taxOrIdRef.trim(),
      solvencyStatus: input.solvencyStatus ?? "SOLVENT",
      singleObligorOverrideLimitMinor: overrideMinor,
      activateImmediately: Boolean(input.activateImmediately),
    };

    const key =
      input.idempotencyKey?.trim() ||
      `PARTY-CREATE-${payload.partyId ?? payload.taxOrIdRef}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<CreatePartyInput, PartyDoc>(
      ctx,
      "PARTY:CREATE",
      payload,
      { idempotencyKey: key }
    );

    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        party: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function transitionPartyStatusAction(input: {
  partyId: string;
  targetStatus: PartyKycStatus;
  reason: string;
  solvencyStatus?: SolvencyStatus;
  transferToOfficeId?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    party?: PartyDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const payload: TransitionPartyStatusInput = {
      partyId: input.partyId.trim(),
      targetStatus: input.targetStatus,
      reason: input.reason.trim(),
      solvencyStatus: input.solvencyStatus,
      transferToOfficeId: input.transferToOfficeId?.trim() || undefined,
      expectedVersion: input.expectedVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `PARTY-TRANS-${payload.partyId}-${payload.targetStatus}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      TransitionPartyStatusInput,
      PartyDoc
    >(ctx, "PARTY:TRANSITION_STATUS", payload, {
      idempotencyKey: key,
      expectedVersion: payload.expectedVersion,
    });

    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        party: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function createSupplierAction(input: {
  partyId?: string;
  officeId: string;
  legalName: string;
  taxOrIdRef: string;
  tradeLicenseRef: string;
  settlementBankRef: string;
  allowedCommodityCategories: string[] | string;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    party?: PartyDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const categories = Array.isArray(input.allowedCommodityCategories)
      ? input.allowedCommodityCategories
      : input.allowedCommodityCategories
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean);

    const payload: CreateSupplierInput = {
      partyId: input.partyId?.trim() || undefined,
      officeId: input.officeId.trim().toUpperCase(),
      legalName: input.legalName.trim(),
      taxOrIdRef: input.taxOrIdRef.trim(),
      tradeLicenseRef: input.tradeLicenseRef.trim(),
      settlementBankRef: input.settlementBankRef.trim(),
      allowedCommodityCategories: categories,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `SUPPLIER-CREATE-${payload.partyId ?? payload.taxOrIdRef}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<CreateSupplierInput, PartyDoc>(
      ctx,
      "SUPPLIER:CREATE",
      payload,
      { idempotencyKey: key }
    );

    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        party: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function verifySupplierAction(input: {
  partyId: string;
  targetVerificationStatus: SupplierVerificationStatus;
  verificationNotes: string;
  requireFourEyes?: boolean;
  expectedVersion?: number;
  idempotencyKey?: string;
}): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    party?: PartyDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const payload: VerifySupplierInput = {
      partyId: input.partyId.trim(),
      targetVerificationStatus: input.targetVerificationStatus,
      verificationNotes: input.verificationNotes.trim(),
      requireFourEyes: input.requireFourEyes ?? true,
      expectedVersion: input.expectedVersion,
    };

    const key =
      input.idempotencyKey?.trim() ||
      `SUPPLIER-VERIFY-${payload.partyId}-${payload.targetVerificationStatus}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<VerifySupplierInput, PartyDoc>(
      ctx,
      "SUPPLIER:VERIFY",
      payload,
      {
        idempotencyKey: key,
        expectedVersion: payload.expectedVersion,
      }
    );

    revalidatePath("/apps/parties");
    revalidatePath("/apps/governance");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        party: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function getUnifiedExposureAction(params: {
  partyId: string;
  mode: OfficeScopeMode;
  officeId?: string;
  proposedAdditionalUsd?: string;
}): Promise<ActionResult<Record<string, unknown>>> {
  try {
    const ctx = await getExecutionContext();
    const rawProposed = params.proposedAdditionalUsd?.trim() ?? "";
    const proposedMinor =
      rawProposed.length > 0 ? parseMinor(rawProposed, "USD") : 0n;

    const exposure = await computeUnifiedClientExposure(
      null,
      ctx,
      params.partyId,
      {
        mode: params.mode,
        officeId: params.officeId?.trim() || undefined,
      },
      proposedMinor,
      false
    );

    return {
      ok: true,
      data: serializeBigInts(exposure) as Record<string, unknown>,
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}
