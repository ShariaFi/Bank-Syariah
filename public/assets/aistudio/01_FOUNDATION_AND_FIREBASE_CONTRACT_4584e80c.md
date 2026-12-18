# Spec 01 — Foundation, Next.js 15+ Runtime Boundary, Firebase Admin Boot Contract & Odoo App Shell

**Spec Version:** V3 Full-Depth Implementation Blueprint  
**Runtime Stack Lock:** Next.js 15+ (App Router, TypeScript 5.x, Node.js runtime) + Firebase Admin SDK (`firebase-admin`) + `server-only`  
**Cross-Spec Authority:** Strictly bound to `the locked V3 architecture baseline` (zero drift on asset scales, DTO boundaries, epoch paths, or surgical slot anchors).

---

## 0. Architectural Scope & Physical Module Separation

This specification defines the immutable runtime foundation of the Islamic Core Banking & Trade Finance Engine. Every domain module (`02` through `12`) executes inside the guarantees established here: strict server-side isolation, zero floating-point monetary arithmetic, deterministic Firebase Admin initialization across Google AI Studio / Cloud Run / local emulators, authenticated per-request actor/office context via Next.js 15+ asynchronous cookies, and non-destructive demo epoch rotation.

### 0.1 Three-Folder Physical Boundary

| Directory | Runtime Scope | Mandatory Guard | Forbidden Imports |
| :--- | :--- | :--- | :--- |
| `src/lib/` (Client-Safe Subset) | Shared Server + Client | ZERO `import "server-only"` | `firebase-admin`, `next/headers`, `node:crypto`, `node:fs`, `src/modules/**` |
| `src/lib/` (Server-Only Subset) | Node.js Server Only | `import "server-only";` on Line 1 | `react`, `react-dom`, `next/navigation`, `firebase/*` (client SDK) |
| `src/modules/**` | Node.js Server Only | `import "server-only";` on Line 1 of every `.ts` file | `react`, `react-dom`, `next/navigation`, `next/headers`, client Firebase SDK |
| `src/app/**` | Next.js App Router | Route Handlers declare `export const runtime = "nodejs";`; Server Actions declare `"use server";` | Direct `firebase-admin` imports or direct Firestore reads/writes (MUST delegate to `src/modules/**`) |

### 0.2 Explicit `src/lib/` File Inventory

- **Client-Safe (`src/lib/`):**
  1. `src/lib/money.ts` — Asset scale registry, `parseMinor`, `formatMinor`, `mulDivRoundHalfUp`, `allocateRemainder`, `serializeBigInts<T>`, and `SerializedBigInts<T>` utility type.
  2. `src/lib/errors.ts` — `BankingError` class, `ErrorCode` union type, HTTP status code mapping, and client-safe error serializer.
  3. `src/lib/registry/app-registry.ts` — Static Odoo App Launcher tile definitions with `dynamicBadgeKey?: string` and `// @SLOT:APP_REGISTRY`.
  4. `src/lib/registry/nav-items.ts` — Static sidebar navigation items grouped by domain with `// @SLOT:NAV_ITEMS`.
- **Server-Only (`src/lib/`, each file MUST begin with `import "server-only";`):**
  1. `src/lib/firebase-admin.ts` — `globalThis` HMR-safe Firebase Admin singleton, deterministic credential/project/database waterfall, `getFirebaseAdmin()`, `epochCol()`, `epochDoc()`, `epochColFromCtx()`, `epochDocFromCtx()`, and `tenantMetaDoc()`.
  2. `src/lib/crypto.ts` — Canonical JSON serializer (`canonicalizeJson`), SHA-256 hex digest (`sha256Hex`), and HMAC-SHA256 sign/verify with constant-time buffer comparison (`timingSafeEqual`).
  3. `src/lib/auth.ts` — Next.js 15+ `await cookies()` HMAC-signed HTTP-only session cookie reader/writer for `x-demo-actor` and `x-demo-office`.
  4. `src/lib/context.ts` — `getExecutionContext()`, `bootstrapActiveEpoch()`, and `rotateDemoEpoch()`.
  5. `src/lib/registry/command-handlers.ts` — Server-only registry mapping canonical `ENTITY:ACTION` keys to `TwoPhaseCommandHandler` implementations with `// @SLOT:COMMAND_HANDLERS`.

### 0.3 Mandatory `next.config.ts`, `firestore.rules`, and `firestore.indexes.json`

**`next.config.ts`:**
```ts
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["firebase-admin"],
  experimental: {
    serverActions: {
      bodySizeLimit: "2mb",
    },
  },
};

export default nextConfig;
```

**`firestore.rules` (100% Client Lockout — Admin SDK bypasses client rules via IAM):**
```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /tenants/{tenantId}/{document=**} {
      allow read, write: if false;
    }
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

**`firestore.indexes.json` (Zero Composite Indexes Required):**
```json
{
  "indexes": [],
  "fieldOverrides": []
}
```

**Global Firestore Query Rule:** No module in `src/modules/**` may EVER combine `.where()` and `.orderBy()` on different fields, or issue multi-field `.where()` queries requiring composite indexes. All queries MUST use:
1. Direct document lookup (`db.doc(...)`),
2. Batch document lookup (`db.getAll(...refs)` or `tx.getAll(...refs)`),
3. Full epoch-scoped collection scan (`epochCol(...).get()`), or
4. Single-field equality `.where(field, "==", value)` with all secondary filtering and sorting performed in TypeScript on the server.

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Asset, Money & Serialization Contracts (`src/lib/money.ts`)

```ts
export type AssetCode = "USD" | "GOLD_G" | "SPEC_UNIT";

export interface AssetSpec {
  readonly code: AssetCode;
  readonly scale: 2 | 3;
  readonly factor: bigint; // 100n for USD, 1000n for GOLD_G and SPEC_UNIT
  readonly symbol: string;
  readonly symbolPosition: "PREFIX" | "SUFFIX";
}

export const ASSET_SPECS: Readonly<Record<AssetCode, AssetSpec>> = {
  USD: {
    code: "USD",
    scale: 2,
    factor: 100n,
    symbol: "$",
    symbolPosition: "PREFIX",
  },
  GOLD_G: {
    code: "GOLD_G",
    scale: 3,
    factor: 1000n,
    symbol: " g",
    symbolPosition: "SUFFIX",
  },
  SPEC_UNIT: {
    code: "SPEC_UNIT",
    scale: 3,
    factor: 1000n,
    symbol: " unit",
    symbolPosition: "SUFFIX",
  },
} as const;

/**
 * Recursive type transformer converting every bigint property to base-10 string
 * so payloads safely cross Next.js RSC props, Server Actions, and JSON APIs.
 */
