export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getFirebaseAdmin } from "@/lib/firebase-admin";
import { ensureActiveMetaBootstrapped } from "@/lib/context";
import { BankingError, ErrorCode } from "@/lib/errors";
import { serializeBigInts } from "@/lib/money";

const PROBE_TIMEOUT_MS = 5_000;

export async function GET(): Promise<NextResponse> {
  const startedAt = Date.now();
  try {
    const handle = getFirebaseAdmin();

    const probePromise = ensureActiveMetaBootstrapped("default");

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(
          new BankingError(
            ErrorCode.FIREBASE_HEALTH_TIMEOUT,
            503,
            "Firestore health probe timed out after 5000ms."
          )
        );
      }, PROBE_TIMEOUT_MS);
    });

    await Promise.race([probePromise, timeoutPromise]);
    const latencyMs = Date.now() - startedAt;

    return NextResponse.json(
      serializeBigInts({
        ok: true,
        projectId: handle.projectId,
        databaseId: handle.databaseId,
        credentialSource: handle.credentialSource,
        configSource: handle.projectIdSource,
        latencyMs,
        firestoreReachable: true,
      }),
      { status: 200 }
    );
  } catch (err: unknown) {
    if (err instanceof BankingError) {
      return NextResponse.json(
        serializeBigInts({
          ok: false,
          errorCode: err.code,
          message: err.message,
          remediation:
            "Verify FIREBASE_PROJECT_ID, FIREBASE_SERVICE_ACCOUNT_KEY, FIRESTORE_EMULATOR_HOST, or ADC IAM permissions for the resolved Firebase project.",
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      serializeBigInts({
        ok: false,
        errorCode: ErrorCode.FIREBASE_UNREACHABLE,
        message:
          err instanceof Error
            ? err.message
            : "Unknown Firestore connectivity error.",
        remediation:
          "Ensure Firestore API is enabled for the resolved projectId and IAM permissions (roles/datastore.user) or FIREBASE_SERVICE_ACCOUNT_KEY allow server-side reads/writes.",
      }),
      { status: 503 }
    );
  }
}
