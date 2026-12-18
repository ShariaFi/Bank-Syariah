# 05 — Parties, Suppliers & Multi-Branch Offices (V3 Full-Depth Specification)

**Module Path:** `src/modules/parties/` (`import "server-only"`)  
**Domain Provenance:** Apache Fineract Module 08 (`Client`, `ClientStatus`, `ClientLifecycleWritePlatformService`, `Office` hierarchy, guarantor/exposure aggregation) adapted for Islamic Banking KYC, Supplier Verification, and Single-Obligor Exposure Controls.  
**Canonical Command Keys:** `OFFICE:CREATE`, `PARTY:CREATE`, `PARTY:TRANSITION_STATUS`, `SUPPLIER:CREATE`, `SUPPLIER:VERIFY`

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Core Enums & Primitive Types

```ts
// src/modules/parties/types.ts
import "server-only";

export type OfficeStatus = "ACTIVE" | "CLOSED";

export type PartyType = "CUSTOMER" | "SUPPLIER" | "INVESTOR" | "STAFF";

export type PartyKycStatus =
  | "PENDING"
  | "ACTIVE"
  | "ON_HOLD"
  | "CLOSED"
  | "BLACKLISTED";

export type SolvencyStatus = "SOLVENT" | "INSOLVENT_DISTRESSED";

export type SupplierVerificationStatus =
  | "UNVERIFIED"
  | "VERIFIED"
  | "SUSPENDED"
  | "BLACKLISTED";

export type OfficeScopeMode = "EXACT_OFFICE" | "OFFICE_SUBTREE" | "INSTITUTION_WIDE";
```

### 1.2 Office, Party, Supplier & Exposure Interfaces

```ts
export interface OfficeDoc {
  officeId: string; // Document ID: e.g. "HO-001", "BR-002", "SUB-005"
  numericId: number; // Strictly positive integer sequence allocated atomically (1, 2, 5, ...)
  code: string; // Unique uppercase branch code matching officeId
  name: string;
  parentOfficeId: string | null; // null ONLY for root Head Office ("HO-001")
  /**
   * Dot-encoded materialized path for O(log N) ancestor/descendant prefix queries.
   * Examples: root ".1.", child ".1.2.", grandchild ".1.2.5."
   * Trailing dot guarantees ".1.2." NEVER prefix-matches ".1.20.".
   */
  hierarchy: string;
  depth: number; // 0 for root, parent.depth + 1 for children
  openingDate: string; // YYYY-MM-DD (must be >= parent.openingDate)
  status: OfficeStatus;
  /**
   * Default single-obligor financing exposure limit in USD minor units (scale 2).
   * Stored as decimal string in Firestore; parsed to bigint in domain services.
   */
  singleObligorLimitMinor: string;
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface PartyStatusAuditEntry {
  fromStatus: PartyKycStatus | null;
  toStatus: PartyKycStatus;
  reason: string;
  changedByUserId: string;
  changedAtUtc: string;
}

export interface SupplierProfile {
  verificationStatus: SupplierVerificationStatus;
  tradeLicenseRef: string;
  settlementBankRef: string;
  allowedCommodityCategories: string[]; // e.g. ["ELECTRONICS", "AGRICULTURE", "VEHICLES"]
  verifiedByUserId: string | null;
  verifiedAtUtc: string | null;
  verificationNotes: string | null;
}

export interface PartyDoc {
  partyId: string; // Document ID: e.g. "PTY-CUST-0001", "PTY-SUP-0001"
  officeId: string; // Owning branch officeId
  officeHierarchy: string; // Denormalized copy of office.hierarchy for fast subtree queries
  partyType: PartyType;
  legalName: string;
  taxOrIdRef: string; // National ID / Tax ID (unique per partyType)
  /**
   * Read by Murabaha Overdue Policy: INSOLVENT_DISTRESSED blocks Ta'zir charity penalties
   * per Shariah insolvency protection rule (obligatory respite for distressed debtors).
   */
  solvencyStatus: SolvencyStatus;
  kycStatus: PartyKycStatus;
  /**
   * Optional per-client override for single-obligor credit exposure limit (USD minor units).
   * When null, falls back to owning office.singleObligorLimitMinor.
   */
  singleObligorOverrideLimitMinor: string | null;
  /**
   * Populated when partyType === "SUPPLIER"; null for all other party types.
   */
  supplierProfile: SupplierProfile | null;
  statusHistory: PartyStatusAuditEntry[];
  createdByUserId: string;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface UnifiedClientExposureResult {
  partyId: string;
  officeScopeMode: OfficeScopeMode;
  scopeOfficeId: string | null;
  scopeHierarchy: string | null;
  murabahaPrincipalMinor: bigint; // GL 1210 + principal portion of 1230
  murabahaDeferredMarginMinor: bigint; // GL 1215 + margin portion of 1230
  tawidhReceivableMinor: bigint; // GL 1240
  salamAdvanceMinor: bigint; // GL 1220
  totalActiveExposureMinor: bigint; // Exact BigInt sum of all 4 components
  proposedAdditionalMinor: bigint;
  projectedTotalExposureMinor: bigint;
  effectiveLimitMinor: bigint;
  remainingHeadroomMinor: bigint; // Can be negative if limit exceeded
  isLimitExceeded: boolean;
  activeMurabahaCount: number;
  activeSalamCount: number;
  activeDepositCount: number;
}

export interface CreateOfficeInput {
  officeId: string;
  name: string;
  parentOfficeId: string | null;
  openingDate: string; // YYYY-MM-DD
  singleObligorLimitMinor: string; // Positive bigint decimal string
}

export interface CreatePartyInput {
  partyId?: string;
  officeId: string;
  partyType: Exclude<PartyType, "SUPPLIER">;
  legalName: string;
  taxOrIdRef: string;
  solvencyStatus?: SolvencyStatus; // Defaults to "SOLVENT"
  singleObligorOverrideLimitMinor?: string | null;
  activateImmediately?: boolean; // Defaults to false (starts PENDING)
}

export interface TransitionPartyStatusInput {
  partyId: string;
  targetStatus: PartyKycStatus;
  reason: string;
  solvencyStatus?: SolvencyStatus;
  transferToOfficeId?: string; // Optional branch transfer when ACTIVE
  expectedVersion?: number;
}

export interface CreateSupplierInput {
  partyId?: string;
  officeId: string;
  legalName: string;
  taxOrIdRef: string;
  tradeLicenseRef: string;
  settlementBankRef: string;
  allowedCommodityCategories: string[];
}

export interface VerifySupplierInput {
  partyId: string;
  targetVerificationStatus: SupplierVerificationStatus;
  verificationNotes: string;
  requireFourEyes?: boolean; // Defaults to true (unconditional 4-eyes separation)
  expectedVersion?: number;
}
```

