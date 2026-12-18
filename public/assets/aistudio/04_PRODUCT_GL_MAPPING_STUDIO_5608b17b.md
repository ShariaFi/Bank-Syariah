# 04 — Dynamic Product-to-GL Accounting Mapping Studio (V3 Full-Depth Specification)

**Module Path:** `src/modules/products/` (`import "server-only"`)  
**Domain Provenance:** Apache Fineract Module 01 (`acc_product_mapping`, `ProductToGLAccountMappingFromApiJsonDeserializer`, `AccountingProcessorHelperImpl`) adapted for Islamic Banking Shariah-Segregated Accounting.  
**Canonical Command Keys:** `PRODUCT_MAPPING:UPSERT`  
**Zero-Hardcoding Lock:** No business module (`procurement`, `deposits`, `teller`, `murabaha`, `salam`, `investment-pool`, `equity`) may embed a literal GL account code string. Every accounting leg MUST resolve dynamically through `resolveProductGl` and `resolveProductRule`.

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Core Enums & Primitive Types

```ts
// src/modules/products/types.ts
import "server-only";

export type AssetCode = "USD" | "GOLD_G" | "SPEC_UNIT";

export type GlClassification =
  | "ASSET"
  | "LIABILITY"
  | "EQUITY"
  | "INCOME"
  | "EXPENSE"
  | "OFF_BALANCE_SHEET";

export type GlNormalBalance = "DEBIT" | "CREDIT";

export type AccountingRegime =
  | "CASH_BASED"
  | "ACCRUAL_PERIODIC"
  | "ACCRUAL_UPFRONT";

export type ProductDomainType =
  | "DEPOSIT_WADIAH"
  | "CUSTODY_METAL"
  | "PROCUREMENT"
  | "TELLER_VAULT"
  | "MURABAHA"
  | "SALAM"
  | "INVESTMENT_POOL_SYIRKAH"
  | "MEMBER_SHARES";

export type ProductLifecycleStatus =
  | "DRAFT"
  | "ACTIVE"
  | "DEPRECATED"
  | "ARCHIVED";

export type PaymentChannelCode =
  | "CASH_VAULT"
  | "TELLER"
  | "WIRE"
  | "DEPOSIT_AUTO";

export type ChargeOverrideCode =
  | "TAZIR"
  | "TAWIDH"
  | "SERVICE_FEE"
  | "CUSTODY_FEE";

export type ProductGlRole =
  | "FUND_SOURCE"
  | "TELLER_CASH"
  | "VAULT_CASH"
  | "VAULT_BULLION"
  | "DEPOSIT_CONTROL"
  | "CUSTODY_LIABILITY"
  | "HOLD_ESCROW"
  | "OPENING_CONTRA"
  | "FEE_INCOME"
  | "INVENTORY_ASSET"
  | "GOODS_IN_TRANSIT"
  | "SUPPLIER_PAYABLE"
  | "CASH_VARIANCE"
  | "CAPITAL_FUNDING_CONTRA"
  | "RECEIVABLE_CONTROL"
  | "DEFERRED_MARGIN_RECV"
  | "OVERDUE_RECEIVABLE"
  | "TAWIDH_RECEIVABLE"
  | "UNEARNED_MARGIN"
  | "OVERPAYMENT_SUSPENSE"
  | "RECOGNIZED_MARGIN_INCOME"
  | "LOSS_ALLOWANCE"
  | "PROVISION_EXPENSE"
  | "WRITE_OFF_EXPENSE"
  | "BAD_DEBT_RECOVERY"
  | "CHARITY_TAZIR_POOL"
  | "TAWIDH_RECOVERY_INCOME"
  | "SALAM_ADVANCE"
  | "SALAM_SPEC_CONTROL"
  | "SALAM_SPEC_MEMO"
  | "SALAM_INVENTORY"
  | "SALAM_TRADING_GAIN"
  | "OPERATING_LOSS_EXPENSE"
  | "MULTI_ASSET_BRIDGE"
  | "TEMP_SYIRKAH_POOL"
  | "PROFIT_DIST_EXPENSE"
  | "DIST_CLEARING"
  | "EQUITY_PAID_IN"
  | "EQUITY_DIVIDEND_DEBIT";
```

### 1.2 Role Specification & Resolution Contracts

```ts
export interface ProductGlRoleSpec {
  role: ProductGlRole;
  expectedClassification: GlClassification;
  expectedNormalBalance: GlNormalBalance;
  requiredAssets: AssetCode[]; // Empty array means any asset matching product primaryAsset
  shariahCharityOnly?: boolean; // When true, GL code MUST be in Liability 2400 group (2410/2420)
}

export interface ProductGlMappingDoc {
  productCode: string; // Document ID: e.g. "MRB-RETAIL-01"
  displayName: string;
  domainType: ProductDomainType;
  primaryAsset: AssetCode;
  supportedAssets: AssetCode[];
  accountingRegime: AccountingRegime;
  status: ProductLifecycleStatus;
  /**
   * Base role-to-GL map. Every role required by the product's domainType
   * MUST be present before transitioning to ACTIVE.
   */
  roleBindings: Partial<Record<ProductGlRole, string>>;
  /**
   * Channel-specific overrides applied when resolving FUND_SOURCE (or cash settlement roles).
   * Example: { WIRE: "1140", DEPOSIT_AUTO: "2110", TELLER: "1120" }
   */
  paymentTypeOverrides: Partial<Record<PaymentChannelCode, string>>;
  /**
   * Charge-specific overrides taking highest precedence over paymentTypeOverrides and baseRole.
   * Example: { TAZIR: "2410", TAWIDH: "4230" }
   */
  chargeOverrides: Partial<Record<ChargeOverrideCode, string>>;
  updatedByUserId: string;
  updatedAtUtc: string; // ISO-8601 UTC timestamp
  createdAtUtc: string;
  version: number; // Monotonically increasing optimistic lock
}

export interface ProductGlMappingRevisionDoc {
  revisionId: string; // `${productCode}__v${version}`
  productCode: string;
  version: number;
  snapshot: ProductGlMappingDoc;
  changedByUserId: string;
  changeReason: string;
  recordedAtUtc: string;
}

export interface ResolveProductGlOptions {
  paymentType?: PaymentChannelCode;
  chargeCode?: ChargeOverrideCode;
  assetCode?: AssetCode; // Defaults to product.primaryAsset when omitted
  allowDeprecatedProduct?: boolean; // Defaults to true for existing-contract servicing
}

export interface ResolvedGlAccount {
  glCode: string;
  glName: string;
  classification: GlClassification;
  normalBalance: GlNormalBalance;
  resolutionSource: "CHARGE_OVERRIDE" | "PAYMENT_TYPE_OVERRIDE" | "BASE_ROLE";
  resolvedFromKey: string;
  productCode: string;
  productVersion: number;
}

export interface UpsertProductMappingInput {
  productCode: string;
  displayName: string;
  domainType: ProductDomainType;
  primaryAsset: AssetCode;
  supportedAssets: AssetCode[];
  accountingRegime: AccountingRegime;
  status: ProductLifecycleStatus;
  roleBindings: Partial<Record<ProductGlRole, string>>;
  paymentTypeOverrides?: Partial<Record<PaymentChannelCode, string>>;
  chargeOverrides?: Partial<Record<ChargeOverrideCode, string>>;
  changeReason: string;
  expectedVersion?: number;
}
```

