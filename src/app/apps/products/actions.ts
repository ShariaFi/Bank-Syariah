"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getExecutionContext } from "@/lib/context";
import {
  serializeBankingError,
  type SerializedBankingError,
} from "@/lib/errors";
import { getFirebaseAdmin } from "@/lib/firebase-admin";
import { serializeBigInts, type AssetCode } from "@/lib/money";
import {
  listProductGlMappingsWithValidation,
  listProductMappingRevisions,
  resolveProductGl,
  resolveProductRule,
  seedDefaultProductMappings,
} from "@/modules/accounting/product-gl.service";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import type {
  ChargeOverrideCode,
  PaymentChannelCode,
  ProductGlMappingDoc,
  ProductGlRole,
  UpsertProductMappingInput,
} from "@/modules/products/types";

type ActionResult<T> = { ok: true; data: T } | SerializedBankingError;

export async function getProductStudioDataAction(): Promise<
  ActionResult<Record<string, unknown>>
> {
  try {
    const ctx = await getExecutionContext();
    const { products, validations, glAccounts } =
      await listProductGlMappingsWithValidation(ctx);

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
        allowNeutralComparisonMode: ctx.allowNeutralComparisonMode,
        products,
        validations,
        glAccounts: glAccounts.map((g) => ({
          glCode: g.glCode,
          name: g.name,
          classification: g.classification,
          usage: g.usage,
          normalSide: g.normalSide,
          disabled: g.disabled,
          allowedAssets: g.allowedAssets,
        })),
      }) as Record<string, unknown>,
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function seedDefaultProductMappingsAction(): Promise<
  ActionResult<{
    seededCount: number;
    existingCount: number;
    totalCount: number;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const res = await seedDefaultProductMappings(ctx);
    revalidatePath("/apps/products");
    revalidatePath("/");
    return { ok: true, data: serializeBigInts(res) };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function upsertProductMappingAction(
  input: UpsertProductMappingInput & { idempotencyKey?: string }
): Promise<
  ActionResult<{
    commandId: string;
    status: "PROCESSED" | "AWAITING_APPROVAL";
    idempotentReplay: boolean;
    mapping?: ProductGlMappingDoc;
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const { idempotencyKey, ...payload } = input;
    const key =
      idempotencyKey?.trim() ||
      `PROD-UPSERT-${payload.productCode}-${randomUUID().slice(0, 8)}`;

    const dispatched = await dispatchCommand<
      UpsertProductMappingInput,
      ProductGlMappingDoc
    >(ctx, "PRODUCT_MAPPING:UPSERT", payload, {
      idempotencyKey: key,
      expectedVersion: payload.expectedVersion,
    });

    revalidatePath("/apps/products");
    revalidatePath("/apps/governance");
    revalidatePath("/");

    return {
      ok: true,
      data: serializeBigInts({
        commandId: dispatched.commandId,
        status: dispatched.status,
        idempotentReplay: dispatched.idempotentReplay,
        mapping: dispatched.result,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function simulateResolveProductGlAction(params: {
  productCode: string;
  role: ProductGlRole;
  paymentType?: PaymentChannelCode | "";
  chargeCode?: ChargeOverrideCode | "";
  assetCode?: AssetCode | "";
  executionPath?: "TRANSACTION" | "STANDALONE";
}): Promise<
  ActionResult<{
    resolved: {
      glCode: string;
      glName: string;
      classification: string;
      normalBalance: string;
      resolutionSource:
        | "CHARGE_OVERRIDE"
        | "PAYMENT_TYPE_OVERRIDE"
        | "BASE_ROLE";
      resolvedFromKey: string;
      productCode: string;
      productVersion: number;
    };
    accountingRegime: string;
    executionPath: "TRANSACTION" | "STANDALONE";
  }>
> {
  try {
    const ctx = await getExecutionContext();
    const options = {
      paymentType: params.paymentType || undefined,
      chargeCode: params.chargeCode || undefined,
      assetCode: params.assetCode || undefined,
    };
    const executionPath = params.executionPath ?? "TRANSACTION";

    if (executionPath === "STANDALONE") {
      const [resolved, accountingRegime] = await Promise.all([
        resolveProductGl(null, ctx, params.productCode, params.role, options),
        resolveProductRule(null, ctx, params.productCode),
      ]);
      return {
        ok: true,
        data: serializeBigInts({
          resolved,
          accountingRegime,
          executionPath,
        }),
      };
    }

    const { db } = getFirebaseAdmin();
    const txOut = await db.runTransaction(async (tx) => {
      const resolved = await resolveProductGl(
        tx,
        ctx,
        params.productCode,
        params.role,
        options,
        db
      );
      const accountingRegime = await resolveProductRule(
        tx,
        ctx,
        params.productCode,
        db
      );
      return { resolved, accountingRegime };
    });

    return {
      ok: true,
      data: serializeBigInts({
        resolved: txOut.resolved,
        accountingRegime: txOut.accountingRegime,
        executionPath,
      }),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function getProductRevisionsAction(
  productCode: string
): Promise<ActionResult<Record<string, unknown>[]>> {
  try {
    const ctx = await getExecutionContext();
    const revisions = await listProductMappingRevisions(ctx, productCode);
    return {
      ok: true,
      data: serializeBigInts(revisions) as Record<string, unknown>[],
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}