### 1.3 Firestore Collections, Query Patterns & Seed Data

| Collection Path | Document ID | Purpose | Query Pattern (Zero Composite Indexes) |
| --- | --- | --- | --- |
| `offices` | `{officeId}` | Multi-branch hierarchy & exposure caps | Single-field range on `hierarchy` (`>=` / `<=`) or equality on `parentOfficeId` + in-memory status filter |
| `system_counters` | `office_numeric_seq` | Atomic monotonic integer generator for `office.numericId` | Direct document lookup by ID |
| `parties` | `{partyId}` | Unified Customers, Suppliers, Investors, Staff | Single-field range on `officeHierarchy` or equality on `taxOrIdRef` + in-memory `partyType` / `kycStatus` filter |

- **Default Seeded Offices:**
  - `HO-001`: `numericId: 1`, `name: "Head Office"`, `parentOfficeId: null`, `hierarchy: ".1."`, `depth: 0`, `openingDate: "2025-01-01"`, `status: "ACTIVE"`, `singleObligorLimitMinor: "50000000"` (`$500,000.00`).
  - `BR-002`: `numericId: 2`, `name: "East Branch"`, `parentOfficeId: "HO-001"`, `hierarchy: ".1.2."`, `depth: 1`, `openingDate: "2025-01-01"`, `status: "ACTIVE"`, `singleObligorLimitMinor: "15000000"` (`$150,000.00`).
- **Session Context Binding:** Top-bar office switcher stores active `officeId` in `x-demo-office` cookie (`await cookies()`). Every ledger posting scopes `gl_balances` to `${officeId}__${glCode}__${assetCode}`.
- **Pinned Server Exports (`src/modules/parties/`):**
  - `assertActivePartyTx(tx, ctx, partyId, allowedTypes): Promise<PartyDoc>`
  - `assertVerifiedSupplierTx(tx, ctx, supplierPartyId): Promise<PartyDoc>`
  - `computeUnifiedClientExposure(tx, ctx, partyId, officeScope, proposedAdditionalMinor?, enforceLimit?): Promise<UnifiedClientExposureResult>`
  - `isDescendantOffice(ancestorHierarchy, candidateHierarchy): boolean`

---

## 2. Complete State Transition Matrices

### 2.1 Client / Party KYC Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING : PARTY_CREATE / SUPPLIER_CREATE
    PENDING --> ACTIVE : PARTY_TRANSITION_STATUS (KYC approved)
    PENDING --> CLOSED : PARTY_TRANSITION_STATUS (application withdrawn/rejected)
    PENDING --> BLACKLISTED : PARTY_TRANSITION_STATUS (sanctions/fraud hit)
    ACTIVE --> ON_HOLD : PARTY_TRANSITION_STATUS (KYC refresh / compliance review)
    ON_HOLD --> ACTIVE : PARTY_TRANSITION_STATUS (review cleared)
    ON_HOLD --> CLOSED : PARTY_TRANSITION_STATUS (zero active exposure)
    ON_HOLD --> BLACKLISTED : PARTY_TRANSITION_STATUS (compliance block)
    ACTIVE --> CLOSED : PARTY_TRANSITION_STATUS (zero active exposure & deposits)
    CLOSED --> ACTIVE : PARTY_TRANSITION_STATUS (reactivation + KYC re-check)
    ACTIVE --> BLACKLISTED : PARTY_TRANSITION_STATUS (permanent origination ban)