### 1.3 Firestore Collections, Query Patterns & Serialization Rules

| Collection Path | Document ID | Purpose | Query Pattern (Zero Composite Indexes) |
| --- | --- | --- | --- |
| `product_gl_mappings` | `{productCode}` | Active product-to-GL mapping definitions | Direct doc lookup via `epochDocFromCtx`; bounded collection scan with in-memory `.filter()` / `.sort()` for Studio listings |
| `product_gl_mapping_revisions` | `{productCode}__v{version}` | Immutable audit trail of every mapping mutation | Single-field `.where("productCode", "==", productCode)` with in-memory `.sort((a, b) => b.version - a.version)` |
| `gl_accounts` | `{glCode}` | Canonical 70-account Chart of Accounts (read by validator) | Direct/batch `tx.getAll(...)` by `glCode`; single-field `.where("usage", "==", "DETAIL")` with in-memory filter |

- **Security Rules:** `allow read, write: if false;` on all collections. Access is strictly server-only via Firebase Admin SDK.
- **BigInt Serialization:** `ProductGlMappingDoc` contains no monetary fields, but any Server Action or API route returning mapping diagnostics alongside contract balances MUST pass payloads through `serializeBigInts<T>(data)`.
- **Pinned Server Exports (`src/modules/accounting/product-gl.service.ts` / `src/modules/products/product-accounting-service.ts`):**
  - `loadProductGlMappingTx(tx, ctx, productCode)`
  - `resolveProductGl(tx, ctx, productCode, role, options?)`
  - `resolveProductRule(tx, ctx, productCode)`
  - `batchResolveProductGlsTx(tx, ctx, productCode, requests)`
  - `upsertProductGlMappingTx(tx, ctx, input)`

### 1.4 Canonical Role Classification Registry

Every `ProductGlRole` has a statically locked expected GL classification and normal balance enforced during both upsert and runtime resolution:

| Logical Role | Expected Classification | Normal Balance | Shariah / Asset Constraint |
| --- | --- | --- | --- |
| `FUND_SOURCE` | `ASSET` | `DEBIT` | Override `DEPOSIT_AUTO` may map to `LIABILITY` (`2110`) |
| `TELLER_CASH` | `ASSET` | `DEBIT` | `USD` |
| `VAULT_CASH` | `ASSET` | `DEBIT` | `USD` |
| `VAULT_BULLION` | `ASSET` | `DEBIT` | `GOLD_G` |
| `DEPOSIT_CONTROL` | `LIABILITY` | `CREDIT` | `USD` |
| `CUSTODY_LIABILITY` | `LIABILITY` | `CREDIT` | `GOLD_G` |
| `HOLD_ESCROW` | `LIABILITY` | `CREDIT` | `USD` or `GOLD_G` |
| `OPENING_CONTRA` | `ASSET` | `DEBIT` | Wildcard `"*"` allowed (`1930`) |
| `FEE_INCOME` | `INCOME` | `CREDIT` | `USD` |
| `INVENTORY_ASSET` | `ASSET` | `DEBIT` | `USD` |
| `GOODS_IN_TRANSIT` | `ASSET` | `DEBIT` | `USD` |
| `SUPPLIER_PAYABLE` | `LIABILITY` | `CREDIT` | `USD` |
| `CASH_VARIANCE` | `EXPENSE` | `DEBIT` | `USD` |
| `CAPITAL_FUNDING_CONTRA` | `EQUITY` | `CREDIT` | `USD` |
| `RECEIVABLE_CONTROL` | `ASSET` | `DEBIT` | `USD` |
| `DEFERRED_MARGIN_RECV` | `ASSET` | `DEBIT` | `USD` |
| `OVERDUE_RECEIVABLE` | `ASSET` | `DEBIT` | `USD` |
| `TAWIDH_RECEIVABLE` | `ASSET` | `DEBIT` | `USD` |
| `UNEARNED_MARGIN` | `LIABILITY` | `CREDIT` | `USD` |
| `OVERPAYMENT_SUSPENSE` | `LIABILITY` | `CREDIT` | `USD` |
| `RECOGNIZED_MARGIN_INCOME` | `INCOME` | `CREDIT` | `USD` |
| `LOSS_ALLOWANCE` | `ASSET` | `CREDIT` | Contra-Asset (`1310`) |
| `PROVISION_EXPENSE` | `EXPENSE` | `DEBIT` | `USD` |
| `WRITE_OFF_EXPENSE` | `EXPENSE` | `DEBIT` | `USD` |
| `BAD_DEBT_RECOVERY` | `INCOME` | `CREDIT` | `USD` |
| `CHARITY_TAZIR_POOL` | `LIABILITY` | `CREDIT` | **Hard Guard:** MUST NOT be `INCOME`; MUST be `2410` or `2420` |
| `TAWIDH_RECOVERY_INCOME` | `INCOME` | `CREDIT` | `USD` |
| `SALAM_ADVANCE` | `ASSET` | `DEBIT` | `USD` |
| `SALAM_SPEC_CONTROL` | `ASSET` | `DEBIT` | `SPEC_UNIT` |
| `SALAM_SPEC_MEMO` | `OFF_BALANCE_SHEET` | `CREDIT` | `SPEC_UNIT` (`9210`) |
| `SALAM_INVENTORY` | `ASSET` | `DEBIT` | `USD` |
| `SALAM_TRADING_GAIN` | `INCOME` | `CREDIT` | `USD` |
| `OPERATING_LOSS_EXPENSE` | `EXPENSE` | `DEBIT` | `USD` |
| `MULTI_ASSET_BRIDGE` | `ASSET` | `DEBIT` | Wildcard `"*"` allowed (`1910`) |
| `TEMP_SYIRKAH_POOL` | `EQUITY` | `CREDIT` | Temporary Syirkah Funds (`3110`) |
| `PROFIT_DIST_EXPENSE` | `EXPENSE` | `DEBIT` | `USD` |
| `DIST_CLEARING` | `LIABILITY` | `CREDIT` | `USD` |
| `EQUITY_PAID_IN` | `EQUITY` | `CREDIT` | `USD` |
| `EQUITY_DIVIDEND_DEBIT` | `EQUITY` | `CREDIT` | Retained Earnings (`3230`) |

### 1.5 Complete Canonical Seed Table (All 8 Products from `the locked V3 architecture baseline`)

