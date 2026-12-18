import "server-only";
import fs from "node:fs";
import path from "node:path";
import {
  initializeApp,
  getApps,
  cert,
  applicationDefault,
  type App,
  type ServiceAccount,
} from "firebase-admin/app";
import {
  getFirestore,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "./context";
import { BankingError, ErrorCode } from "./errors";

export type ProjectIdSource =
  | "ENV_FIREBASE_PROJECT_ID"
  | "ENV_GOOGLE_CLOUD_PROJECT"
  | "ENV_GCLOUD_PROJECT"
  | "SERVICE_ACCOUNT_JSON"
  | "APPLET_CONFIG_JSON"
  | "ENV_NEXT_PUBLIC_FIREBASE_PROJECT_ID";

export type DatabaseIdSource =
  | "ENV_FIREBASE_DATABASE_ID"
  | "APPLET_CONFIG_JSON"
  | "DEFAULT";

export type CredentialSource =
  | "SERVICE_ACCOUNT_RAW_JSON"
  | "SERVICE_ACCOUNT_BASE64_JSON"
  | "FIRESTORE_EMULATOR"
  | "APPLICATION_DEFAULT_CREDENTIALS";

export interface FirebaseAdminHandle {
  readonly app: App;
  readonly db: Firestore;
  readonly projectId: string;
  readonly projectIdSource: ProjectIdSource;
  readonly databaseId: string;
  readonly databaseIdSource: DatabaseIdSource;
  readonly credentialSource: CredentialSource;
  readonly initializedAtIso: string;
}

export interface FirebaseHealthResponseOk {
  readonly ok: true;
  readonly projectId: string;
  readonly databaseId: string;
  readonly credentialSource: CredentialSource;
  readonly configSource: ProjectIdSource;
  readonly latencyMs: number;
  readonly firestoreReachable: true;
}

export interface FirebaseHealthResponseError {
  readonly ok: false;
  readonly errorCode:
    | "FIREBASE_PROJECT_ID_MISSING"
    | "FIREBASE_CREDENTIAL_INVALID"
    | "FIREBASE_HEALTH_TIMEOUT"
    | "FIREBASE_UNREACHABLE";
  readonly message: string;
  readonly remediation: string;
}

declare global {
  var __CORE_BANKING_FIREBASE_ADMIN_V3__: FirebaseAdminHandle | undefined;
}

interface AppletConfigFile {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function readAppletConfigSafe(): AppletConfigFile | null {
  const candidates = [
    path.join(process.cwd(), "firebase-applet-config.json"),
    path.join(process.cwd(), "src", "firebase-applet-config.json"),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as AppletConfigFile;
        return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseServiceAccountKey(rawValue: string): {
  serviceAccount: ServiceAccount & { project_id?: string };
  source: "SERVICE_ACCOUNT_RAW_JSON" | "SERVICE_ACCOUNT_BASE64_JSON";
} {
  const trimmed = rawValue.trim();
  let jsonText: string;
  let source: "SERVICE_ACCOUNT_RAW_JSON" | "SERVICE_ACCOUNT_BASE64_JSON";

  if (trimmed.startsWith("{")) {
    jsonText = trimmed;
    source = "SERVICE_ACCOUNT_RAW_JSON";
  } else {
    jsonText = Buffer.from(trimmed, "base64").toString("utf8").trim();
    source = "SERVICE_ACCOUNT_BASE64_JSON";
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    throw new BankingError(
      ErrorCode.FIREBASE_CREDENTIAL_INVALID,
      503,
      "FIREBASE_SERVICE_ACCOUNT_KEY is neither valid JSON nor valid Base64-encoded JSON."
    );
  }

  const clientEmail =
    typeof parsed.client_email === "string" ? parsed.client_email : "";
  const privateKeyRaw =
    typeof parsed.private_key === "string" ? parsed.private_key : "";
  if (!clientEmail || !privateKeyRaw) {
    throw new BankingError(
      ErrorCode.FIREBASE_CREDENTIAL_INVALID,
      503,
      "FIREBASE_SERVICE_ACCOUNT_KEY is missing required client_email or private_key fields."
    );
  }

  const normalizedPrivateKey = privateKeyRaw.replace(/\\n/g, "\n");
  return {
    source,
    serviceAccount: {
      projectId:
        typeof parsed.project_id === "string" ? parsed.project_id : undefined,
      project_id:
        typeof parsed.project_id === "string" ? parsed.project_id : undefined,
      clientEmail,
      privateKey: normalizedPrivateKey,
    },
  };
}

export function getFirebaseAdmin(): FirebaseAdminHandle {
  if (globalThis.__CORE_BANKING_FIREBASE_ADMIN_V3__) {
    return globalThis.__CORE_BANKING_FIREBASE_ADMIN_V3__;
  }

  const appletConfig = readAppletConfigSafe();
  const rawSaKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  const parsedSa =
    rawSaKey && rawSaKey.trim().length > 0
      ? parseServiceAccountKey(rawSaKey)
      : null;

  // 1. Deterministic projectId waterfall
  let projectId: string | undefined;
  let projectIdSource: ProjectIdSource | undefined;

  if (process.env.FIREBASE_PROJECT_ID?.trim()) {
    projectId = process.env.FIREBASE_PROJECT_ID.trim();
    projectIdSource = "ENV_FIREBASE_PROJECT_ID";
  } else if (process.env.GOOGLE_CLOUD_PROJECT?.trim()) {
    projectId = process.env.GOOGLE_CLOUD_PROJECT.trim();
    projectIdSource = "ENV_GOOGLE_CLOUD_PROJECT";
  } else if (process.env.GCLOUD_PROJECT?.trim()) {
    projectId = process.env.GCLOUD_PROJECT.trim();
    projectIdSource = "ENV_GCLOUD_PROJECT";
  } else if (parsedSa?.serviceAccount.project_id?.trim()) {
    projectId = parsedSa.serviceAccount.project_id.trim();
    projectIdSource = "SERVICE_ACCOUNT_JSON";
  } else if (appletConfig?.projectId?.trim()) {
    projectId = appletConfig.projectId.trim();
    projectIdSource = "APPLET_CONFIG_JSON";
  } else if (process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim()) {
    projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID.trim();
    projectIdSource = "ENV_NEXT_PUBLIC_FIREBASE_PROJECT_ID";
  }

  if (!projectId || !projectIdSource) {
    throw new BankingError(
      ErrorCode.FIREBASE_PROJECT_ID_MISSING,
      503,
      "Unable to resolve Firebase projectId from environment, service account, or firebase-applet-config.json."
    );
  }

  // 2. Deterministic databaseId waterfall
  let databaseId = "(default)";
  let databaseIdSource: DatabaseIdSource = "DEFAULT";
  if (process.env.FIREBASE_DATABASE_ID?.trim()) {
    databaseId = process.env.FIREBASE_DATABASE_ID.trim();
    databaseIdSource = "ENV_FIREBASE_DATABASE_ID";
  } else if (appletConfig?.firestoreDatabaseId?.trim()) {
    databaseId = appletConfig.firestoreDatabaseId.trim();
    databaseIdSource = "APPLET_CONFIG_JSON";
  }

  // 3. Deterministic credential waterfall
  let credentialSource: CredentialSource;
  const existingApps = getApps();
  let app = existingApps.length > 0 ? existingApps[0] : undefined;

  if (parsedSa) {
    credentialSource = parsedSa.source;
    if (!app) {
      app = initializeApp({
        projectId,
        credential: cert(parsedSa.serviceAccount),
      });
    }
  } else if (process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    credentialSource = "FIRESTORE_EMULATOR";
    if (!app) {
      app = initializeApp({ projectId });
    }
  } else {
    credentialSource = "APPLICATION_DEFAULT_CREDENTIALS";
    if (!app) {
      app = initializeApp({
        projectId,
        credential: applicationDefault(),
      });
    }
  }

  const db =
    databaseId === "(default)"
      ? getFirestore(app)
      : getFirestore(app, databaseId);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Firestore instance already had settings applied prior to HMR reload; safe to ignore.
  }

  const handle: FirebaseAdminHandle = Object.freeze({
    app,
    db,
    projectId,
    projectIdSource,
    databaseId,
    databaseIdSource,
    credentialSource,
    initializedAtIso: new Date().toISOString(),
  });

  globalThis.__CORE_BANKING_FIREBASE_ADMIN_V3__ = handle;
  return handle;
}

export function epochCol(
  db: Firestore,
  tenantId: string,
  epochId: string,
  colName: string
): CollectionReference {
  return db.collection(`tenants/${tenantId}/epochs/${epochId}/${colName}`);
}

export function epochDoc(
  db: Firestore,
  tenantId: string,
  epochId: string,
  colName: string,
  docId: string
): DocumentReference {
  return db.doc(`tenants/${tenantId}/epochs/${epochId}/${colName}/${docId}`);
}

export function epochColFromCtx(
  db: Firestore,
  ctx: Pick<ExecutionContext, "tenantId" | "epochId">,
  colName: string
): CollectionReference {
  return epochCol(db, ctx.tenantId, ctx.epochId, colName);
}

export function epochDocFromCtx(
  db: Firestore,
  ctx: Pick<ExecutionContext, "tenantId" | "epochId">,
  colName: string,
  docId: string
): DocumentReference {
  return epochDoc(db, ctx.tenantId, ctx.epochId, colName, docId);
}

export function tenantMetaDoc(
  db: Firestore,
  tenantId: string,
  docId: string
): DocumentReference {
  return db.doc(`tenants/${tenantId}/meta/${docId}`);
}