```

### 2.2 Client KYC Transition Matrix

| From State | To State | Command Key | Guard Conditions | Error Code on Failure | Idempotency / Audit |
| --- | --- | --- | --- | --- | --- |
| `(none)` | `PENDING` | `PARTY:CREATE` | Owning `officeId` exists and is `ACTIVE`; unique `(taxOrIdRef, partyType)` | `OFFICE_NOT_ACTIVE`, `PARTY_DUPLICATE_TAX_ID` | Appends initial `statusHistory` entry |
| `PENDING` | `ACTIVE` | `PARTY:TRANSITION_STATUS` | Non-empty `reason`; valid KYC fields | `PARTY_INVALID_STATE_TRANSITION` | Increments `version` |
| `PENDING` | `CLOSED` | `PARTY:TRANSITION_STATUS` | Non-empty `reason` | `PARTY_INVALID_STATE_TRANSITION` | Increments `version` |
| `ACTIVE` | `ON_HOLD` | `PARTY:TRANSITION_STATUS` | Non-empty `reason`; blocks new financing origination while allowing repayments | `PARTY_INVALID_STATE_TRANSITION` | Increments `version` |
| `ON_HOLD` | `ACTIVE` | `PARTY:TRANSITION_STATUS` | Non-empty `reason` | `PARTY_INVALID_STATE_TRANSITION` | Increments `version` |
| `ACTIVE` / `ON_HOLD` | `CLOSED` | `PARTY:TRANSITION_STATUS` | `totalActiveExposureMinor === 0n` AND `activeMurabahaCount === 0` AND `activeSalamCount === 0` AND `activeDepositCount === 0` | `PARTY_HAS_ACTIVE_EXPOSURE` | Increments `version` |
| `CLOSED` | `ACTIVE` | `PARTY:TRANSITION_STATUS` | Owning `officeId` is `ACTIVE`; non-empty `reason` (reactivation) | `OFFICE_NOT_ACTIVE`, `PARTY_INVALID_STATE_TRANSITION` | Increments `version` |
| `PENDING` / `ACTIVE` / `ON_HOLD` | `BLACKLISTED` | `PARTY:TRANSITION_STATUS` | Non-empty compliance `reason` | `PARTY_REASON_REQUIRED` | Terminal status; blocks all new contracts and reactivation |
| `BLACKLISTED` | `ANY` | `PARTY:TRANSITION_STATUS` | Forbidden — `BLACKLISTED` cannot transition back to `ACTIVE` or `PENDING` | `PARTY_BLACKLISTED_TERMINAL` | N/A |

### 2.3 Supplier Verification Lifecycle Matrix

| From Status | To Status | Command Key | Guard Conditions | Procurement Eligibility | Error Code on Failure |
| --- | --- | --- | --- | --- | --- |
| `(none)` | `UNVERIFIED` | `SUPPLIER:CREATE` | Valid `tradeLicenseRef`, `settlementBankRef`, active `officeId` | **Blocked** (`SUPPLIER_NOT_VERIFIED`) | `OFFICE_NOT_ACTIVE`, `SUPPLIER_FIELDS_INCOMPLETE` |
| `UNVERIFIED` | `VERIFIED` | `SUPPLIER:VERIFY` | Party `kycStatus` is `ACTIVE` (or auto-activated during verification); actor `!== createdByUserId` when 4-eyes check enabled (`input.requireFourEyes ?? true`) | **Eligible** | `SELF_APPROVAL_FORBIDDEN`, `SUPPLIER_INVALID_VERIFICATION_TRANSITION` |
| `VERIFIED` | `SUSPENDED` | `SUPPLIER:VERIFY` | Non-empty `verificationNotes`; existing received POs may still be settled, but new POs are blocked | **Blocked** (`SUPPLIER_NOT_VERIFIED`) | `SUPPLIER_INVALID_VERIFICATION_TRANSITION` |
| `SUSPENDED` | `VERIFIED` | `SUPPLIER:VERIFY` | Non-empty `verificationNotes`; party `kycStatus === "ACTIVE"` | **Eligible** | `PARTY_NOT_ACTIVE` |
| `UNVERIFIED` / `VERIFIED` / `SUSPENDED` | `BLACKLISTED` | `SUPPLIER:VERIFY` | Non-empty `verificationNotes`; also transitions parent `party.kycStatus` to `BLACKLISTED` | **Permanently Blocked** | `SUPPLIER_INVALID_VERIFICATION_TRANSITION` |
| `BLACKLISTED` | `ANY` | `SUPPLIER:VERIFY` | Forbidden — terminal state | **Permanently Blocked** | `SUPPLIER_BLACKLISTED_TERMINAL` |

### 2.4 Office Hierarchy & Branch Transfer Guards

| Operation | Guard Condition | Error Code | HTTP |
| --- | --- | --- | --- |
| Create Root Office | Only allowed if no existing office has `parentOfficeId === null` | `ROOT_OFFICE_ALREADY_EXISTS` | `422` |
| Create Child Office | `parentOffice` must exist, be `ACTIVE`, and `openingDate >= parentOffice.openingDate` | `PARENT_OFFICE_NOT_ACTIVE`, `OFFICE_OPENING_DATE_BEFORE_PARENT` | `422` |
| Close Root Office | Root office (`parentOfficeId === null` / `hierarchy === ".1."`) can NEVER be closed | `ROOT_OFFICE_IMMUTABLE` | `422` |
| Close Branch Office | Must have zero `ACTIVE` child offices (`.{id}.*`), zero `ACTIVE` parties, and zero open contracts | `OFFICE_HAS_ACTIVE_CHILDREN`, `OFFICE_HAS_ACTIVE_PARTIES` | `422` |
| Transfer Party to New Branch | Target office must exist, be `ACTIVE`, differ from current `officeId`, and party must be `ACTIVE` with zero in-flight `PENDING` transfers | `BRANCH_TRANSFER_INVALID_TARGET`, `PARTY_NOT_ACTIVE` | `422` |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.1 Hierarchical Office Creation & Dot-Encoded Prefix Queries

```ts
// src/modules/parties/office-service.ts
import "server-only";

export async function createOfficeTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: CreateOfficeInput
): Promise<{ office: OfficeDoc; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  // === PHASE 1: READS ===
  if (!/^[A-Z0-9-]{3,16}$/.test(input.officeId)) {
    throw new BankingError("OFFICE_CODE_INVALID", 400, `Invalid officeId: ${input.officeId}`);
  }
  const limitMinor = BigInt(input.singleObligorLimitMinor);
  if (limitMinor <= 0n) {
    throw new BankingError("INVALID_EXPOSURE_LIMIT", 400, "singleObligorLimitMinor must be > 0.");
  }

  const officeRef = epochColFromCtx(db, ctx, "offices").doc(input.officeId);
  const seqRef = epochColFromCtx(db, ctx, "system_counters").doc("office_numeric_seq");

  const readRefs = [officeRef, seqRef];
  if (input.parentOfficeId !== null) {
    readRefs.push(epochColFromCtx(db, ctx, "offices").doc(input.parentOfficeId));
  }
  const snaps = await tx.getAll(...readRefs);
  const existingOfficeSnap = snaps[0];
  const seqSnap = snaps[1];
  const parentSnap = input.parentOfficeId !== null ? snaps[2] : null;

  let existingRootSnap: FirebaseFirestore.QuerySnapshot | null = null;
  if (input.parentOfficeId === null) {
    existingRootSnap = await tx.get(
      epochColFromCtx(db, ctx, "offices").where("parentOfficeId", "==", null).limit(1)
    );
  }

  // === PHASE 2: VALIDATION ===
  if (existingOfficeSnap.exists) {
    throw new BankingError("OFFICE_ALREADY_EXISTS", 409, `Office ${input.officeId} already exists.`);
  }

  const currentSeq = seqSnap.exists ? Number(seqSnap.data()!.value) : 0;
  const nextNumericId = currentSeq + 1;

  let hierarchy: string;
  let depth: number;

  if (input.parentOfficeId === null) {
    if (existingRootSnap && !existingRootSnap.empty) {
      throw new BankingError("ROOT_OFFICE_ALREADY_EXISTS", 422, "A root head office already exists.");
    }
    hierarchy = `.${nextNumericId}.`;
    depth = 0;
  } else {
    if (!parentSnap || !parentSnap.exists) {
      throw new BankingError("PARENT_OFFICE_NOT_FOUND", 422, `Parent office ${input.parentOfficeId} not found.`);
    }
    const parent = parentSnap.data() as OfficeDoc;
    if (parent.status !== "ACTIVE") {
      throw new BankingError("PARENT_OFFICE_NOT_ACTIVE", 422, `Parent office ${parent.officeId} is ${parent.status}.`);
    }
    if (input.openingDate < parent.openingDate) {
      throw new BankingError("OFFICE_OPENING_DATE_BEFORE_PARENT", 422, `Opening date ${input.openingDate} precedes parent opening date ${parent.openingDate}.`
      );
    }
    hierarchy = `${parent.hierarchy}${nextNumericId}.`;
    depth = parent.depth + 1;
  }

  const officeDoc: OfficeDoc = {
    officeId: input.officeId,
    numericId: nextNumericId,
    code: input.officeId,
    name: input.name.trim(),
    parentOfficeId: input.parentOfficeId,
    hierarchy,
    depth,
    openingDate: input.openingDate,
    status: "ACTIVE",
    singleObligorLimitMinor: limitMinor.toString(),
    createdByUserId: ctx.actorId,
    createdAtUtc: ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: 1,
  };

  // === PHASE 3: COMMIT CLOSURE ===
  return {
    office: officeDoc,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(seqRef, { value: nextNumericId, updatedAtUtc: ctx.nowIso }, { merge: true });
      writeTx.set(officeRef, officeDoc);
    },
  };
}