| # | Product Code | Domain Type | Accounting Regime | Assets | Base Role Bindings (`role -> glCode`) | `paymentTypeOverrides` | `chargeOverrides` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `WAD-USD-01` | `DEPOSIT_WADIAH` | `CASH_BASED` | `["USD"]` | `FUND_SOURCE->1110`, `TELLER_CASH->1120`, `DEPOSIT_CONTROL->2110`, `HOLD_ESCROW->2130`, `FEE_INCOME->4210` | `{}` | `{}` |
| 2 | `GLD-CUST-01` | `CUSTODY_METAL` | `CASH_BASED` | `["GOLD_G"]` | `VAULT_BULLION->1110`, `CUSTODY_LIABILITY->2120`, `HOLD_ESCROW->2130`, `OPENING_CONTRA->1930` | `{}` | `{}` |
| 3 | `PROC-STD` | `PROCUREMENT` | `ACCRUAL_PERIODIC` | `["USD"]` | `FUND_SOURCE->1110`, `INVENTORY_ASSET->1410`, `GOODS_IN_TRANSIT->1430`, `SUPPLIER_PAYABLE->2210` | `{ "WIRE": "1140" }` | `{}` |
| 4 | `TELLER-OPS-01` | `TELLER_VAULT` | `CASH_BASED` | `["USD"]` | `VAULT_CASH->1110`, `TELLER_CASH->1120`, `CASH_VARIANCE->5210`, `CAPITAL_FUNDING_CONTRA->3220` | `{}` | `{}` |
| 5 | `MRB-RETAIL-01` | `MURABAHA` | `ACCRUAL_PERIODIC` | `["USD"]` | `FUND_SOURCE->1110`, `INVENTORY_ASSET->1410`, `RECEIVABLE_CONTROL->1210`, `DEFERRED_MARGIN_RECV->1215`, `OVERDUE_RECEIVABLE->1230`, `TAWIDH_RECEIVABLE->1240`, `UNEARNED_MARGIN->2310`, `OVERPAYMENT_SUSPENSE->2140`, `RECOGNIZED_MARGIN_INCOME->4110`, `LOSS_ALLOWANCE->1310`, `PROVISION_EXPENSE->5110`, `WRITE_OFF_EXPENSE->5120`, `BAD_DEBT_RECOVERY->4240`, `CHARITY_TAZIR_POOL->2410`, `TAWIDH_RECOVERY_INCOME->4230` | `{ "WIRE": "1140", "DEPOSIT_AUTO": "2110", "TELLER": "1120" }` | `{ "TAZIR": "2410", "TAWIDH": "4230" }` |
| 6 | `SLM-AGRI-01` | `SALAM` | `ACCRUAL_PERIODIC` | `["USD", "SPEC_UNIT"]` | `FUND_SOURCE->1110`, `SALAM_ADVANCE->1220`, `SALAM_SPEC_CONTROL->1225`, `SALAM_SPEC_MEMO->9210`, `SALAM_INVENTORY->1420`, `SALAM_TRADING_GAIN->4120`, `OPERATING_LOSS_EXPENSE->5230`, `MULTI_ASSET_BRIDGE->1910` | `{ "WIRE": "1140", "DEPOSIT_AUTO": "2110" }` | `{}` |
| 7 | `DST-POOL-A` | `INVESTMENT_POOL_SYIRKAH` | `CASH_BASED` | `["USD"]` | `FUND_SOURCE->1110`, `TEMP_SYIRKAH_POOL->3110`, `PROFIT_DIST_EXPENSE->5220`, `DIST_CLEARING->2230` | `{ "DEPOSIT_AUTO": "2110" }` | `{}` |
| 8 | `EQ-SHARES-01` | `MEMBER_SHARES` | `CASH_BASED` | `["USD"]` | `FUND_SOURCE->1110`, `EQUITY_PAID_IN->3210`, `EQUITY_DIVIDEND_DEBIT->3230`, `DIST_CLEARING->2230` | `{ "DEPOSIT_AUTO": "2110" }` | `{}` |

---

## 2. Complete State Transition Matrix & Mapping Edit Guards

### 2.1 Product Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> DRAFT : PRODUCT_MAPPING_UPSERT (new)
    DRAFT --> ACTIVE : PRODUCT_MAPPING_UPSERT (all required roles valid)
    ACTIVE --> DEPRECATED : PRODUCT_MAPPING_UPSERT (retire from new origination)
    DEPRECATED --> ACTIVE : PRODUCT_MAPPING_UPSERT (reactivate)
    DEPRECATED --> ARCHIVED : PRODUCT_MAPPING_UPSERT (zero active contracts)
    DRAFT --> ARCHIVED : PRODUCT_MAPPING_UPSERT (discard draft)