export type SerializedBigInts<T> = T extends bigint
  ? string
  : T extends Date
    ? string
    : T extends ReadonlyArray<infer U>
      ? Array<SerializedBigInts<U>>
      : T extends object
        ? { [K in keyof T]: SerializedBigInts<T[K]> }
        : T;
```

### 1.2 Firebase Admin Boot & Health Contracts (`src/lib/firebase-admin.ts`)

```ts
import type { App } from "firebase-admin/app";
import type { Firestore } from "firebase-admin/firestore";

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
  // eslint-disable-next-line no-var
  var __CORE_BANKING_FIREBASE_ADMIN_V3__: FirebaseAdminHandle | undefined;
}
```

### 1.3 Actor Session, Execution Context & Epoch Schemas (`src/lib/auth.ts`, `src/lib/context.ts`)

```ts
export type DemoActorId = "maker_omar" | "checker_sarah" | "admin_root" | "teller_ali";

export type DemoActorRole = "MAKER" | "CHECKER" | "ADMIN" | "TELLER";

export type EpochLifecycleStatus = "ACTIVE" | "ARCHIVED";

export type BusinessDayStatus = "OPEN" | "EOD_RUNNING";

export interface ActorSession {
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly officeId: string; // e.g., "HO-001"
  readonly verifiedFromCookie: boolean;
}

/**
 * Firestore Document: tenants/{tenantId}/meta/active
 * NEVER stores actorId or officeId (those are strictly per-request from cookies).
 */
export interface TenantActiveMetaDoc {
  tenantId: string; // "default"
  activeEpochId: string; // "ep_001", "ep_002", ...
  activeEpochSeq: number; // 1, 2, ...
  businessDate: string; // ISO YYYY-MM-DD, bootstrap: "2026-01-15"
  cobDate: string; // ISO YYYY-MM-DD, bootstrap: "2026-01-14"
  dateEpoch: number; // Monotonic day counter, bootstrap: 1
  status: BusinessDayStatus; // "OPEN" | "EOD_RUNNING"
  allowNeutralComparisonMode: boolean; // bootstrap: false
  version: number; // Optimistic concurrency counter, bootstrap: 1
  updatedAtIso: string;
}

/**
 * Firestore Document: tenants/{tenantId}/epochs/{epochId}
 * Registry metadata for each isolated epoch namespace.
 */
export interface EpochRegistryDoc {
  epochId: string; // "ep_001"
  epochSeq: number; // 1
  status: EpochLifecycleStatus; // "ACTIVE" | "ARCHIVED"
  createdAtIso: string;
  archivedAtIso: string | null;
  createdByActorId: string;
  seedVersion: string; // "v3.0.0"
}

/**
 * Runtime ExecutionContext passed into every src/modules/** function.
 * Merges tenant-global meta/active with per-request cookie-derived ActorSession.
 */
export interface ExecutionContext {
  readonly tenantId: string;
  readonly epochId: string;
  readonly epochSeq: number;
  readonly businessDate: string; // YYYY-MM-DD
  readonly cobDate: string; // YYYY-MM-DD
  readonly dateEpoch: number;
  readonly dayStatus: BusinessDayStatus;
  readonly allowNeutralComparisonMode: boolean;
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly officeId: string;
  readonly requestId: string; // UUID v4 generated per request
  readonly nowIso: string; // ISO-8601 UTC timestamp captured at request start
  readonly idempotencyKey?: string; // Populated by command pipeline / mutating actions
}
```

### 1.4 Odoo App Shell & Registry Schemas (`src/lib/registry/app-registry.ts`, `src/lib/registry/nav-items.ts`)

```ts
export type AppCategory =
  | "CORE_LEDGER"
  | "GOVERNANCE"
  | "OPERATIONS"
  | "ISLAMIC_FINANCING"
  | "TREASURY_EQUITY";

export type DynamicBadgeKey =
  | "PENDING_APPROVALS_COUNT"
  | "OPEN_POS_COUNT"
  | "ACTIVE_MURABAHA_COUNT"
  | "ACTIVE_SALAM_COUNT"
  | "OPEN_TELLER_SHIFTS_COUNT"
  | "PENDING_DISTRIBUTIONS_COUNT" | "RECONCILIATION_HEALTH";

export interface AppTileDescriptor {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  readonly iconName: string; // Lucide icon key resolved in client shell
  readonly category: AppCategory;
  readonly accentColor: string; // Tailwind token e.g. "emerald", "amber", "indigo"
  readonly dynamicBadgeKey?: DynamicBadgeKey;
}

export interface NavItemDescriptor {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly iconName: string;
  readonly group: AppCategory;
  readonly order: number;
}

/**
 * Inspector Drawer Snapshot DTO (fully serialized via serializeBigInts).
 */
export interface CoreInspectorSnapshotDto {
  readonly tenantId: string;
  readonly epochId: string;
  readonly businessDate: string;
  readonly cobDate: string;
  readonly dateEpoch: number;
  readonly dayStatus: BusinessDayStatus;
  readonly actorId: DemoActorId;
  readonly officeId: string;
  readonly recentJournalCount: number;
  readonly pendingApprovalCount: number;
  readonly lastAuditSeq: number;
  readonly lastAuditHashPrefix: string;
}
```

### 1.5 Canonical Error Contract (`src/lib/errors.ts`)

```ts
export interface SerializedBankingError {
  readonly ok: false;
  readonly code: string;
  readonly httpStatus: number;
  readonly message: string;
  readonly details?: Record<string, string | number | boolean | null>;
}