/**
 * Exact dot-encoded subtree membership test.
 * Because every hierarchy begins and ends with ".", ".1.2." matches ".1.2." and ".1.2.5.",
 * and NEVER matches ".1.20." (next char after ".1.2" is "0", not ".").
 */
export function isDescendantOffice(ancestorHierarchy: string, candidateHierarchy: string): boolean {
  return candidateHierarchy.startsWith(ancestorHierarchy);
}

/**
 * Firestore lexicographic range query for all offices in an ancestor subtree.
 * Uses UTF-8 sentinel "\uf8ff" after the trailing dot so ".1.2." .. ".1.2.\uf8ff"
 * strictly captures ".1.2." and ".1.2.<any>." while excluding ".1.20.".
 */
export function buildOfficeSubtreeQuery(
  ctx: ExecutionContext,
  collectionName: "offices" | "parties",
  hierarchyField: "hierarchy" | "officeHierarchy",
  ancestorHierarchy: string
): FirebaseFirestore.Query {
  return epochColFromCtx(db, ctx, collectionName)
    .where(hierarchyField, ">=", ancestorHierarchy)
    .where(hierarchyField, "<=", `${ancestorHierarchy}\uf8ff`);
}
```

### 3.2 Party KYC Lifecycle, Branch Transfer & Supplier Verification

```ts
// src/modules/parties/party-service.ts
import "server-only";

const ALLOWED_PARTY_TRANSITIONS: Record<PartyKycStatus, PartyKycStatus[]> = {
  PENDING: ["ACTIVE", "CLOSED", "BLACKLISTED"],
  ACTIVE: ["ON_HOLD", "CLOSED", "BLACKLISTED"],
  ON_HOLD: ["ACTIVE", "CLOSED", "BLACKLISTED"],
  CLOSED: ["ACTIVE"],
  BLACKLISTED: [],
};

const ALLOWED_SUPPLIER_VERIFICATION_TRANSITIONS: Record<
  SupplierVerificationStatus,
  SupplierVerificationStatus[]
> = {
  UNVERIFIED: ["VERIFIED", "BLACKLISTED"],
  VERIFIED: ["SUSPENDED", "BLACKLISTED"],
  SUSPENDED: ["VERIFIED", "BLACKLISTED"],
  BLACKLISTED: [],
};

export async function assertActivePartyTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  partyId: string,
  allowedTypes: PartyType[]
): Promise<PartyDoc> {
  const snap = await tx.get(epochColFromCtx(db, ctx, "parties").doc(partyId));
  if (!snap.exists) {
    throw new BankingError("PARTY_NOT_FOUND", 422, `Party ${partyId} does not exist.`);
  }
  const party = snap.data() as PartyDoc;
  if (!allowedTypes.includes(party.partyType)) {
    throw new BankingError("PARTY_TYPE_MISMATCH", 422, `Party ${partyId} has type ${party.partyType}; allowed: [${allowedTypes.join(", ")}].`
    );
  }
  if (party.kycStatus !== "ACTIVE") {
    throw new BankingError("PARTY_NOT_ACTIVE", 422, `Party ${partyId} is ${party.kycStatus}; must be ACTIVE.`
    );
  }
  return party;
}

export async function assertVerifiedSupplierTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  supplierPartyId: string
): Promise<PartyDoc> {
  const party = await assertActivePartyTx(tx, ctx, supplierPartyId, ["SUPPLIER"]);
  if (!party.supplierProfile || party.supplierProfile.verificationStatus !== "VERIFIED") {
    throw new BankingError("SUPPLIER_NOT_VERIFIED", 422, `Supplier ${supplierPartyId} verificationStatus is ${party.supplierProfile?.verificationStatus ?? "NONE"}; must be VERIFIED for procurement.`
    );
  }
  return party;
}