```

### 2.2 Product Lifecycle Transition Matrix

| From State | To State | Command Key | Guard Conditions | Forbidden / Failure Error Code | Idempotency Rule |
| --- | --- | --- | --- | --- | --- |
| `(none)` | `DRAFT` | `PRODUCT_MAPPING:UPSERT` | Valid `productCode` regex `^[A-Z0-9-]{3,24}$`; all supplied GL codes pass eligibility & Shariah checks | `PRODUCT_CODE_INVALID`, `GL_ACCOUNT_NOT_FOUND`, `MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN` | Duplicate `idempotencyKey` returns cached command result |
| `DRAFT` | `ACTIVE` | `PRODUCT_MAPPING:UPSERT` | Every mandatory role for `domainType` is bound; all GL codes active `DETAIL` with matching classification & assets | `PRODUCT_REQUIRED_ROLES_MISSING`, `GL_CLASSIFICATION_MISMATCH`, `GL_ASSET_INCOMPATIBLE` | Same payload with matching `expectedVersion` is rejected on stale version (`CONCURRENCY_CONFLICT`) |
| `ACTIVE` | `ACTIVE` | `PRODUCT_MAPPING:UPSERT` | Cannot change `domainType` or `primaryAsset`; cannot change `accountingRegime` if active contracts exist; cannot remove a mandatory role | `PRODUCT_DOMAIN_IMMUTABLE`, `PRODUCT_REGIME_LOCKED_BY_ACTIVE_CONTRACTS`, `PRODUCT_REQUIRED_ROLES_MISSING` | Increments `version` and appends `product_gl_mapping_revisions` |
| `ACTIVE` | `DEPRECATED` | `PRODUCT_MAPPING:UPSERT` | Allowed at any time; blocks new contract origination while allowing servicing/repayments on existing contracts | `INVALID_PRODUCT_STATE_TRANSITION` | Re-setting `DEPRECATED` with new `version` updates metadata only |
| `DEPRECATED` | `ACTIVE` | `PRODUCT_MAPPING:UPSERT` | Re-validates all required roles against current `gl_accounts` state (no GL account disabled since deprecation) | `GL_ACCOUNT_DISABLED`, `PRODUCT_REQUIRED_ROLES_MISSING` | Increments `version` |
| `DEPRECATED` | `ARCHIVED` | `PRODUCT_MAPPING:UPSERT` | Zero open/active/overdue contracts, deposits, POs, or pools referencing `productCode` | `PRODUCT_HAS_ACTIVE_RECORDS` | Terminal state |
| `ARCHIVED` | `ANY` | `PRODUCT_MAPPING:UPSERT` | Forbidden — `ARCHIVED` products are permanently immutable | `PRODUCT_ARCHIVED_IMMUTABLE` | N/A |

### 2.3 Hard Mapping & Accounting Regime Guards

| Guard Name | Trigger Condition | Error Code | HTTP | Override Condition |
| --- | --- | --- | --- | --- |
| Murabaha Upfront Accrual Block | `domainType === "MURABAHA"` and `accountingRegime === "ACCRUAL_UPFRONT"` | `MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN` | `422` | Permitted ONLY when `ctx.allowNeutralComparisonMode === true` |
| Shariah Charity Income Segregation | Role `CHARITY_TAZIR_POOL` or `chargeOverrides.TAZIR` targets a GL account where `classification === "INCOME"` or `glCode` not in `{"2410", "2420"}` | `CHARITY_INCOME_CLASSIFICATION_FORBIDDEN` | `422` | None (absolute Shariah lock) |
| Header Account Mapping Block | Target `gl_accounts/{glCode}.usage !== "DETAIL"` | `GL_ACCOUNT_NOT_DETAIL` | `422` | None |
| Disabled GL Account Block | Target `gl_accounts/{glCode}.disabled === true` | `GL_ACCOUNT_DISABLED` | `422` | None |
| Classification Mismatch Block | Target `glAccount.classification !== expectedClassification` (except `paymentTypeOverrides.DEPOSIT_AUTO` mapping to `LIABILITY` `2110`) | `GL_CLASSIFICATION_MISMATCH` | `422` | `DEPOSIT_AUTO` channel exception |
| Asset Compatibility Block | Target `glAccount.allowedAssets` does not include `"*"` and does not cover required `assetCode` | `GL_ASSET_INCOMPATIBLE` | `422` | None |
| Active Regime Lock | Changing `accountingRegime` on an `ACTIVE` or `DEPRECATED` product while live contracts exist | `PRODUCT_REGIME_LOCKED_BY_ACTIVE_CONTRACTS` | `422` | Close or settle all active contracts first |
| Missing Role Binding | Runtime resolution finds no matching `chargeOverride`, `paymentTypeOverride`, or `roleBindings[role]` | `PRODUCT_GL_MAPPING_NOT_FOUND` | `422` | Bind role via `PRODUCT_MAPPING:UPSERT` |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.0 `loadProductGlMappingTx` (Canonical Transactional Mapping Loader)

```ts
import "server-only";
import { getFirebaseAdmin, epochDocFromCtx } from "@/lib/firebase-admin";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";

/**
 * Canonical Phase-1 read-only loader for a product's GL mapping document inside a Firestore transaction.
 * Throws 404 PRODUCT_MAPPING_NOT_FOUND if the productCode does not exist in the active epoch.
 */
export async function loadProductGlMappingTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  productCode: string
): Promise<ProductGlMappingDoc> {
  const { db } = getFirebaseAdmin();
  const mappingRef = epochDocFromCtx(db, ctx, "product_gl_mappings", productCode);
  const mappingSnap = await tx.get(mappingRef);
  if (!mappingSnap.exists) {
    throw new BankingError(
      "PRODUCT_MAPPING_NOT_FOUND",
      404,
      `Product ${productCode} is not configured.`
    );
  }
  return mappingSnap.data() as ProductGlMappingDoc;
}
```

### 3.1 `resolveProductGl` (Precedence Hierarchy & Live GL Verification)

```ts
// Phase 1 read-only helper: executes inside caller's Firestore transaction (ZERO writes).
export async function resolveProductGl(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  productCode: string,
  role: ProductGlRole,
  options: ResolveProductGlOptions = {}
): Promise<ResolvedGlAccount> {
  const { db } = getFirebaseAdmin();

  // 1. Load product mapping document via canonical transactional loader
  const mapping = await loadProductGlMappingTx(tx, ctx, productCode);

  // 2. Lifecycle eligibility check
  const allowDeprecated = options.allowDeprecatedProduct ?? true;
  if (mapping.status === "DRAFT" || mapping.status === "ARCHIVED") {
    throw new BankingError("PRODUCT_NOT_POSTABLE", 422, `Product ${productCode} is in status ${mapping.status} and cannot post journal entries.`
    );
  }
  if (mapping.status === "DEPRECATED" && !allowDeprecated) {
    throw new BankingError("PRODUCT_DEPRECATED_FOR_ORIGINATION", 422, `Product ${productCode} is DEPRECATED and closed to new originations.`
    );
  }

  // 3. Evaluate strict 3-tier precedence hierarchy:
  //    Tier 1: chargeOverride -> Tier 2: paymentTypeOverride -> Tier 3: baseRole
  let resolvedGlCode: string | undefined;
  let resolutionSource: ResolvedGlAccount["resolutionSource"];
  let resolvedFromKey: string;

  if (options.chargeCode && mapping.chargeOverrides[options.chargeCode]) {
    resolvedGlCode = mapping.chargeOverrides[options.chargeCode];
    resolutionSource = "CHARGE_OVERRIDE";
    resolvedFromKey = `chargeOverrides.${options.chargeCode}`;
  } else if (
    options.paymentType &&
    isPaymentChannelRole(role) &&
    mapping.paymentTypeOverrides[options.paymentType]
  ) {
    resolvedGlCode = mapping.paymentTypeOverrides[options.paymentType];
    resolutionSource = "PAYMENT_TYPE_OVERRIDE";
    resolvedFromKey = `paymentTypeOverrides.${options.paymentType}`;
  } else if (mapping.roleBindings[role]) {
    resolvedGlCode = mapping.roleBindings[role];
    resolutionSource = "BASE_ROLE";
    resolvedFromKey = `roleBindings.${role}`;
  } else {
    throw new BankingError("PRODUCT_GL_MAPPING_NOT_FOUND", 422, `No GL mapping found for product=${productCode}, role=${role}, paymentType=${options.paymentType ?? "NONE"}, chargeCode=${options.chargeCode ?? "NONE"}.`
    );
  }

  // 4. Load target GL account and verify live integrity
  const glRef = epochDocFromCtx(db, ctx, "gl_accounts", resolvedGlCode!);
  const glSnap = await tx.get(glRef);
  if (!glSnap.exists) {
    throw new BankingError("GL_ACCOUNT_NOT_FOUND", 422, `Mapped GL code ${resolvedGlCode} does not exist.`);
  }
  const gl = glSnap.data() as GlAccountDoc;

  if (gl.usage !== "DETAIL") {
    throw new BankingError("GL_ACCOUNT_NOT_DETAIL", 422, `GL ${gl.glCode} is a ${gl.usage} account; only DETAIL accounts may be posted.`);
  }
  if (gl.disabled === true) {
    throw new BankingError("GL_ACCOUNT_DISABLED", 422, `GL ${gl.glCode} is disabled.`);
  }

  // 5. Shariah Charity Segregation runtime re-verification
  if (role === "CHARITY_TAZIR_POOL" || options.chargeCode === "TAZIR") {
    if (gl.classification === "INCOME" || (gl.glCode !== "2410" && gl.glCode !== "2420")) {
      throw new BankingError("CHARITY_INCOME_CLASSIFICATION_FORBIDDEN", 422, `Ta'zir charity mapping MUST target Liability charity pool (2410/2420); got ${gl.glCode} (${gl.classification}).`
      );
    }
  }

  // 6. Classification & Asset compatibility verification
  const expectedClass = getExpectedClassificationForResolution(role, resolutionSource, options);
  if (gl.classification !== expectedClass) {
    throw new BankingError("GL_CLASSIFICATION_MISMATCH", 422, `Role ${role} (${resolutionSource}) expects ${expectedClass}, but GL ${gl.glCode} is ${gl.classification}.`
    );
  }

  const targetAsset: AssetCode = options.assetCode ?? getDefaultAssetForRole(role, mapping.primaryAsset);
  const assetAllowed =
    gl.allowedAssets.includes("*") || gl.allowedAssets.includes(targetAsset);
  if (!assetAllowed) {
    throw new BankingError("GL_ASSET_INCOMPATIBLE", 422, `GL ${gl.glCode} allows [${gl.allowedAssets.join(",")}] and cannot accept asset ${targetAsset}.`
    );
  }

  return {
    glCode: gl.glCode,
    glName: gl.name,
    classification: gl.classification,
    normalBalance: gl.normalSide,
    resolutionSource,
    resolvedFromKey,
    productCode: mapping.productCode,
    productVersion: mapping.version,
  };
}