export class BankingError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly details?: Record<string, string | number | boolean | null>;

  constructor(
    code: string,
    httpStatus: number,
    message: string,
    details?: Record<string, string | number | boolean | null>
  ) {
    super(message);
    this.name = "BankingError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }

  public toJSON(): SerializedBankingError {
    return {
      ok: false,
      code: this.code,
      httpStatus: this.httpStatus,
      message: this.message,
      details: this.details,
    };
  }
}
```

---

## 2. Complete State Transition Matrix

### 2.1 Firebase Admin Singleton Boot States

| Current State | Trigger / Condition | Next State | Guard / Side Effect | Error Code (If Rejected) |
| :--- | :--- | :--- | :--- | :--- |
| `UNINITIALIZED` | First `getFirebaseAdmin()` call; valid `projectId` + valid credential | `INITIALIZED` | Stores frozen handle on `globalThis.__CORE_BANKING_FIREBASE_ADMIN_V3__`; sets `ignoreUndefinedProperties: true` inside `try/catch` | — |
| `UNINITIALIZED` | `projectId` waterfall yields `null` | `UNINITIALIZED` | Does not cache partial state | `FIREBASE_PROJECT_ID_MISSING` (503) |
| `UNINITIALIZED` | `FIREBASE_SERVICE_ACCOUNT_KEY` present but malformed JSON/Base64 or missing `private_key`/`client_email` | `UNINITIALIZED` | Does not cache partial state; never logs raw secret | `FIREBASE_CREDENTIAL_INVALID` (503) |
| `INITIALIZED` | Subsequent `getFirebaseAdmin()` call (including across Next.js HMR reloads) | `INITIALIZED` | Returns cached `globalThis` handle in O(1); zero `initializeApp()` or `db.settings()` re-invocation | — |

### 2.2 Demo Actor Session Cookie States (`x-demo-actor`, `x-demo-office`)

| Current Cookie State | Trigger / Condition | Next Runtime `ActorSession` | Behavior | Error Code |
| :--- | :--- | :--- | :--- | :--- |
| `MISSING` | Request arrives with no cookie | `{ actorId: "maker_omar", role: "MAKER", officeId: "HO-001", verifiedFromCookie: false }` | Deterministic safe default for initial page render | — |
| `VALID_SIGNATURE` | Cookie payload matches `^([^.]+)\.([0-9a-f]{64})$`, HMAC-SHA256 passes `timingSafeEqual`, value in allowlist | `{ actorId: payload, role: ACTOR_ROLE_MAP[payload], officeId: verifiedOffice, verifiedFromCookie: true }` | Authenticated demo actor, role & office bound to `ExecutionContext` | — |
| `TAMPERED_OR_INVALID` | Signature mismatch, malformed format, or actor outside `{"maker_omar", "checker_sarah", "admin_root", "teller_ali"}` | `{ actorId: "maker_omar", role: "MAKER", officeId: "HO-001", verifiedFromCookie: false }` on read; `401` on mutation if strict check invoked | Falls back safely on RSC render; `setDemoActorCookie` overwrites with freshly signed cookie | `AUTH_COOKIE_TAMPERED` (401 on strict verification) |
| `ANY` | `switchDemoActor(actorId)` Server Action | `VALID_SIGNATURE` | Validates `actorId` in allowlist, signs with `DEMO_COOKIE_SECRET`, sets `httpOnly: true, sameSite: "lax", path: "/"` | `INVALID_ACTOR_ID` (400) |

### 2.3 Epoch & Business Day Lifecycle (`tenants/default/meta/active`)

| Current State | Event | Next State | Guard & Atomic Side Effects | Forbidden / Error Code |
| :--- | :--- | :--- | :--- | :--- |
| `ABSENT` | `bootstrapActiveEpoch()` | `ep_001` (`ACTIVE`), `dayStatus = OPEN` | Creates `meta/active` (`businessDate: "2026-01-15"`, `cobDate: "2026-01-14"`, `dateEpoch: 1`, `status: "OPEN"`, `version: 1`) and `epochs/ep_001` (`ACTIVE`) in one transaction | — |
| `ACTIVE` + `OPEN` | `rotateDemoEpoch()` | `ep_{N+1}` (`ACTIVE`), `ep_{N}` (`ARCHIVED`), `dayStatus = OPEN` | Rejects if `status === "EOD_RUNNING"`; atomically archives old epoch doc, creates new epoch doc, resets `businessDate: "2026-01-15"`, `cobDate: "2026-01-14"`, `dateEpoch: 1`, `status: "OPEN"`, `version + 1` | `EOD_IN_PROGRESS_ROTATION_BLOCKED` (409) |
| `ACTIVE` + `OPEN` | `advanceBusinessDay()` Tx 1 | `ACTIVE` + `EOD_RUNNING` | CAS on `meta/active.status === "OPEN"` (governed in Spec 03) | `BUSINESS_DAY_NOT_OPEN` (409) |
| `ACTIVE` + `EOD_RUNNING` | `advanceBusinessDay()` Tx 2 | `ACTIVE` + `OPEN` | Increments `businessDate + 1d`, `cobDate = oldBusinessDate`, `dateEpoch + 1`, `version + 1` (governed in Spec 03) | `EOD_NOT_RUNNING` (409) |
| `ARCHIVED` | Any mutation targeting archived `epochId` | `ARCHIVED` (unchanged) | All mutations resolve `epochId` exclusively from `meta/active`; archived epochs are strictly read-only | `EPOCH_ARCHIVED_READONLY` (409) |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.1 Deterministic Firebase Admin Singleton Waterfall (`src/lib/firebase-admin.ts`)

```ts
import "server-only";
import fs from "node:fs";
import path from "node:path";
import { initializeApp, getApps, cert, applicationDefault, type ServiceAccount } from "firebase-admin/app";
import { getFirestore, type CollectionReference, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "./context";
import { BankingError } from "./errors";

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
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as AppletConfigFile;
      return parsed;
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
      "FIREBASE_CREDENTIAL_INVALID",
      503,
      "FIREBASE_SERVICE_ACCOUNT_KEY is neither valid JSON nor valid Base64-encoded JSON."
    );
  }

  const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email : "";
  const privateKeyRaw = typeof parsed.private_key === "string" ? parsed.private_key : "";
  if (!clientEmail || !privateKeyRaw) {
    throw new BankingError(
      "FIREBASE_CREDENTIAL_INVALID",
      503,
      "FIREBASE_SERVICE_ACCOUNT_KEY is missing required client_email or private_key fields."
    );
  }

  const normalizedPrivateKey = privateKeyRaw.replace(/\\n/g, "\n");
  return {
    source,
    serviceAccount: {
      projectId: typeof parsed.project_id === "string" ? parsed.project_id : undefined,
      project_id: typeof parsed.project_id === "string" ? parsed.project_id : undefined,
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
  const parsedSa = rawSaKey && rawSaKey.trim().length > 0 ? parseServiceAccountKey(rawSaKey) : null;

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
      "FIREBASE_PROJECT_ID_MISSING",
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

  const db = databaseId === "(default)" ? getFirestore(app) : getFirestore(app, databaseId);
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

export function tenantMetaDoc(db: Firestore, tenantId: string, docId: string): DocumentReference {
  return db.doc(`tenants/${tenantId}/meta/${docId}`);
}
```

### 3.2 Diagnostic Boot-Check Route (`src/app/api/health/firebase/route.ts`)

```ts
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getFirebaseAdmin } from "@/lib/firebase-admin";
import { BankingError } from "@/lib/errors";

const PROBE_TIMEOUT_MS = 5_000;

export async function GET(): Promise<NextResponse> {
  const startedAt = Date.now();
  try {
    const handle = getFirebaseAdmin();
    const probePromise = handle.db.doc("_system_health/ping").get();
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(
          new BankingError(
            "FIREBASE_HEALTH_TIMEOUT",
            503,
            "Firestore health probe timed out after 5000ms."
          )
        );
      }, PROBE_TIMEOUT_MS);
    });

    await Promise.race([probePromise, timeoutPromise]);
    const latencyMs = Date.now() - startedAt;

    return NextResponse.json(
      {
        ok: true,
        projectId: handle.projectId,
        databaseId: handle.databaseId,
        credentialSource: handle.credentialSource,
        configSource: handle.projectIdSource,
        latencyMs,
        firestoreReachable: true,
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    if (err instanceof BankingError) {
      return NextResponse.json(
        {
          ok: false,
          errorCode: err.code,
          message: err.message,
          remediation:
            "Verify FIREBASE_PROJECT_ID, FIREBASE_SERVICE_ACCOUNT_KEY, FIRESTORE_EMULATOR_HOST, or ADC credentials in Google AI Studio.",
        },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        errorCode: "FIREBASE_UNREACHABLE",
        message: err instanceof Error ? err.message : "Unknown Firestore connectivity error.",
        remediation:
          "Ensure Firestore API is enabled for the resolved projectId and IAM permissions allow datastore.entities.get.",
      },
      { status: 503 }
    );
  }
}
```

### 3.3 Exact BigInt Minor-Unit Arithmetic & DTO Serialization (`src/lib/money.ts`)

```ts
// Client-safe: ZERO server-only imports.