export async function transitionPartyStatusTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: TransitionPartyStatusInput
): Promise<{ party: PartyDoc; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  // === PHASE 1: READS ===
  const partyRef = epochColFromCtx(db, ctx, "parties").doc(input.partyId);
  const partySnap = await tx.get(partyRef);
  if (!partySnap.exists) {
    throw new BankingError("PARTY_NOT_FOUND", 404, `Party ${input.partyId} not found.`);
  }
  const party = partySnap.data() as PartyDoc;

  let targetOffice: OfficeDoc | null = null;
  if (input.transferToOfficeId && input.transferToOfficeId !== party.officeId) {
    const officeSnap = await tx.get(epochColFromCtx(db, ctx, "offices").doc(input.transferToOfficeId));
    if (officeSnap.exists) {
      targetOffice = officeSnap.data() as OfficeDoc;
    }
  }

  let owningOffice: OfficeDoc | null = null;
  if (party.kycStatus === "CLOSED" && input.targetStatus === "ACTIVE") {
    const ownSnap = await tx.get(epochColFromCtx(db, ctx, "offices").doc(party.officeId));
    if (ownSnap.exists) owningOffice = ownSnap.data() as OfficeDoc;
  }

  let exposureCheck: UnifiedClientExposureResult | null = null;
  if (input.targetStatus === "CLOSED") {
    exposureCheck = await computeUnifiedClientExposure(tx, ctx, party.partyId, {
      mode: "INSTITUTION_WIDE",
    });
  }

  // === PHASE 2: VALIDATION ===
  if (!input.reason || input.reason.trim().length < 3) {
    throw new BankingError("PARTY_REASON_REQUIRED", 400, "Transition reason must be at least 3 characters.");
  }
  if (input.expectedVersion !== undefined && party.version !== input.expectedVersion) {
    throw new BankingError("CONCURRENCY_CONFLICT", 409, `Expected version ${input.expectedVersion}, found ${party.version}.`);
  }
  if (party.kycStatus === "BLACKLISTED") {
    throw new BankingError("PARTY_BLACKLISTED_TERMINAL", 422, `Party ${party.partyId} is BLACKLISTED and immutable.`);
  }

  const isStatusChange = input.targetStatus !== party.kycStatus;
  if (isStatusChange && !ALLOWED_PARTY_TRANSITIONS[party.kycStatus].includes(input.targetStatus)) {
    throw new BankingError("PARTY_INVALID_STATE_TRANSITION", 422, `Transition ${party.kycStatus} -> ${input.targetStatus} is forbidden.`
    );
  }

  if (input.targetStatus === "CLOSED" && exposureCheck) {
    if (
      exposureCheck.totalActiveExposureMinor > 0n ||
      exposureCheck.activeMurabahaCount > 0 ||
      exposureCheck.activeSalamCount > 0 ||
      exposureCheck.activeDepositCount > 0
    ) {
      throw new BankingError("PARTY_HAS_ACTIVE_EXPOSURE", 422, `Cannot close party ${party.partyId}: active exposure=${exposureCheck.totalActiveExposureMinor} minor units, murabaha=${exposureCheck.activeMurabahaCount}, salam=${exposureCheck.activeSalamCount}, deposits=${exposureCheck.activeDepositCount}.`
      );
    }
  }

  if (party.kycStatus === "CLOSED" && input.targetStatus === "ACTIVE") {
    if (!owningOffice || owningOffice.status !== "ACTIVE") {
      throw new BankingError("OFFICE_NOT_ACTIVE", 422, `Cannot reactivate party in closed office ${party.officeId}.`);
    }
  }

  let nextOfficeId = party.officeId;
  let nextOfficeHierarchy = party.officeHierarchy;
  if (input.transferToOfficeId && input.transferToOfficeId !== party.officeId) {
    if (input.targetStatus !== "ACTIVE") {
      throw new BankingError("BRANCH_TRANSFER_REQUIRES_ACTIVE", 422, "Party must be ACTIVE to transfer branches.");
    }
    if (!targetOffice || targetOffice.status !== "ACTIVE") {
      throw new BankingError("BRANCH_TRANSFER_INVALID_TARGET", 422, `Target office ${input.transferToOfficeId} is missing or CLOSED.`);
    }
    nextOfficeId = targetOffice.officeId;
    nextOfficeHierarchy = targetOffice.hierarchy;
  }

  const nextParty: PartyDoc = {
    ...party,
    officeId: nextOfficeId,
    officeHierarchy: nextOfficeHierarchy,
    kycStatus: input.targetStatus,
    solvencyStatus: input.solvencyStatus ?? party.solvencyStatus,
    supplierProfile:
      input.targetStatus === "BLACKLISTED" && party.supplierProfile
        ? { ...party.supplierProfile, verificationStatus: "BLACKLISTED" }
        : party.supplierProfile,
    statusHistory: [
      ...party.statusHistory,
      {
        fromStatus: party.kycStatus,
        toStatus: input.targetStatus,
        reason: input.reason.trim(),
        changedByUserId: ctx.actorId,
        changedAtUtc: ctx.nowIso,
      },
    ],
    updatedAtUtc: ctx.nowIso,
    version: party.version + 1,
  };

  // === PHASE 3: COMMIT ===
  return {
    party: nextParty,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(partyRef, nextParty);
    },
  };
}

export async function verifySupplierTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: VerifySupplierInput
): Promise<{ party: PartyDoc; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  const partyRef = epochColFromCtx(db, ctx, "parties").doc(input.partyId);
  const snap = await tx.get(partyRef);
  if (!snap.exists) {
    throw new BankingError("PARTY_NOT_FOUND", 404, `Supplier ${input.partyId} not found.`);
  }
  const party = snap.data() as PartyDoc;
  if (party.partyType !== "SUPPLIER" || !party.supplierProfile) {
    throw new BankingError("PARTY_TYPE_MISMATCH", 422, `Party ${input.partyId} is not a SUPPLIER.`);
  }
  if (input.expectedVersion !== undefined && party.version !== input.expectedVersion) {
    throw new BankingError("CONCURRENCY_CONFLICT", 409, `Expected version ${input.expectedVersion}, found ${party.version}.`);
  }

  const currentVerif = party.supplierProfile.verificationStatus;
  if (currentVerif === "BLACKLISTED") {
    throw new BankingError("SUPPLIER_BLACKLISTED_TERMINAL", 422, `Supplier ${party.partyId} is permanently BLACKLISTED.`);
  }
  if (!ALLOWED_SUPPLIER_VERIFICATION_TRANSITIONS[currentVerif].includes(input.targetVerificationStatus)) {
    throw new BankingError("SUPPLIER_INVALID_VERIFICATION_TRANSITION", 422, `Supplier verification transition ${currentVerif} -> ${input.targetVerificationStatus} is forbidden.`
    );
  }
  if (
    input.targetVerificationStatus === "VERIFIED" &&
    (input.requireFourEyes ?? true) &&
    party.createdByUserId === ctx.actorId
  ) {
    throw new BankingError("SELF_APPROVAL_FORBIDDEN", 422, "Supplier creator cannot self-verify when 4-eyes separation is required."
    );
  }

  const nextKycStatus: PartyKycStatus =
    input.targetVerificationStatus === "BLACKLISTED"
      ? "BLACKLISTED"
      : input.targetVerificationStatus === "VERIFIED" && party.kycStatus === "PENDING"
        ? "ACTIVE"
        : party.kycStatus;

  const nextParty: PartyDoc = {
    ...party,
    kycStatus: nextKycStatus,
    supplierProfile: {
      ...party.supplierProfile,
      verificationStatus: input.targetVerificationStatus,
      verifiedByUserId:
        input.targetVerificationStatus === "VERIFIED" ? ctx.actorId : party.supplierProfile.verifiedByUserId,
      verifiedAtUtc:
        input.targetVerificationStatus === "VERIFIED" ? ctx.nowIso : party.supplierProfile.verifiedAtUtc,
      verificationNotes: input.verificationNotes.trim(),
    },
    statusHistory:
      nextKycStatus !== party.kycStatus
        ? [
            ...party.statusHistory,
            {
              fromStatus: party.kycStatus,
              toStatus: nextKycStatus,
              reason: `Supplier verification -> ${input.targetVerificationStatus}: ${input.verificationNotes.trim()}`,
              changedByUserId: ctx.actorId,
              changedAtUtc: ctx.nowIso,
            },
          ]
        : party.statusHistory,
    updatedAtUtc: ctx.nowIso,
    version: party.version + 1,
  };

  return {
    party: nextParty,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(partyRef, nextParty);
    },
  };
}
```

### 3.3 Unified Client Credit Exposure Aggregation (`computeUnifiedClientExposure`)

```ts
// src/modules/parties/exposure-service.ts
import "server-only";