function isPaymentChannelRole(role: ProductGlRole): boolean {
  return role === "FUND_SOURCE" || role === "TELLER_CASH" || role === "VAULT_CASH";
}

function getExpectedClassificationForResolution(
  role: ProductGlRole,
  source: ResolvedGlAccount["resolutionSource"],
  options: ResolveProductGlOptions
): GlClassification {
  if (source === "CHARGE_OVERRIDE") {
    if (options.chargeCode === "TAZIR") return "LIABILITY";
    return "INCOME"; // TAWIDH, SERVICE_FEE, CUSTODY_FEE
  }
  if (source === "PAYMENT_TYPE_OVERRIDE" && options.paymentType === "DEPOSIT_AUTO") {
    return "LIABILITY"; // Customer demand deposit control 2110
  }
  return ROLE_SPEC_REGISTRY[role].expectedClassification;
}
```

### 3.2 `resolveProductRule` (Accounting Regime Lookup & Shariah Lock)

```ts
export async function resolveProductRule(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  productCode: string
): Promise<AccountingRegime> {
  const mapping = await loadProductGlMappingTx(tx, ctx, productCode);

  if (
    mapping.domainType === "MURABAHA" &&
    mapping.accountingRegime === "ACCRUAL_UPFRONT" &&
    ctx.allowNeutralComparisonMode !== true
  ) {
    throw new BankingError("MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN", 422, `Murabaha product ${productCode} cannot execute ACCRUAL_UPFRONT outside neutral comparison mode.`
    );
  }

  return mapping.accountingRegime;
}
```

### 3.3 `upsertProductGlMappingTx` (`PRODUCT_MAPPING:UPSERT` — Composable 2-Phase)

```ts
export async function upsertProductGlMappingTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: UpsertProductMappingInput
): Promise<{ mapping: ProductGlMappingDoc; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  const { db } = getFirebaseAdmin();

  // === PHASE 1: ALL READS FIRST ===
  if (!/^[A-Z0-9-]{3,24}$/.test(input.productCode)) {
    throw new BankingError("PRODUCT_CODE_INVALID", 400, `Invalid productCode format: ${input.productCode}`);
  }

  const mappingRef = epochDocFromCtx(db, ctx, "product_gl_mappings", input.productCode);
  const existingSnap = await tx.get(mappingRef);
  const existing = existingSnap.exists ? (existingSnap.data() as ProductGlMappingDoc) : null;

  // Deduplicate all GL codes referenced across base roles, paymentTypeOverrides, and chargeOverrides
  const referencedGlCodes = new Set<string>();
  for (const glCode of Object.values(input.roleBindings)) {
    if (glCode) referencedGlCodes.add(glCode);
  }
  for (const glCode of Object.values(input.paymentTypeOverrides ?? {})) {
    if (glCode) referencedGlCodes.add(glCode);
  }
  for (const glCode of Object.values(input.chargeOverrides ?? {})) {
    if (glCode) referencedGlCodes.add(glCode);
  }

  const glRefs = Array.from(referencedGlCodes).map((code) => epochDocFromCtx(db, ctx, "gl_accounts", code));
  const glSnaps = glRefs.length > 0 ? await tx.getAll(...glRefs) : [];
  const glMap = new Map<string, GlAccountDoc>();
  for (const snap of glSnaps) {
    if (snap.exists) {
      const data = snap.data() as GlAccountDoc;
      glMap.set(data.glCode, data);
    }
  }

  // Check active records only if archiving or changing accountingRegime on an existing product
  const needsActiveRecordCheck =
    existing !== null &&
    (input.status === "ARCHIVED" || existing.accountingRegime !== input.accountingRegime);

  let activeRecordCount = 0;
  if (needsActiveRecordCheck) {
    activeRecordCount = await countActiveRecordsForProductTx(tx, ctx, input.productCode, existing!.domainType);
  }

  // === PHASE 2: PURE VALIDATION (ZERO WRITES) ===
  // 2a. Concurrency & lifecycle transition validation
  if (existing) {
    if (existing.status === "ARCHIVED") {
      throw new BankingError("PRODUCT_ARCHIVED_IMMUTABLE", 422, `Archived product ${input.productCode} cannot be modified.`);
    }
    if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new BankingError("CONCURRENCY_CONFLICT", 409, `Expected version ${input.expectedVersion}, found ${existing.version}.`);
    }
    if (existing.domainType !== input.domainType) {
      throw new BankingError("PRODUCT_DOMAIN_IMMUTABLE", 422, `Cannot change domainType from ${existing.domainType} to ${input.domainType}.`);
    }
    if (!isAllowedProductTransition(existing.status, input.status)) {
      throw new BankingError("INVALID_PRODUCT_STATE_TRANSITION", 422, `Transition ${existing.status} -> ${input.status} is forbidden.`);
    }
    if (existing.accountingRegime !== input.accountingRegime && activeRecordCount > 0) {
      throw new BankingError("PRODUCT_REGIME_LOCKED_BY_ACTIVE_CONTRACTS", 422, `Cannot switch accountingRegime while ${activeRecordCount} active records exist.`
      );
    }
    if (input.status === "ARCHIVED" && activeRecordCount > 0) {
      throw new BankingError("PRODUCT_HAS_ACTIVE_RECORDS", 422, `Cannot archive product ${input.productCode} while ${activeRecordCount} active records exist.`
      );
    }
  } else if (input.status !== "DRAFT" && input.status !== "ACTIVE") {
    throw new BankingError("INVALID_PRODUCT_STATE_TRANSITION", 422, `New product must start in DRAFT or ACTIVE.`);
  }

  // 2b. Shariah Murabaha Upfront Accrual Hard Block
  if (
    input.domainType === "MURABAHA" &&
    input.accountingRegime === "ACCRUAL_UPFRONT" &&
    ctx.allowNeutralComparisonMode !== true
  ) {
    throw new BankingError("MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN", 422, `ACCRUAL_UPFRONT is forbidden on MURABAHA products unless allowNeutralComparisonMode is explicitly enabled.`
    );
  }

  // 2c. Mandatory role completeness when ACTIVE
  if (input.status === "ACTIVE") {
    const requiredRoles = REQUIRED_ROLES_BY_DOMAIN[input.domainType];
    const missingRoles = requiredRoles.filter((r) => !input.roleBindings[r]);
    if (missingRoles.length > 0) {
      throw new BankingError("PRODUCT_REQUIRED_ROLES_MISSING", 422, `Cannot activate ${input.productCode}; missing roles: ${missingRoles.join(", ")}.`
      );
    }
  }

  // 2d. Validate every base role binding
  for (const [roleKey, glCode] of Object.entries(input.roleBindings)) {
    if (!glCode) continue;
    const role = roleKey as ProductGlRole;
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);

    const spec = ROLE_SPEC_REGISTRY[role];
    if (role === "CHARITY_TAZIR_POOL") {
      if (gl!.classification === "INCOME" || (gl!.glCode !== "2410" && gl!.glCode !== "2420")) {
        throw new BankingError("CHARITY_INCOME_CLASSIFICATION_FORBIDDEN", 422, `CHARITY_TAZIR_POOL must map to Liability charity pool 2410 or 2420; got ${glCode} (${gl!.classification}).`
        );
      }
    }
    if (gl!.classification !== spec.expectedClassification) {
      throw new BankingError("GL_CLASSIFICATION_MISMATCH", 422, `Role ${role} requires ${spec.expectedClassification}, got ${gl!.classification} (${glCode}).`
      );
    }
    const requiredAssets = spec.requiredAssets.length > 0 ? spec.requiredAssets : [input.primaryAsset];
    for (const asset of requiredAssets) {
      if (!gl!.allowedAssets.includes("*") && !gl!.allowedAssets.includes(asset)) {
        throw new BankingError("GL_ASSET_INCOMPATIBLE", 422, `GL ${glCode} does not support asset ${asset} required by role ${role}.`
        );
      }
    }
  }

  // 2e. Validate paymentTypeOverrides
  for (const [channel, glCode] of Object.entries(input.paymentTypeOverrides ?? {})) {
    if (!glCode) continue;
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);
    const expectedClass: GlClassification = channel === "DEPOSIT_AUTO" ? "LIABILITY" : "ASSET";
    if (gl!.classification !== expectedClass) {
      throw new BankingError("GL_CLASSIFICATION_MISMATCH", 422, `paymentTypeOverrides.${channel} requires ${expectedClass}, got ${gl!.classification} (${glCode}).`
      );
    }
    if (!gl!.allowedAssets.includes("*") && !gl!.allowedAssets.includes(input.primaryAsset)) {
      throw new BankingError("GL_ASSET_INCOMPATIBLE", 422, `paymentTypeOverrides.${channel} GL ${glCode} does not support ${input.primaryAsset}.`
      );
    }
  }

  // 2f. Validate chargeOverrides
  for (const [chargeCode, glCode] of Object.entries(input.chargeOverrides ?? {})) {
    if (!glCode) continue;
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);
    if (chargeCode === "TAZIR") {
      if (gl!.classification === "INCOME" || (gl!.glCode !== "2410" && gl!.glCode !== "2420")) {
        throw new BankingError("CHARITY_INCOME_CLASSIFICATION_FORBIDDEN", 422, `chargeOverrides.TAZIR must map to Liability charity pool 2410 or 2420; got ${glCode}.`
        );
      }
    } else if (gl!.classification !== "INCOME") {
      throw new BankingError("GL_CLASSIFICATION_MISMATCH", 422, `chargeOverrides.${chargeCode} requires INCOME, got ${gl!.classification} (${glCode}).`
      );
    }
  }

  // Build next document state
  const nextVersion = existing ? existing.version + 1 : 1;
  const nextDoc: ProductGlMappingDoc = {
    productCode: input.productCode,
    displayName: input.displayName,
    domainType: input.domainType,
    primaryAsset: input.primaryAsset,
    supportedAssets: Array.from(new Set([input.primaryAsset, ...input.supportedAssets])),
    accountingRegime: input.accountingRegime,
    status: input.status,
    roleBindings: { ...input.roleBindings },
    paymentTypeOverrides: { ...(input.paymentTypeOverrides ?? {}) },
    chargeOverrides: { ...(input.chargeOverrides ?? {}) },
    updatedByUserId: ctx.actorId,
    updatedAtUtc: ctx.nowIso,
    createdAtUtc: existing ? existing.createdAtUtc : ctx.nowIso,
    version: nextVersion,
  };

  const revisionRef = epochDocFromCtx(
    db,
    ctx,
    "product_gl_mapping_revisions",
    `${input.productCode}__v${nextVersion}`
  );

  const revisionDoc: ProductGlMappingRevisionDoc = {
    revisionId: `${input.productCode}__v${nextVersion}`,
    productCode: input.productCode,
    version: nextVersion,
    snapshot: nextDoc,
    changedByUserId: ctx.actorId,
    changeReason: input.changeReason,
    recordedAtUtc: ctx.nowIso,
  };

  // === PHASE 3: RETURN COMMIT CLOSURE (WRITES ONLY) ===
  return {
    mapping: nextDoc,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(mappingRef, nextDoc);
      writeTx.set(revisionRef, revisionDoc);
    },
  };
}