const DECIMAL_INPUT_REGEX = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Parses a decimal string (e.g. "1234.56", "-0.005") into exact BigInt minor units.
 * Rejects scientific notation, NaN, Infinity, commas, currency symbols, or excess fractional digits.
 */
export function parseMinor(input: string, asset: AssetCode): bigint {
  const trimmed = input.trim();
  const match = DECIMAL_INPUT_REGEX.exec(trimmed);
  if (!match) {
    throw new BankingError(
      "INVALID_MONETARY_AMOUNT",
      400,
      `Invalid decimal amount "${input}" for asset ${asset}.`
    );
  }

  const isNegative = match[1] === "-";
  const wholePart = match[2];
  const fracPart = match[3] ?? "";
  const spec = ASSET_SPECS[asset];

  if (fracPart.length > spec.scale) {
    throw new BankingError(
      "EXCESS_DECIMAL_PRECISION",
      400,
      `Amount "${input}" exceeds maximum scale ${spec.scale} for asset ${asset}.`
    );
  }

  const paddedFrac = fracPart.padEnd(spec.scale, "0");
  const magnitude = BigInt(wholePart) * spec.factor + BigInt(paddedFrac);
  if (magnitude === 0n) {
    return 0n; // Normalize -0.00 to 0n
  }
  return isNegative ? -magnitude : magnitude;
}

/**
 * Formats exact BigInt minor units into a canonical human-readable string.
 * Example: formatMinor(123456n, "USD") => "$1,234.56"
 * Example: formatMinor(-500n, "GOLD_G") => "-0.500 g"
 */
export function formatMinor(
  amountMinor: bigint,
  asset: AssetCode,
  options: { includeSymbol?: boolean; groupThousands?: boolean } = {}
): string {
  const includeSymbol = options.includeSymbol ?? true;
  const groupThousands = options.groupThousands ?? true;
  const spec = ASSET_SPECS[asset];

  const isNegative = amountMinor < 0n;
  const absVal = isNegative ? -amountMinor : amountMinor;
  const whole = absVal / spec.factor;
  const frac = (absVal % spec.factor).toString().padStart(spec.scale, "0");

  let wholeStr = whole.toString();
  if (groupThousands) {
    wholeStr = wholeStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  const numeric = `${wholeStr}.${frac}`;
  const sign = isNegative ? "-" : "";

  if (!includeSymbol) {
    return `${sign}${numeric}`;
  }
  if (spec.symbolPosition === "PREFIX") {
    return `${sign}${spec.symbol}${numeric}`;
  }
  return `${sign}${numeric}${spec.symbol}`;
}

/**
 * Computes round_half_up((numerator * multiplier) / denominator) using pure BigInt arithmetic.
 * Ties (remainder * 2 >= |denominator|) round AWAY from zero (symmetric half-up).
 */
export function mulDivRoundHalfUp(
  amount: bigint,
  numerator: bigint,
  denominator: bigint
): bigint {
  if (denominator === 0n) {
    throw new BankingError("DIVISION_BY_ZERO", 400, "Denominator must be non-zero in mulDivRoundHalfUp.");
  }

  const product = amount * numerator;
  const negativeResult = (product < 0n) !== (denominator < 0n);
  const absProduct = product < 0n ? -product : product;
  const absDenom = denominator < 0n ? -denominator : denominator;

  const quotient = absProduct / absDenom;
  const remainder = absProduct % absDenom;
  const rounded = remainder * 2n >= absDenom ? quotient + 1n : quotient;

  if (rounded === 0n) {
    return 0n;
  }
  return negativeResult ? -rounded : rounded;
}

/**
 * Deterministic penny-exact remainder allocation across N integer weights.
 * Guarantee: sum(result) === totalMinor (ZERO rounding leakage).
 * Method: Floor base share per weight, then distribute residual minor units (+1n each)
 * in descending order of exact fractional remainder (tie-break: lowest index first).
 */
export function allocateRemainder(totalMinor: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) {
    throw new BankingError("EMPTY_ALLOCATION_WEIGHTS", 400, "Weights array must not be empty.");
  }
  if (totalMinor < 0n) {
    throw new BankingError("NEGATIVE_ALLOCATION_TOTAL", 400, "totalMinor must be >= 0n.");
  }

  let weightSum = 0n;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] < 0n) {
      throw new BankingError("NEGATIVE_ALLOCATION_WEIGHT", 400, `Weight at index ${i} must be >= 0n.`);
    }
    weightSum += weights[i];
  }
  if (weightSum === 0n) {
    throw new BankingError("ZERO_ALLOCATION_WEIGHT_SUM", 400, "Sum of weights must be > 0n.");
  }

  const shares: bigint[] = new Array(weights.length);
  const remainders: Array<{ index: number; rem: bigint }> = new Array(weights.length);
  let allocated = 0n;

  for (let i = 0; i < weights.length; i++) {
    const prod = totalMinor * weights[i];
    const base = prod / weightSum;
    const rem = prod % weightSum;
    shares[i] = base;
    remainders[i] = { index: i, rem };
    allocated += base;
  }

  const residual = Number(totalMinor - allocated); // Guaranteed 0 <= residual < weights.length
  remainders.sort((a, b) => {
    if (a.rem !== b.rem) {
      return a.rem > b.rem ? -1 : 1; // Descending remainder
    }
    return a.index - b.index; // Deterministic tie-break: earliest index wins
  });

  for (let k = 0; k < residual; k++) {
    shares[remainders[k].index] += 1n;
  }

  return shares;
}