const GLOBAL_DEFAULT_SINGLE_OBLIGOR_LIMIT_MINOR = 50_000_000n; // $500,000.00 USD

export interface ExposureOfficeScope {
  mode: OfficeScopeMode;
  officeId?: string;
}

export async function computeUnifiedClientExposure(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  partyId: string,
  officeScope: ExposureOfficeScope,
  proposedAdditionalMinor: bigint = 0n,
  enforceLimit: boolean = false
): Promise<UnifiedClientExposureResult> {
  // === PHASE 1: READS ===
  const partySnap = await tx.get(epochColFromCtx(db, ctx, "parties").doc(partyId));
  if (!partySnap.exists) {
    throw new BankingError("PARTY_NOT_FOUND", 422, `Party ${partyId} not found.`);
  }
  const party = partySnap.data() as PartyDoc;

  const owningOfficeSnap = await tx.get(epochColFromCtx(db, ctx, "offices").doc(party.officeId));
  const owningOffice = owningOfficeSnap.exists ? (owningOfficeSnap.data() as OfficeDoc) : null;

  let scopeHierarchy: string | null = null;
  if (officeScope.mode === "OFFICE_SUBTREE") {
    const scopeOfficeId = officeScope.officeId ?? party.officeId;
    const scopeSnap =
      scopeOfficeId === party.officeId
        ? owningOfficeSnap
        : await tx.get(epochColFromCtx(db, ctx, "offices").doc(scopeOfficeId));
    if (!scopeSnap.exists) {
      throw new BankingError("OFFICE_NOT_FOUND", 422, `Scope office ${scopeOfficeId} not found.`);
    }
    scopeHierarchy = (scopeSnap.data() as OfficeDoc).hierarchy;
  }

  // Single-field queries scoped to epoch; active statuses are filtered in memory (zero composite indexes)
  const murabahaQuery = epochColFromCtx(db, ctx, "murabaha_contracts")
    .where("partyId", "==", partyId);

  const salamQuery = epochColFromCtx(db, ctx, "salam_contracts")
    .where("sellerPartyId", "==", partyId);

  const depositQuery = epochColFromCtx(db, ctx, "deposit_accounts")
    .where("partyId", "==", partyId);

  const [murabahaSnap, salamSnap, depositSnap] = await Promise.all([
    tx.get(murabahaQuery),
    tx.get(salamQuery),
    tx.get(depositQuery),
  ]);

  // === PHASE 2: EXACT BIGINT AGGREGATION ===
  let murabahaPrincipalMinor = 0n;
  let murabahaDeferredMarginMinor = 0n;
  let tawidhReceivableMinor = 0n;
  let activeMurabahaCount = 0;

  for (const doc of murabahaSnap.docs) {
    const c = doc.data();
    if (!["ACTIVE", "OVERDUE", "RESCHEDULED"].includes(c.status)) continue;
    if (!matchesOfficeScope(c.officeId, c.officeHierarchy, officeScope, scopeHierarchy)) continue;
    activeMurabahaCount += 1;
    // GL 1210 (or 1230 when overdue) principal outstanding
    murabahaPrincipalMinor += BigInt(c.outstandingPrincipalMinor ?? "0");
    // GL 1215 deferred margin receivable outstanding
    murabahaDeferredMarginMinor += BigInt(c.outstandingDeferredMarginMinor ?? "0");
    // GL 1240 accrued Ta'widh recovery receivable
    tawidhReceivableMinor += BigInt(c.outstandingTawidhMinor ?? "0");
  }

  let salamAdvanceMinor = 0n;
  let activeSalamCount = 0;

  for (const doc of salamSnap.docs) {
    const s = doc.data();
    if (!["ACTIVE", "EXTENDED", "DEFAULTED"].includes(s.status)) continue;
    if (!matchesOfficeScope(s.officeId, s.officeHierarchy, officeScope, scopeHierarchy)) continue;
    activeSalamCount += 1;
    // GL 1220 Salam capital advance outstanding
    salamAdvanceMinor += BigInt(s.outstandingAdvanceMinor ?? "0");
  }

  let activeDepositCount = 0;
  for (const doc of depositSnap.docs) {
    const d = doc.data();
    if (!["ACTIVE", "DORMANT", "FROZEN"].includes(d.status)) continue;
    if (!matchesOfficeScope(d.officeId, d.officeHierarchy, officeScope, scopeHierarchy)) continue;
    activeDepositCount += 1;
  }

  const totalActiveExposureMinor =
    murabahaPrincipalMinor +
    murabahaDeferredMarginMinor +
    tawidhReceivableMinor +
    salamAdvanceMinor;

  const projectedTotalExposureMinor = totalActiveExposureMinor + proposedAdditionalMinor;

  const effectiveLimitMinor =
    party.singleObligorOverrideLimitMinor !== null
      ? BigInt(party.singleObligorOverrideLimitMinor)
      : owningOffice !== null
        ? BigInt(owningOffice.singleObligorLimitMinor)
        : GLOBAL_DEFAULT_SINGLE_OBLIGOR_LIMIT_MINOR;

  const remainingHeadroomMinor = effectiveLimitMinor - projectedTotalExposureMinor;
  const isLimitExceeded = projectedTotalExposureMinor > effectiveLimitMinor;

  if (enforceLimit && isLimitExceeded) {
    throw new BankingError("EXPOSURE_LIMIT_EXCEEDED", 422, `Party ${partyId} projected exposure ${projectedTotalExposureMinor} exceeds single-obligor limit ${effectiveLimitMinor} (current=${totalActiveExposureMinor}, proposed=${proposedAdditionalMinor}).`
    );
  }

  return {
    partyId,
    officeScopeMode: officeScope.mode,
    scopeOfficeId: officeScope.officeId ?? null,
    scopeHierarchy,
    murabahaPrincipalMinor,
    murabahaDeferredMarginMinor,
    tawidhReceivableMinor,
    salamAdvanceMinor,
    totalActiveExposureMinor,
    proposedAdditionalMinor,
    projectedTotalExposureMinor,
    effectiveLimitMinor,
    remainingHeadroomMinor,
    isLimitExceeded,
    activeMurabahaCount,
    activeSalamCount,
    activeDepositCount,
  };
}