function assertValidDetailGl(gl: GlAccountDoc | undefined, glCode: string): void {
  if (!gl) {
    throw new BankingError("GL_ACCOUNT_NOT_FOUND", 422, `GL account ${glCode} does not exist.`);
  }
  if (gl.usage !== "DETAIL") {
    throw new BankingError("GL_ACCOUNT_NOT_DETAIL", 422, `GL account ${glCode} is ${gl.usage}; must be DETAIL.`);
  }
  if (gl.disabled) {
    throw new BankingError("GL_ACCOUNT_DISABLED", 422, `GL account ${glCode} is disabled.`);
  }
}
```

### 3.4 `batchResolveProductGlsTx` (Deduplicated Multi-Leg Helper)

```ts
export async function batchResolveProductGlsTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  productCode: string,
  requests: Array<{ key: string; role: ProductGlRole; options?: ResolveProductGlOptions }>
): Promise<Record<string, ResolvedGlAccount>> {
  const { db } = getFirebaseAdmin();
  const mapping = await loadProductGlMappingTx(tx, ctx, productCode);

  // Step 1: Compute target glCode per request and deduplicate
  const prelim = requests.map((req) => {
    const { glCode, resolutionSource, resolvedFromKey } = pickGlCodeFromMapping(mapping, req.role, req.options ?? {});
    return { ...req, glCode, resolutionSource, resolvedFromKey };
  });

  const uniqueGlCodes = Array.from(new Set(prelim.map((p) => p.glCode)));
  const glSnaps = await tx.getAll(...uniqueGlCodes.map((c) => epochDocFromCtx(db, ctx, "gl_accounts", c)));
  const glByCode = new Map<string, GlAccountDoc>();
  for (const snap of glSnaps) {
    if (snap.exists) {
      const doc = snap.data() as GlAccountDoc;
      glByCode.set(doc.glCode, doc);
    }
  }

  // Step 2: Validate every resolved GL and return keyed map
  const result: Record<string, ResolvedGlAccount> = {};
  for (const item of prelim) {
    const gl = glByCode.get(item.glCode);
    assertValidDetailGl(gl, item.glCode);
    validateResolvedGlSemantics(gl!, item.role, item.resolutionSource, item.options ?? {}, mapping.primaryAsset);
    result[item.key] = {
      glCode: gl!.glCode,
      glName: gl!.name,
      classification: gl!.classification,
      normalBalance: gl!.normalSide,
      resolutionSource: item.resolutionSource,
      resolvedFromKey: item.resolvedFromKey,
      productCode: mapping.productCode,
      productVersion: mapping.version,
    };
  }
  return result;
}
```

---

## 4. Debit/Credit Resolution Verification Table & Mirror Reversal Impact

`PRODUCT_MAPPING:UPSERT` is a configuration command and posts **zero** direct journal entries. Its accounting impact is exercised on every downstream module posting through dynamic resolution:

### 4.1 Resolution Verification Matrix

| Scenario | Product Code | Logical Role | Options (`paymentType`, `chargeCode`, `assetCode`) | Winning Tier | Resolved GL Code | Normal Posting Side |
| --- | --- | --- | --- | --- | --- | --- |
| Murabaha Repayment (Vault Cash) | `MRB-RETAIL-01` | `FUND_SOURCE` | `{}` | `BASE_ROLE` | `1110` | `DEBIT` |
| Murabaha Repayment (Teller Drawer) | `MRB-RETAIL-01` | `FUND_SOURCE` | `{ paymentType: "TELLER" }` | `PAYMENT_TYPE_OVERRIDE` | `1120` | `DEBIT` |
| Murabaha Auto-Debit from Wadiah | `MRB-RETAIL-01` | `FUND_SOURCE` | `{ paymentType: "DEPOSIT_AUTO" }` | `PAYMENT_TYPE_OVERRIDE` | `2110` | `DEBIT` |
| Murabaha Ta'zir Charity Penalty | `MRB-RETAIL-01` | `CHARITY_TAZIR_POOL` | `{ chargeCode: "TAZIR" }` | `CHARGE_OVERRIDE` | `2410` | `CREDIT` |
| Murabaha Ta'widh Actual Recovery | `MRB-RETAIL-01` | `TAWIDH_RECOVERY_INCOME` | `{ chargeCode: "TAWIDH" }` | `CHARGE_OVERRIDE` | `4230` | `CREDIT` |
| Procurement Wire Settlement | `PROC-STD` | `FUND_SOURCE` | `{ paymentType: "WIRE" }` | `PAYMENT_TYPE_OVERRIDE` | `1140` | `CREDIT` |
| Gold Bullion Custody Deposit | `GLD-CUST-01` | `VAULT_BULLION` | `{ assetCode: "GOLD_G" }` | `BASE_ROLE` | `1110` | `DEBIT` |
| Salam Spec Obligation Memo | `SLM-AGRI-01` | `SALAM_SPEC_MEMO` | `{ assetCode: "SPEC_UNIT" }` | `BASE_ROLE` | `9210` | `CREDIT` |
| Mudharabah Pool Auto-Credit Dist | `DST-POOL-A` | `FUND_SOURCE` | `{ paymentType: "DEPOSIT_AUTO" }` | `PAYMENT_TYPE_OVERRIDE` | `2110` | `CREDIT` |

### 4.2 Mirror Reversal Impact & Historical Immutability Rule

When `JOURNAL:REVERSE` (or a contract-level reversal such as `MURABAHA_CONTRACT:REVERSE_TX`) reverses a previously posted journal entry after a `PRODUCT_MAPPING:UPSERT` has changed a product's GL bindings:

1. **NEVER Re-Resolve Historical Legs:** Reversal engines MUST read the persisted `glCode` and `assetCode` directly from `journal_entries/{originalJournalId}.legs[]` and emit exact opposite sides (`DEBIT -> CREDIT`, `CREDIT -> DEBIT`).
2. **Zero Orphaned Balances:** If `PROC-STD` originally settled via `1110` (`version: 1`) and an administrator later remapped `PROC-STD.FUND_SOURCE` to `1130` (`version: 2`), reversing the `version: 1` settlement MUST debit `1110` and credit `2210` — returning `1110` to its exact pre-settlement balance rather than creating a ghost debit on `1130`.
3. **Audit Linkage:** Every journal entry stores `productCode` and `productMappingVersion` in its metadata so auditors can trace any historical leg back to `product_gl_mapping_revisions/{productCode}__v{version}`.

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-04-01`: 3-Tier Precedence Resolution on `MRB-RETAIL-01` Repayment with Ta'zir Penalty