/**
 * Recursively converts every bigint in an arbitrary DTO graph into its base-10 string.
 * MUST wrap every Server Action return value, RSC->Client prop payload, and NextResponse.json body.
 */
export function serializeBigInts<T>(value: T): SerializedBigInts<T> {
  if (typeof value === "bigint") {
    return value.toString(10) as SerializedBigInts<T>;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value as SerializedBigInts<T>;
  }
  if (value instanceof Date) {
    return value.toISOString() as SerializedBigInts<T>;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeBigInts(item)) as SerializedBigInts<T>;
  }
  const output: Record<string, unknown> = {};
  for (const [key, propVal] of Object.entries(value)) {
    output[key] = serializeBigInts(propVal);
  }
  return output as SerializedBigInts<T>;
}
```

### 3.4 Canonical JSON, SHA-256 & HMAC-SHA256 Cookie Auth (`src/lib/crypto.ts`, `src/lib/auth.ts`)

```ts
// src/lib/crypto.ts
import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { BankingError } from "./errors";

export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return JSON.stringify(value.toString(10));
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BankingError(
        "NON_FINITE_NUMBER_FORBIDDEN",
        400,
        "NaN and Infinity cannot be canonically serialized."
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort();
    const pairs = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeJson((value as Record<string, unknown>)[k])}`
    );
    return "{" + pairs.join(",") + "}";
  }
  throw new BankingError("UNSERIALIZABLE_PAYLOAD", 400, `Unsupported type: ${typeof value}`);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function signHmacToken(payload: string, secret: string): string {
  const sig = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  return `${payload}.${sig}`;
}

export function verifyHmacToken(token: string | undefined, secret: string): string | null {
  if (!token) return null;
  const dotIdx = token.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const payload = token.slice(0, dotIdx);
  const providedSigHex = token.slice(dotIdx + 1);
  if (!/^[0-9a-f]{64}$/.test(providedSigHex)) return null;

  const expectedSigHex = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  const providedBuf = Buffer.from(providedSigHex, "hex");
  const expectedBuf = Buffer.from(expectedSigHex, "hex");

  if (providedBuf.length !== expectedBuf.length) return null;
  if (!timingSafeEqual(providedBuf, expectedBuf)) return null;
  return payload;
}
```

```ts
// src/lib/auth.ts
import "server-only";
import { cookies } from "next/headers";
import { signHmacToken, verifyHmacToken } from "./crypto";
import { BankingError } from "./errors";

const COOKIE_ACTOR = "x-demo-actor";
const COOKIE_OFFICE = "x-demo-office";
const ALLOWED_ACTORS: ReadonlySet<DemoActorId> = new Set(["maker_omar", "checker_sarah", "admin_root", "teller_ali"]);
const ACTOR_ROLE_MAP: Readonly<Record<DemoActorId, DemoActorRole>> = {
  maker_omar: "MAKER",
  checker_sarah: "CHECKER",
  admin_root: "ADMIN",
  teller_ali: "TELLER",
};
const DEFAULT_ACTOR: DemoActorId = "maker_omar";
const DEFAULT_OFFICE = "HO-001";

function getCookieSecret(): string {
  return process.env.DEMO_COOKIE_SECRET ?? "v3-core-banking-demo-cookie-secret";
}

export async function getDemoActorSession(): Promise<ActorSession> {
  // MANDATORY Next.js 15+ async cookies()
  const cookieStore = await cookies();
  const secret = getCookieSecret();

  const rawActor = verifyHmacToken(cookieStore.get(COOKIE_ACTOR)?.value, secret);
  const rawOffice = verifyHmacToken(cookieStore.get(COOKIE_OFFICE)?.value, secret);

  const actorValid = rawActor !== null && ALLOWED_ACTORS.has(rawActor as DemoActorId);
  const officeValid = rawOffice !== null && /^[A-Z0-9_-]{2,32}$/.test(rawOffice);
  const actorId: DemoActorId = actorValid ? (rawActor as DemoActorId) : DEFAULT_ACTOR;

  return {
    actorId,
    role: ACTOR_ROLE_MAP[actorId],
    officeId: officeValid ? rawOffice : DEFAULT_OFFICE,
    verifiedFromCookie: actorValid,
  };
}

export async function setDemoActorCookie(actorId: DemoActorId, officeId?: string): Promise<void> {
  if (!ALLOWED_ACTORS.has(actorId)) {
    throw new BankingError("INVALID_ACTOR_ID", 400, `Unsupported demo actor "${actorId}".`);
  }
  const cookieStore = await cookies();
  const secret = getCookieSecret();
  const cookieOpts = {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: process.env.NODE_ENV === "production",
  };

  cookieStore.set(COOKIE_ACTOR, signHmacToken(actorId, secret), cookieOpts);
  if (officeId !== undefined) {
    if (!/^[A-Z0-9_-]{2,32}$/.test(officeId)) {
      throw new BankingError("INVALID_OFFICE_ID", 400, `Invalid officeId "${officeId}".`);
    }
    cookieStore.set(COOKIE_OFFICE, signHmacToken(officeId, secret), cookieOpts);
  }
}
```