function matchesOfficeScope(
  docOfficeId: string,
  docOfficeHierarchy: string | undefined,
  scope: ExposureOfficeScope,
  scopeHierarchy: string | null
): boolean {
  if (scope.mode === "INSTITUTION_WIDE") return true;
  if (scope.mode === "EXACT_OFFICE") return docOfficeId === scope.officeId;
  if (scope.mode === "OFFICE_SUBTREE" && scopeHierarchy && docOfficeHierarchy) {
    return isDescendantOffice(scopeHierarchy, docOfficeHierarchy);
  }
  return false;
}
```

---

## 4. Accounting Scope Verification & Master-Data Reversal Semantics

### 4.1 GL Control Account Mapping of Exposure & Office Scope

Master-data commands (`OFFICE:CREATE`, `PARTY:CREATE`, `PARTY:TRANSITION_STATUS`, `SUPPLIER:CREATE`, `SUPPLIER:VERIFY`) post **zero** direct GL journal entries. Instead, they govern ledger partitioning and control-account exposure invariants:

| Master-Data Attribute / Metric | Downstream GL Control Account(s) | Accounting / Shariah Enforcement Effect |
| --- | --- | --- |
| `office.officeId` | All `gl_balances/{officeId}__{glCode}__{assetCode}` | Isolates trial balance per branch; subtree rollups aggregate across `hierarchy` prefix |
| `party.solvencyStatus = "INSOLVENT_DISTRESSED"` | `2410` (`CHARITY_TAZIR_POOL`) | Hard-blocks assessing Ta'zir penalty on overdue Murabaha installments |
| `murabahaPrincipalMinor` | `1210` (`Murabaha Principal`) / `1230` (`Overdue/NPL Recv`) | Summed into `totalActiveExposureMinor` against `singleObligorLimitMinor` |
| `murabahaDeferredMarginMinor` | `1215` (`Murabaha Deferred Margin Recv`) | Summed into gross receivable exposure; reconciled against `2310` (`Unearned Margin`) |
| `tawidhReceivableMinor` | `1240` (`Accrued Fee & Ta'widh Recv`) | Summed into total obligor exposure before new origination or party closure |
| `salamAdvanceMinor` | `1220` (`Salam Capital Advance`) | Summed into counterparty exposure for Salam agricultural/commodity producers |
| `supplierProfile.verificationStatus = "VERIFIED"` | `1430`, `1410`, `2210` (`PROC-STD`) | Mandatory pre-condition before `PROCUREMENT_PO:CREATE` / `PROCUREMENT_PO:APPROVE` |

### 4.2 Non-Financial Reversal / Undo Semantics (Audit Trail Preservation)

Because master-data mutations do not post GL entries, "reversing" an operational hold, closure, or suspension is executed as a forward state transition that appends a new immutable record to `party.statusHistory[]`:

