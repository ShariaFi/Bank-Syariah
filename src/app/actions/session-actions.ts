"use server";

import { revalidatePath } from "next/cache";
import {
  getDemoActorSession,
  setDemoActorCookie,
  type ActorSession,
  type DemoActorId,
} from "@/lib/auth";
import {
  getCoreInspectorSnapshot,
  rotateDemoEpoch,
  DEFAULT_TENANT_ID,
} from "@/lib/context";
import { serializeBankingError, type SerializedBankingError } from "@/lib/errors";
import { serializeBigInts, type SerializedBigInts } from "@/lib/money";
import type { CoreInspectorSnapshotDto } from "@/lib/registry/app-registry";

export type ActionResult<T> =
  | { readonly ok: true; readonly data: SerializedBigInts<T> }
  | SerializedBankingError;

export async function switchDemoActorAction(
  actorId: DemoActorId,
  officeId?: string
): Promise<ActionResult<ActorSession>> {
  try {
    const session = await setDemoActorCookie(actorId, officeId);
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: serializeBigInts(session),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function switchDemoOfficeAction(
  officeId: string
): Promise<ActionResult<ActorSession>> {
  try {
    const current = await getDemoActorSession();
    const session = await setDemoActorCookie(current.actorId, officeId);
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: serializeBigInts(session),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function rotateDemoEpochAction(): Promise<
  ActionResult<{
    previousEpochId: string;
    newEpochId: string;
    businessDate: string;
    cobDate: string;
    dateEpoch: number;
    version: number;
  }>
> {
  try {
    const result = await rotateDemoEpoch(DEFAULT_TENANT_ID);
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: serializeBigInts(result),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}

export async function getInspectorSnapshotAction(): Promise<
  ActionResult<CoreInspectorSnapshotDto>
> {
  try {
    const snapshot = await getCoreInspectorSnapshot(DEFAULT_TENANT_ID);
    return {
      ok: true,
      data: serializeBigInts(snapshot),
    };
  } catch (err: unknown) {
    return serializeBankingError(err);
  }
}