### 3.5 Execution Context Bootstrap & Non-Destructive Epoch Rotation (`src/lib/context.ts`)

```ts
import "server-only";
import { randomUUID } from "node:crypto";
import { getFirebaseAdmin, tenantMetaDoc } from "./firebase-admin";
import { getDemoActorSession } from "./auth";
import { BankingError } from "./errors";

const DEFAULT_TENANT_ID = "default";
const BOOTSTRAP_BUSINESS_DATE = "2026-01-15";
const BOOTSTRAP_COB_DATE = "2026-01-14";

function formatEpochId(seq: number): string {
  return `ep_${String(seq).padStart(3, "0")}`;
}

export async function ensureActiveMetaBootstrapped(
  tenantId: string = DEFAULT_TENANT_ID
): Promise<TenantActiveMetaDoc> {
  const { db } = getFirebaseAdmin();
  const activeRef = tenantMetaDoc(db, tenantId, "active");

  const existing = await activeRef.get();
  if (existing.exists) {
    return existing.data() as TenantActiveMetaDoc;
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(activeRef);
    if (snap.exists) {
      return snap.data() as TenantActiveMetaDoc;
    }

    const nowIso = new Date().toISOString();
    const initialMeta: TenantActiveMetaDoc = {
      tenantId,
      activeEpochId: "ep_001",
      activeEpochSeq: 1,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      cobDate: BOOTSTRAP_COB_DATE,
      dateEpoch: 1,
      status: "OPEN",
      allowNeutralComparisonMode: false,
      version: 1,
      updatedAtIso: nowIso,
    };

    const epochRef = db.doc(`tenants/${tenantId}/epochs/ep_001`);
    const epochDocData: EpochRegistryDoc = {
      epochId: "ep_001",
      epochSeq: 1,
      status: "ACTIVE",
      createdAtIso: nowIso,
      archivedAtIso: null,
      createdByActorId: "system_bootstrap",
      seedVersion: "v3.0.0",
    };

    tx.set(activeRef, initialMeta);
    tx.set(epochRef, epochDocData);
    return initialMeta;
  });
}

export async function getExecutionContext(
  tenantId: string = DEFAULT_TENANT_ID
): Promise<ExecutionContext> {
  const [meta, session] = await Promise.all([
    ensureActiveMetaBootstrapped(tenantId),
    getDemoActorSession(),
  ]);

  return {
    tenantId: meta.tenantId,
    epochId: meta.activeEpochId,
    epochSeq: meta.activeEpochSeq,
    businessDate: meta.businessDate,
    cobDate: meta.cobDate,
    dateEpoch: meta.dateEpoch,
    dayStatus: meta.status,
    allowNeutralComparisonMode: meta.allowNeutralComparisonMode,
    actorId: session.actorId,
    role: session.role,
    officeId: session.officeId,
    requestId: randomUUID(),
    nowIso: new Date().toISOString(),
  };
}

/**
 * Non-destructive Demo Epoch Rotation:
 * Archives current epoch (retaining 100% of its audit history), creates ep_{N+1},
 * resets businessDate/cobDate/dateEpoch, and updates meta/active atomically.
 * Caller immediately follows with idempotent domain seeders for the new epoch.
 */
export async function rotateDemoEpoch(
  tenantId: string = DEFAULT_TENANT_ID
): Promise<{ previousEpochId: string; newEpochId: string; businessDate: string }> {
  const { db } = getFirebaseAdmin();
  const session = await getDemoActorSession();
  const activeRef = tenantMetaDoc(db, tenantId, "active");

  return db.runTransaction(async (tx) => {
    const activeSnap = await tx.get(activeRef);
    if (!activeSnap.exists) {
      throw new BankingError("TENANT_NOT_BOOTSTRAPPED", 409, "Cannot rotate before initial epoch bootstrap.");
    }

    const current = activeSnap.data() as TenantActiveMetaDoc;
    if (current.status === "EOD_RUNNING") {
      throw new BankingError(
        "EOD_IN_PROGRESS_ROTATION_BLOCKED",
        409,
        "Cannot rotate demo epoch while End-of-Day COB pipeline is running."
      );
    }

    const nowIso = new Date().toISOString();
    const nextSeq = current.activeEpochSeq + 1;
    const nextEpochId = formatEpochId(nextSeq);

    const oldEpochRef = db.doc(`tenants/${tenantId}/epochs/${current.activeEpochId}`);
    const newEpochRef = db.doc(`tenants/${tenantId}/epochs/${nextEpochId}`);

    tx.set(
      oldEpochRef,
      { status: "ARCHIVED", archivedAtIso: nowIso },
      { merge: true }
    );

    const newEpochDoc: EpochRegistryDoc = {
      epochId: nextEpochId,
      epochSeq: nextSeq,
      status: "ACTIVE",
      createdAtIso: nowIso,
      archivedAtIso: null,
      createdByActorId: session.actorId,
      seedVersion: "v3.0.0",
    };
    tx.set(newEpochRef, newEpochDoc);

    const updatedMeta: TenantActiveMetaDoc = {
      tenantId,
      activeEpochId: nextEpochId,
      activeEpochSeq: nextSeq,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
      cobDate: BOOTSTRAP_COB_DATE,
      dateEpoch: 1,
      status: "OPEN",
      allowNeutralComparisonMode: false,
      version: current.version + 1,
      updatedAtIso: nowIso,
    };
    tx.set(activeRef, updatedMeta);

    return {
      previousEpochId: current.activeEpochId,
      newEpochId: nextEpochId,
      businessDate: BOOTSTRAP_BUSINESS_DATE,
    };
  });
}
```

### 3.6 Surgical Slot Anchors & Odoo Shell Contract