- **Undo Hold:** `ON_HOLD -> ACTIVE` via `PARTY:TRANSITION_STATUS` (preserves original hold entry in `statusHistory[]`).
- **Undo Closure (Reactivation):** `CLOSED -> ACTIVE` via `PARTY:TRANSITION_STATUS` (requires owning office to be `ACTIVE`).
- **Undo Supplier Suspension:** `SUSPENDED -> VERIFIED` via `SUPPLIER:VERIFY`.
- **Irreversible Compliance Block:** `BLACKLISTED` has no reverse transition; historical contracts may only be collected or written off, never originated.

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-05-01`: Dot-Encoded Office Hierarchy & Prefix Isolation (No `.1.2.` vs `.1.20.` Collision)

- **Pre-State:** `HO-001` (`numericId: 1`, `hierarchy: ".1."`, `openingDate: "2025-01-01"`), `system_counters/office_numeric_seq.value = 1`.
- **Operations:**
  1. `OFFICE:CREATE` `BR-002` under `HO-001` (`openingDate: "2025-02-01"`) -> `numericId: 2`, `hierarchy: ".1.2."`, `depth: 1`.
  2. Advance sequence to `19`; `OFFICE:CREATE` `BR-020` under `HO-001` (`openingDate: "2025-02-01"`) -> `numericId: 20`, `hierarchy: ".1.20."`, `depth: 1`.
  3. `OFFICE:CREATE` `SUB-005` under `BR-002` (`openingDate: "2025-03-01"`) -> `numericId: 21`, `hierarchy: ".1.2.21."`, `depth: 2`.
  4. Attempt `OFFICE:CREATE` `SUB-BAD` under `BR-002` with `openingDate: "2025-01-15"` (< parent `2025-02-01`) -> throws `422 OFFICE_OPENING_DATE_BEFORE_PARENT`.
  5. Attempt to close root office `HO-001` -> throws `422 ROOT_OFFICE_IMMUTABLE`.
- **Assertions:**
  - `isDescendantOffice(".1.2.", ".1.2.") === true`
  - `isDescendantOffice(".1.2.", ".1.2.21.") === true`
  - `isDescendantOffice(".1.2.", ".1.20.") === false`
  - Subtree query `[".1.2.", ".1.2.\uf8ff"]` returns exact set `["BR-002", "SUB-005"]` (count `2`, strictly excluding `BR-020` and `HO-001`).

### `GV-05-02`: Client KYC Lifecycle, Active Exposure Closure Guard & Reactivation

*(Adapted from Fineract Module 08 `TV_GROUP_LIFECYCLE_AND_CLIENT_MEMBERSHIP` and `ClientLifecycleWritePlatformService`)*

- **Pre-State:** Active office `BR-002` (`.1.2.`).
- **Step 1 (`PARTY:CREATE`):** Create `PTY-CUST-101` (`partyType: "CUSTOMER"`, `activateImmediately: false`).
  - Post-State: `kycStatus = "PENDING"`, `version = 1`, `statusHistory.length = 1`.
- **Step 2 (`PARTY:TRANSITION_STATUS`):** `PENDING -> ACTIVE` (`reason: "KYC documents verified"`).
  - Post-State: `kycStatus = "ACTIVE"`, `version = 2`.
- **Step 3 (`PARTY:TRANSITION_STATUS`):** `ACTIVE -> ON_HOLD` (`reason: "Annual KYC refresh"`), then `ON_HOLD -> ACTIVE` (`reason: "Refresh complete"`).
  - Post-State: `kycStatus = "ACTIVE"`, `version = 4`.
- **Step 4 (Closure Guard with Active Contract):** Client has 1 active Murabaha contract (`outstandingPrincipalMinor: "500000"`, `outstandingDeferredMarginMinor: "75000"`). Attempt `ACTIVE -> CLOSED`.
  - Expected Result: Throws `422 PARTY_HAS_ACTIVE_EXPOSURE` (`totalActiveExposureMinor = 575000n`). `kycStatus` remains `"ACTIVE"`, `version = 4`.
- **Step 5 (Closure after Zero Exposure & Reactivation):** Murabaha contract closes (`totalActiveExposureMinor = 0n`, `activeDepositCount = 0`).
  - Execute `ACTIVE -> CLOSED` -> succeeds (`kycStatus = "CLOSED"`, `version = 5`).
  - Execute `CLOSED -> ACTIVE` (`reason: "Returning client re-onboarded"`) -> succeeds (`kycStatus = "ACTIVE"`, `version = 6`, `statusHistory.length = 6`).

### `GV-05-03`: Supplier Verification Lifecycle & Procurement Eligibility Guard

- **Step 1 (`SUPPLIER:CREATE`):** User `USR-MAKER` creates `PTY-SUP-201` (`tradeLicenseRef: "TL-8841"`, `settlementBankRef: "IBAN-9901"`).
  - Post-State: `kycStatus = "PENDING"`, `supplierProfile.verificationStatus = "UNVERIFIED"`.
- **Step 2 (Unverified Procurement Block):** `assertVerifiedSupplierTx(tx, ctx, "PTY-SUP-201")` -> throws `422 PARTY_NOT_ACTIVE` (and if `kycStatus` were `ACTIVE` while `UNVERIFIED`, throws `422 SUPPLIER_NOT_VERIFIED`).
- **Step 3 (Maker-Checker Self-Verify Block):** `USR-MAKER` calls `SUPPLIER:VERIFY` (`targetVerificationStatus: "VERIFIED"`, default `requireFourEyes: true`) -> throws `422 SELF_APPROVAL_FORBIDDEN`.
- **Step 4 (Checker Verification):** `USR-CHECKER` calls `SUPPLIER:VERIFY` (`targetVerificationStatus: "VERIFIED"`).
  - Post-State: `kycStatus = "ACTIVE"`, `supplierProfile.verificationStatus = "VERIFIED"`, `verifiedByUserId = "USR-CHECKER"`. `assertVerifiedSupplierTx` now passes.
- **Step 5 (Suspension & Blacklist):**
  - `VERIFIED -> SUSPENDED` -> `assertVerifiedSupplierTx` throws `422 SUPPLIER_NOT_VERIFIED`.
  - `SUSPENDED -> BLACKLISTED` -> `kycStatus = "BLACKLISTED"`, `verificationStatus = "BLACKLISTED"`.
  - Subsequent `BLACKLISTED -> VERIFIED` -> throws `422 SUPPLIER_BLACKLISTED_TERMINAL`.

### `GV-05-04`: Unified Client Credit Exposure Aggregation & Single-Obligor Limit Guard

- **Pre-State:**
  - Office `BR-002` has `singleObligorLimitMinor = "1500000"` (`$15,000.00 USD`).
  - Party `PTY-CUST-301` (`officeId: "BR-002"`, `singleObligorOverrideLimitMinor: null`) holds:
    - Murabaha Contract `MRB-001` (`ACTIVE`, `BR-002`):
      - `outstandingPrincipalMinor = "1000000"` (`$10,000.00` — GL `1210`)
      - `outstandingDeferredMarginMinor = "150000"` (`$1,500.00` — GL `1215`)
      - `outstandingTawidhMinor = "10000"` (`$100.00` — GL `1240`)
    - Salam Contract `SLM-001` (`ACTIVE`, `BR-002`):
      - `outstandingAdvanceMinor = "250000"` (`$2,500.00` — GL `1220`)
- **Intermediate Calculation (Exact `BigInt`):**
  - `totalActiveExposureMinor = 1000000n + 150000n + 10000n + 250000n = 1410000n` (`$14,100.00`).
  - `effectiveLimitMinor = 1500000n` (`$15,000.00`).
  - `remainingHeadroomMinor` (with `proposedAdditionalMinor = 0n`) `= 1500000n - 1410000n = 90000n` (`$900.00`).
- **Case A (Exceeds Single-Obligor Limit):**
  - Call `computeUnifiedClientExposure(tx, ctx, "PTY-CUST-301", { mode: "OFFICE_SUBTREE", officeId: "BR-002" }, 100000n, true)`.
  - `projectedTotalExposureMinor = 1510000n > 1500000n` -> throws `422 EXPOSURE_LIMIT_EXCEEDED`.
- **Case B (Exact Headroom Boundary Passes):**
  - Call `computeUnifiedClientExposure(tx, ctx, "PTY-CUST-301", { mode: "OFFICE_SUBTREE", officeId: "BR-002" }, 90000n, true)`.
  - `projectedTotalExposureMinor = 1500000n <= 1500000n` -> passes with `isLimitExceeded = false`, `remainingHeadroomMinor = 0n`.