- **Pre-State:** Seeded `MRB-RETAIL-01` (`version: 1`, `status: "ACTIVE"`, `accountingRegime: "ACCRUAL_PERIODIC"`).
- **Inputs:**
  - Repayment amount: `105000n` (`$1,050.00 USD`, scale 2) composed of principal `80000n`, deferred margin receivable `20000n`, and Ta'zir charity penalty `5000n`.
  - Channel: `paymentType = "DEPOSIT_AUTO"`, penalty charge: `chargeCode = "TAZIR"`.
- **Resolution Trace:**
  1. `resolveProductGl(tx, ctx, "MRB-RETAIL-01", "FUND_SOURCE", { paymentType: "DEPOSIT_AUTO" })` -> Tier 2 (`PAYMENT_TYPE_OVERRIDE`) -> `glCode = "2110"` (`LIABILITY`).
  2. `resolveProductGl(tx, ctx, "MRB-RETAIL-01", "RECEIVABLE_CONTROL", {})` -> Tier 3 (`BASE_ROLE`) -> `glCode = "1210"` (`ASSET`).
  3. `resolveProductGl(tx, ctx, "MRB-RETAIL-01", "DEFERRED_MARGIN_RECV", {})` -> Tier 3 (`BASE_ROLE`) -> `glCode = "1215"` (`ASSET`).
  4. `resolveProductGl(tx, ctx, "MRB-RETAIL-01", "CHARITY_TAZIR_POOL", { paymentType: "DEPOSIT_AUTO", chargeCode: "TAZIR" })` -> Tier 1 (`CHARGE_OVERRIDE`, beats `paymentType`) -> `glCode = "2410"` (`LIABILITY`).