- **`src/lib/registry/app-registry.ts`**: Exports `APP_REGISTRY: readonly AppTileDescriptor[]` containing the comment anchor `// @SLOT:APP_REGISTRY` immediately before the closing `];`. Static metadata ONLY; `src/app/page.tsx` (Server Component) fetches live badge counts per `dynamicBadgeKey` and passes a `Record<DynamicBadgeKey, number | string>` map into the Client App Launcher grid.
- **`src/lib/registry/nav-items.ts`**: Exports `NAV_ITEMS: readonly NavItemDescriptor[]` containing `// @SLOT:NAV_ITEMS`.
- **`src/lib/registry/command-handlers.ts`**: `import "server-only";` exports `COMMAND_HANDLERS: Record<string, TwoPhaseCommandHandler | DirectOrchestratorHandler>` containing `// @SLOT:COMMAND_HANDLERS`.
- **Odoo Shell (`src/app/layout.tsx`, `src/app/page.tsx`)**:
  - **Global Top Bar:** Tenant & Office badge (`HO-001`), Business Date pill (`BIZ DATE: 2026-01-15`), Firebase Health status pill (polls `/api/health/firebase`), Actor switcher (`maker_omar` / `checker_sarah` calling `switchDemoActor`), Active Epoch pill (`ep_001`) + **Reset Demo Epoch** button, and **Financial Core Inspector Drawer** toggle.
  - **Sidebar App Switcher:** Renders `NAV_ITEMS` grouped by `AppCategory`.
  - **App Launcher Home Grid (`src/app/page.tsx`):** Renders `APP_REGISTRY` tiles with live server-computed badge counts.

---

## 4. Debit/Credit Posting Table (N/A — Infrastructure Layer) & Error Code Catalog

**Accounting Posting Status:** **Not Applicable (N/A).** Spec 01 establishes the runtime, persistence, cryptographic, and monetary arithmetic substrate. It posts **zero** General Ledger journal entries directly. Instead, it enforces the following **Boundary Invariants** that protect all downstream accounting modules (`02`–`12`):

1. **Zero-Float Boundary Invariant:** Every monetary/commodity amount entering `src/modules/**` is parsed via `parseMinor` or `BigInt(str)` into an integer minor unit (`USD` scale 2, `GOLD_G` scale 3, `SPEC_UNIT` scale 3). IEEE-754 `number` is forbidden for balances, legs, installments, or allocations.
2. **DTO Serialization Invariant:** Every Server Action, RSC prop object, and Route Handler JSON response passes through `serializeBigInts<T>` before leaving the Node.js server boundary.
3. **Client Lockout Invariant:** `firestore.rules` denies 100% of direct browser reads and writes (`allow read, write: if false;`), guaranteeing that every ledger mutation traverses `src/modules/**` and the governance pipeline.
4. **HMR Singleton Invariant:** `globalThis.__CORE_BANKING_FIREBASE_ADMIN_V3__` guarantees `initializeApp()` and `db.settings()` execute at most once per Node.js process lifetime.
5. **Actor Isolation Invariant:** `tenants/default/meta/active` never stores `actorId` or `officeId`; concurrent tabs or requests resolve their actor strictly from HMAC-signed HTTP-only cookies via `await cookies()`.

### 4.1 Complete Spec 01 Error Code Catalog