- **Expected Balanced Journal Legs (`USD`):**
  - `DR 2110` (`Wadiah Demand Deposits`): `105000n`
  - `CR 1210` (`Murabaha Principal`): `80000n`
  - `CR 1215` (`Murabaha Deferred Margin Recv`): `20000n`
  - `CR 2410` (`Ta'zir Charity Pool`): `5000n`
  - **Balance Assertion:** `sum(DR) = 105000n === sum(CR) = 80000n + 20000n + 5000n = 105000n`.

### `GV-04-02`: Hard Shariah Guard Rejections (`ACCRUAL_UPFRONT` & Charity-as-Income)

- **Case A (Murabaha Upfront Accrual Blocked):**
  - Input: `PRODUCT_MAPPING:UPSERT` on `MRB-RETAIL-01` setting `accountingRegime: "ACCRUAL_UPFRONT"`, `ctx.allowNeutralComparisonMode = false`.
  - Expected Result: Throws HTTP `422` `MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN`. Document `version` remains `1`.
- **Case B (Neutral Comparison Mode Escape Hatch):**
  - Input: Same payload with `ctx.allowNeutralComparisonMode = true` and `activeRecordCount === 0`.
  - Expected Result: Succeeds; `accountingRegime` updates to `"ACCRUAL_UPFRONT"`, `version` increments to `2`, revision `MRB-RETAIL-01__v2` recorded.
- **Case C (Charity Mapped to Income Blocked):**
  - Input: `PRODUCT_MAPPING:UPSERT` on `MRB-RETAIL-01` setting `roleBindings.CHARITY_TAZIR_POOL = "4210"` (`INCOME`) or `chargeOverrides.TAZIR = "4210"`.
  - Expected Result: Throws HTTP `422` `CHARITY_INCOME_CLASSIFICATION_FORBIDDEN` regardless of `allowNeutralComparisonMode`.

### `GV-04-03`: GL Eligibility (`HEADER` / `DISABLED`) & Multi-Asset Compatibility Guards

- **Case A (Header Account Rejected):**
  - Input: `PRODUCT_MAPPING:UPSERT` on `PROC-STD` with `roleBindings.FUND_SOURCE = "1100"` (`usage: "HEADER"`).
  - Expected Result: Throws HTTP `422` `GL_ACCOUNT_NOT_DETAIL`.
- **Case B (Disabled Account Rejected):**
  - Pre-State: `gl_accounts/1140.disabled = true`.
  - Input: `resolveProductGl(tx, ctx, "PROC-STD", "FUND_SOURCE", { paymentType: "WIRE" })`.
  - Expected Result: Throws HTTP `422` `GL_ACCOUNT_DISABLED`.
- **Case C (Asset Mismatch on Gold Custody Product):**
  - Input: `PRODUCT_MAPPING:UPSERT` on `GLD-CUST-01` (`primaryAsset: "GOLD_G"`) setting `roleBindings.VAULT_BULLION = "1120"` (`allowedAssets: ["USD"]`).
  - Expected Result: Throws HTTP `422` `GL_ASSET_INCOMPATIBLE`.
- **Case D (Wildcard Asset GL Accepted):**
  - Input: `resolveProductGl(tx, ctx, "GLD-CUST-01", "OPENING_CONTRA", { assetCode: "GOLD_G" })` targeting `1930` (`allowedAssets: ["*"]`).
  - Expected Result: Resolves `glCode = "1930"`, `resolutionSource = "BASE_ROLE"`.

### `GV-04-04`: Mapping Studio Re-Binding & Historical Mirror Reversal Isolation

- **Step 1 (Initial Posting under `PROC-STD` `v1`):**
  - `PROC-STD.roleBindings.FUND_SOURCE = "1110"`.
  - Supplier settlement of `500000n` (`$5,000.00 USD`) posts `JRN-1001`: `DR 2210 500000n` / `CR 1110 500000n` (`productMappingVersion: 1`).
  - Balances after Step 1: `1110` delta `-500000n`, `1130` delta `0n`, `2210` delta `-500000n`.
- **Step 2 (Studio Re-Binding to `v2`):**
  - `PRODUCT_MAPPING:UPSERT` updates `PROC-STD.roleBindings.FUND_SOURCE = "1130"` (`Central Bank USD`). `version` becomes `2`.
- **Step 3 (Reverse `JRN-1001` via `JOURNAL:REVERSE`):**
  - Reversal reads persisted legs from `JRN-1001` (does NOT call `resolveProductGl`).
  - Posts `JRN-1002`: `DR 1110 500000n` / `CR 2210 500000n`.
  - **Assertions:** `1110` net delta `=== 0n`, `1130` net delta `=== 0n`, `2210` net delta `=== 0n`.
- **Step 4 (New Settlement under `PROC-STD` `v2`):**
  - New settlement of `500000n` calls `resolveProductGl` -> returns `1130` (`productMappingVersion: 2`).
  - Posts `JRN-1003`: `DR 2210 500000n` / `CR 1130 500000n`.
  - **Assertions:** `1110` net delta `=== 0n`, `1130` net delta `=== -500000n`, `2210` net delta `=== -500000n`.

## Canonical Helper & Cross-Spec Contract Addendum (V3 Rev 2 Harmonized)
- **Single Canonical Error Class:** `BankingError(code, httpStatus, message, details?)` imported from `@/lib/errors`.
- **Epoch Scoping:** Every Firestore read/write uses `epochColFromCtx(db, ctx, collectionName)` / `epochDocFromCtx(db, ctx, collectionName, docId)` under `tenants/{tenantId}/epochs/{epochId}/...`.
- **Canonical Batch Loader Exported:** Alongside `resolveProductGl(tx, ctx, productCode, role, options)` and `resolveProductRule(tx, ctx, productCode)`, this module exports `loadProductGlMappingTx(tx, ctx, productCode): Promise<ProductGlMappingDoc>` so consumer modules (`06`–`10`) never invent ad-hoc resolver names or reference non-existent properties (`accountingRule`, `roles`). Always read `mapping.accountingRegime` and `mapping.roleBindings`.
- **Murabaha Neutral Comparison Fee Role:** `MRB-RETAIL-01` binds optional role `FEE_INCOME -> "4210"` exclusively for `NEUTRAL_COMPARISON` simulation mode so product logic contains ZERO hardcoded GL code literals.