| Error Code | HTTP Status | Trigger Condition | Recovery / Caller Action |
| :--- | :---: | :--- | :--- |
| `FIREBASE_PROJECT_ID_MISSING` | `503` | All 6 levels of `projectId` waterfall are empty | Configure `FIREBASE_PROJECT_ID` or `firebase-applet-config.json` |
| `FIREBASE_CREDENTIAL_INVALID` | `503` | `FIREBASE_SERVICE_ACCOUNT_KEY` is malformed JSON/Base64 or missing `client_email`/`private_key` | Fix service account secret or unset to use ADC/Emulator |
| `FIREBASE_HEALTH_TIMEOUT` | `503` | `_system_health/ping` read exceeds `5000ms` | Inspect network egress / Firestore emulator port |
| `FIREBASE_UNREACHABLE` | `503` | Firestore SDK throws transport or IAM permission error | Verify Firestore API enablement and IAM role |
| `INVALID_MONETARY_AMOUNT` | `400` | `parseMinor` receives non-decimal string (commas, letters, scientific notation) | Supply strict `/^-?\d+(\.\d+)?$/` string |
| `EXCESS_DECIMAL_PRECISION` | `400` | `parseMinor` fractional digits exceed asset scale (`2` for USD, `3` for GOLD_G/SPEC_UNIT) | Truncate or round input to asset scale before parsing |
| `DIVISION_BY_ZERO` | `400` | `mulDivRoundHalfUp` called with `denominator === 0n` | Guard divisor before invoking ratio calculation |
| `EMPTY_ALLOCATION_WEIGHTS` | `400` | `allocateRemainder` called with `weights.length === 0` | Pass at least 1 weight |
| `NEGATIVE_ALLOCATION_TOTAL` | `400` | `allocateRemainder` called with `totalMinor < 0n` | Pass non-negative minor-unit total |
| `NEGATIVE_ALLOCATION_WEIGHT` | `400` | `allocateRemainder` receives any `weight < 0n` | Pass non-negative integer weights |
| `ZERO_ALLOCATION_WEIGHT_SUM` | `400` | Sum of all `weights` equals `0n` | Ensure at least one weight is strictly positive |
| `NON_FINITE_NUMBER_FORBIDDEN` | `400` | `canonicalizeJson` encounters `NaN` or `Infinity` | Reject non-finite numbers at input boundary |
| `UNSERIALIZABLE_PAYLOAD` | `400` | `canonicalizeJson` encounters function or symbol | Pass plain JSON-compatible data structures |
| `INVALID_ACTOR_ID` | `400` | `setDemoActorCookie` called with actor outside `{"maker_omar", "checker_sarah", "admin_root", "teller_ali"}` | Select a valid demo actor |
| `INVALID_OFFICE_ID` | `400` | `setDemoActorCookie` called with officeId failing `/^[A-Z0-9_-]{2,32}$/` | Select a valid office code |
| `AUTH_COOKIE_TAMPERED` | `401` | Strict verification detects invalid HMAC signature on `x-demo-actor` | Re-issue cookie via actor switcher |
| `TENANT_NOT_BOOTSTRAPPED` | `409` | `rotateDemoEpoch` called before `meta/active` exists | Call `ensureActiveMetaBootstrapped` first |
| `EOD_IN_PROGRESS_ROTATION_BLOCKED` | `409` | `rotateDemoEpoch` called while `meta/active.status === "EOD_RUNNING"` | Wait for COB pipeline completion |
| `EPOCH_ARCHIVED_READONLY` | `409` | Write attempted against an `ARCHIVED` epoch | Refresh context to active epoch |

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-01-01` — Multi-Asset `parseMinor` / `formatMinor` & Precision Rejection
- **Inputs:**
  - `parseMinor("12500.5", "USD")`
  - `parseMinor("-0.00", "USD")`
  - `parseMinor("10.125", "GOLD_G")`
  - `parseMinor("250.5", "SPEC_UNIT")`
  - `parseMinor("10.005", "USD")` (negative test: 3 decimals for scale-2 USD)
- **Expected Outputs & Assertions:**
  - `parseMinor("12500.5", "USD") === 1250050n`; `formatMinor(1250050n, "USD") === "$12,500.50"`
  - `parseMinor("-0.00", "USD") === 0n`; `formatMinor(0n, "USD") === "$0.00"`
  - `parseMinor("10.125", "GOLD_G") === 10125n`; `formatMinor(10125n, "GOLD_G") === "10.125 g"`
  - `parseMinor("250.5", "SPEC_UNIT") === 250500n`; `formatMinor(250500n, "SPEC_UNIT") === "250.500 unit"`
  - `parseMinor("10.005", "USD")` throws `BankingError` with `code === "EXCESS_DECIMAL_PRECISION"`, `httpStatus === 400`.

### `GV-01-02` — Symmetric Half-Up `mulDivRoundHalfUp` & Penny-Exact `allocateRemainder`
- **Inputs:**
  - Case A (Exact half tie positive): `mulDivRoundHalfUp(10000n, 1n, 20000n)` -> exact `0.5`
  - Case B (Exact half tie negative): `mulDivRoundHalfUp(-10000n, 1n, 20000n)` -> exact `-0.5`
  - Case C (Below half): `mulDivRoundHalfUp(9999n, 1n, 20000n)` -> exact `0.49995`
  - Case D (Profit distribution remainder allocation): `allocateRemainder(10000n, [1n, 1n, 1n])` (`$100.00` across 3 equal investors)
  - Case E (Weighted allocation with distinct remainders): `allocateRemainder(100n, [1n, 2n, 3n])` (`$1.00` across weights `1:2:3`, sum `6n`)
- **Intermediate Math & Expected Outputs:**
  - Case A: `product = 10000n`, `quotient = 0n`, `rem = 10000n`, `2 * rem = 20000n >= 20000n` -> **`1n`**
  - Case B: `negativeResult = true`, `absRounded = 1n` -> **`-1n`**
  - Case C: `2 * 9999n = 19998n < 20000n` -> **`0n`**
  - Case D: Base shares `[3333n, 3333n, 3333n]`, sum `9999n`, residual `1`; remainders all `1n`, tie-break lowest index (`0`) -> **`[3334n, 3333n, 3333n]`**, `sum === 10000n`
  - Case E: `100*1/6 = 16 rem 4`, `100*2/6 = 33 rem 2`, `100*3/6 = 50 rem 0`; base sum `99n`, residual `1`; largest remainder is index `0` (`rem 4`) -> **`[17n, 33n, 50n]`**, `sum === 100n`.

### `GV-01-03` — `serializeBigInts<T>` Recursive Graph Transformation & Canonical SHA-256
- **Inputs:**
  - `dto = { entryId: "JE-01", totalMinor: 250000n, legs: [{ glCode: "1110", amountMinor: 250000n }], meta: { created: new Date("2026-01-15T00:00:00.000Z"), nested: { fee: 0n } } }`
  - `objA = { b: 2, a: 1, nested: { z: "x", y: 100n } }`
  - `objB = { nested: { y: 100n, z: "x" }, a: 1, b: 2 }`
- **Expected Outputs & Assertions:**
  - `JSON.stringify(serializeBigInts(dto))` succeeds without `TypeError`; `serialized.totalMinor === "250000"`, `serialized.legs[0].amountMinor === "250000"`, `serialized.meta.nested.fee === "0"`, `serialized.meta.created === "2026-01-15T00:00:00.000Z"`.
  - `canonicalizeJson(objA) === '{"a":1,"b":2,"nested":{"y":"100","z":"x"}}'`
  - `sha256Hex(canonicalizeJson(objA)) === sha256Hex(canonicalizeJson(objB))` (100% key-order invariant).

### `GV-01-04` — HMAC-SHA256 Cookie Verification & Non-Destructive Epoch Rotation
- **Pre-State:**
  - `DEMO_COOKIE_SECRET = "v3-core-banking-demo-cookie-secret"`
  - `tenants/default/meta/active = { activeEpochId: "ep_001", activeEpochSeq: 1, businessDate: "2026-01-18", cobDate: "2026-01-17", dateEpoch: 4, status: "OPEN", version: 7 }`
- **Inputs:**
  1. `token = signHmacToken("checker_sarah", secret)` -> verify `token` AND verify tampered token `token.replace("checker_sarah", "maker_omar")`
  2. Call `rotateDemoEpoch("default")`
- **Expected Post-State & Assertions:**
  1. `verifyHmacToken(token, secret) === "checker_sarah"`; tampered token returns `null` (fails `timingSafeEqual`).
  2. `tenants/default/epochs/ep_001.status === "ARCHIVED"` and `archivedAtIso !== null` (all `ep_001` subcollections remain intact).
  3. `tenants/default/epochs/ep_002.status === "ACTIVE"` and `epochSeq === 2`.
  4. `tenants/default/meta/active` atomically updates to `{ activeEpochId: "ep_002", activeEpochSeq: 2, businessDate: "2026-01-15", cobDate: "2026-01-14", dateEpoch: 1, status: "OPEN", version: 8 }`.
  5. Calling `rotateDemoEpoch("default")` when `status === "EOD_RUNNING"` throws `BankingError` with `code === "EOD_IN_PROGRESS_ROTATION_BLOCKED"`, `httpStatus === 409`.
