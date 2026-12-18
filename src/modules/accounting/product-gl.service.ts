import "server-only";
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Transaction,
} from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { GlAccountDoc } from "@/modules/ledger/types";
import { PRODUCT_GL_SEED } from "@/modules/products/product-seed";
import {
  isAllowedProductTransition,
  normalizeGlClassification,
  REQUIRED_ROLES_BY_DOMAIN,
  ROLE_SPEC_REGISTRY,
  type AccountingRegime,
  type AssetCode,
  type ChargeOverrideCode,
  type GlClassification,
  type PaymentChannelCode,
  type ProductDomainType,
  type ProductGlMappingDoc,
  type ProductGlMappingRevisionDoc,
  type ProductGlRole,
  type ProductValidationIssue,
  type ProductValidationSummary,
  type ResolvedGlAccount,
  type ResolveProductGlOptions,
  type UpsertProductMappingInput,
} from "@/modules/products/types";

const PRODUCT_CODE_REGEX = /^[A-Z0-9-]{3,24}$/;
const SHARIAH_CHARITY_GL_CODES = new Set<string>(["2410", "2420"]);

const ACTIVE_COLLECTION_BY_DOMAIN: Readonly<
  Record<
    ProductDomainType,
    { collection: string; activeStatuses: readonly string[] }
  >
> = {
  DEPOSIT_WADIAH: {
    collection: "deposit_accounts",
    activeStatuses: ["ACTIVE", "FROZEN", "DORMANT"],
  },
  CUSTODY_METAL: {
    collection: "deposit_accounts",
    activeStatuses: ["ACTIVE", "FROZEN"],
  },
  PROCUREMENT: {
    collection: "purchase_orders",
    activeStatuses: ["DRAFT", "ORDERED", "PARTIALLY_RECEIVED", "RECEIVED"],
  },
  TELLER_VAULT: {
    collection: "teller_shifts",
    activeStatuses: ["OPEN"],
  },
  MURABAHA: {
    collection: "murabaha_contracts",
    activeStatuses: ["APPROVED", "ACTIVE", "OVERDUE"],
  },
  SALAM: {
    collection: "salam_contracts",
    activeStatuses: ["ACTIVE", "DELIVERED", "PARTIALLY_DELIVERED"],
  },
  INVESTMENT_POOL_SYIRKAH: {
    collection: "investment_pools",
    activeStatuses: ["ACTIVE", "OPEN"],
  },
  MEMBER_SHARES: {
    collection: "share_accounts",
    activeStatuses: ["ACTIVE"],
  },
};

function isPaymentChannelRole(role: ProductGlRole): boolean {
  return (
    role === "FUND_SOURCE" || role === "TELLER_CASH" || role === "VAULT_CASH"
  );
}

function getDefaultAssetForRole(
  role: ProductGlRole,
  productPrimaryAsset: AssetCode
): AssetCode {
  const spec = ROLE_SPEC_REGISTRY[role];
  if (spec && spec.requiredAssets.length > 0) {
    return spec.requiredAssets[0];
  }
  return productPrimaryAsset;
}

function getExpectedClassificationForResolution(
  role: ProductGlRole,
  source: ResolvedGlAccount["resolutionSource"],
  options: ResolveProductGlOptions
): GlClassification {
  if (source === "CHARGE_OVERRIDE") {
    if (options.chargeCode === "TAZIR") return "LIABILITY";
    return "INCOME";
  }
  if (
    source === "PAYMENT_TYPE_OVERRIDE" &&
    options.paymentType === "DEPOSIT_AUTO"
  ) {
    return "LIABILITY";
  }
  return ROLE_SPEC_REGISTRY[role].expectedClassification;
}

function assertValidDetailGl(
  gl: GlAccountDoc | undefined,
  glCode: string
): asserts gl is GlAccountDoc {
  if (!gl) {
    throw new BankingError(
      "GL_ACCOUNT_NOT_FOUND",
      422,
      `GL account ${glCode} does not exist (INVALID_PRODUCT_GL_MAPPING).`,
      { glCode, category: "INVALID_PRODUCT_GL_MAPPING" }
    );
  }
  if (gl.usage !== "DETAIL") {
    throw new BankingError(
      "GL_ACCOUNT_NOT_DETAIL",
      422,
      `GL account ${glCode} is ${gl.usage}; only DETAIL accounts may be mapped (INVALID_PRODUCT_GL_MAPPING).`,
      { glCode, usage: gl.usage, category: "INVALID_PRODUCT_GL_MAPPING" }
    );
  }
  if (gl.disabled === true) {
    throw new BankingError(
      "GL_ACCOUNT_DISABLED",
      422,
      `GL account ${glCode} is disabled and cannot be mapped or posted (INVALID_PRODUCT_GL_MAPPING).`,
      { glCode, category: "INVALID_PRODUCT_GL_MAPPING" }
    );
  }
}

function pickGlCodeFromMapping(
  mapping: ProductGlMappingDoc,
  role: ProductGlRole,
  options: ResolveProductGlOptions
): {
  glCode: string;
  resolutionSource: ResolvedGlAccount["resolutionSource"];
  resolvedFromKey: string;
} {
  // Tier 1: Charge Override (highest precedence)
  if (options.chargeCode && mapping.chargeOverrides?.[options.chargeCode]) {
    return {
      glCode: mapping.chargeOverrides[options.chargeCode]!,
      resolutionSource: "CHARGE_OVERRIDE",
      resolvedFromKey: `chargeOverrides.${options.chargeCode}`,
    };
  }
  // Tier 2: Payment Type Override (applies to funding / cash channel roles)
  if (
    options.paymentType &&
    isPaymentChannelRole(role) &&
    mapping.paymentTypeOverrides?.[options.paymentType]
  ) {
    return {
      glCode: mapping.paymentTypeOverrides[options.paymentType]!,
      resolutionSource: "PAYMENT_TYPE_OVERRIDE",
      resolvedFromKey: `paymentTypeOverrides.${options.paymentType}`,
    };
  }
  // Tier 3: Base Role Binding
  if (mapping.roleBindings?.[role]) {
    return {
      glCode: mapping.roleBindings[role]!,
      resolutionSource: "BASE_ROLE",
      resolvedFromKey: `roleBindings.${role}`,
    };
  }

  throw new BankingError(
    "PRODUCT_GL_MAPPING_NOT_FOUND",
    422,
    `No GL mapping found for product=${mapping.productCode}, role=${role}, paymentType=${options.paymentType ?? "NONE"}, chargeCode=${options.chargeCode ?? "NONE"}.`,
    { productCode: mapping.productCode, role }
  );
}

function validateResolvedGlSemantics(
  gl: GlAccountDoc,
  role: ProductGlRole,
  resolutionSource: ResolvedGlAccount["resolutionSource"],
  options: ResolveProductGlOptions,
  productPrimaryAsset: AssetCode
): GlClassification {
  const normalizedClass = normalizeGlClassification(gl.classification);

  // Shariah Charity Segregation runtime re-verification (absolute lock)
  if (role === "CHARITY_TAZIR_POOL" || options.chargeCode === "TAZIR") {
    if (
      normalizedClass === "INCOME" ||
      !SHARIAH_CHARITY_GL_CODES.has(gl.glCode)
    ) {
      throw new BankingError(
        "CHARITY_INCOME_CLASSIFICATION_FORBIDDEN",
        422,
        `Ta'zir charity mapping MUST target Liability charity pool (2410/2420); got ${gl.glCode} (${normalizedClass}).`,
        { glCode: gl.glCode, classification: normalizedClass }
      );
    }
  }

  const expectedClass = getExpectedClassificationForResolution(
    role,
    resolutionSource,
    options
  );
  if (normalizedClass !== expectedClass) {
    throw new BankingError(
      "GL_CLASSIFICATION_MISMATCH",
      422,
      `Role ${role} (${resolutionSource}) expects ${expectedClass}, but GL ${gl.glCode} is ${normalizedClass}.`,
      {
        glCode: gl.glCode,
        expectedClassification: expectedClass,
        actualClassification: normalizedClass,
      }
    );
  }

  const targetAsset: AssetCode =
    options.assetCode ?? getDefaultAssetForRole(role, productPrimaryAsset);
  const assetAllowed =
    gl.allowedAssets.includes("*") || gl.allowedAssets.includes(targetAsset);
  if (!assetAllowed) {
    throw new BankingError(
      "GL_ASSET_INCOMPATIBLE",
      422,
      `GL ${gl.glCode} allows [${gl.allowedAssets.join(",")}] and cannot accept asset ${targetAsset}.`,
      { glCode: gl.glCode, assetCode: targetAsset }
    );
  }

  return normalizedClass;
}

async function readDocTxOrStandalone(
  tx: Transaction | null,
  ref: DocumentReference
): Promise<DocumentSnapshot> {
  return tx ? tx.get(ref) : ref.get();
}

async function countActiveRecordsForProductTx(
  tx: Transaction,
  ctx: ExecutionContext,
  productCode: string,
  domainType: ProductDomainType,
  db: Firestore
): Promise<number> {
  const cfg = ACTIVE_COLLECTION_BY_DOMAIN[domainType];
  if (!cfg) return 0;
  const colRef = epochColFromCtx(db, ctx, cfg.collection);
  // Single-field equality query only (zero composite indexes); status filter in TS
  const query = colRef.where("productCode", "==", productCode);
  const snap = await tx.get(query);
  let count = 0;
  for (const doc of snap.docs) {
    const data = doc.data() as { status?: string };
    if (data.status && cfg.activeStatuses.includes(data.status)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Canonical Phase-1 read-only loader for a product's GL mapping document.
 * Works both inside a Firestore Transaction (tx !== null) and standalone (tx === null).
 * Throws 404 PRODUCT_MAPPING_NOT_FOUND if productCode is not configured in the active epoch.
 */
export async function loadProductGlMappingTx(
  tx: Transaction | null,
  ctx: ExecutionContext,
  productCode: string,
  dbOverride?: Firestore
): Promise<ProductGlMappingDoc> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const mappingRef = epochDocFromCtx(db, ctx, "product_gl_mappings", productCode);
  const mappingSnap = await readDocTxOrStandalone(tx, mappingRef);
  if (!mappingSnap.exists) {
    throw new BankingError(
      "PRODUCT_MAPPING_NOT_FOUND",
      404,
      `Product ${productCode} is not configured in epoch ${ctx.epochId}.`,
      { productCode }
    );
  }
  return mappingSnap.data() as ProductGlMappingDoc;
}

/**
 * Resolves a logical ProductGlRole to a live, validated DETAIL GL account.
 * Precedence: chargeOverride -> paymentTypeOverride (on funding/cash roles) -> baseRole.
 * Works both inside a Firestore Transaction (Phase 1, zero writes) and standalone (tx === null).
 */
export async function resolveProductGl(
  tx: Transaction | null,
  ctx: ExecutionContext,
  productCode: string,
  role: ProductGlRole,
  options: ResolveProductGlOptions = {},
  dbOverride?: Firestore
): Promise<ResolvedGlAccount> {
  const db = dbOverride ?? getFirebaseAdmin().db;

  // 1. Load product mapping via canonical loader
  const mapping = await loadProductGlMappingTx(tx, ctx, productCode, db);

  // 2. Lifecycle eligibility check
  const allowDeprecated = options.allowDeprecatedProduct ?? true;
  if (mapping.status === "DRAFT" || mapping.status === "ARCHIVED") {
    throw new BankingError(
      "PRODUCT_NOT_POSTABLE",
      422,
      `Product ${productCode} is in status ${mapping.status} and cannot post journal entries.`,
      { productCode, status: mapping.status }
    );
  }
  if (mapping.status === "DEPRECATED" && !allowDeprecated) {
    throw new BankingError(
      "PRODUCT_DEPRECATED_FOR_ORIGINATION",
      422,
      `Product ${productCode} is DEPRECATED and closed to new originations.`,
      { productCode, status: mapping.status }
    );
  }

  // 3. Evaluate strict 3-tier precedence hierarchy
  const { glCode, resolutionSource, resolvedFromKey } = pickGlCodeFromMapping(
    mapping,
    role,
    options
  );

  // 4. Load target GL account and verify live integrity
  const glRef = epochDocFromCtx(db, ctx, "gl_accounts", glCode);
  const glSnap = await readDocTxOrStandalone(tx, glRef);
  const gl = glSnap.exists ? (glSnap.data() as GlAccountDoc) : undefined;
  assertValidDetailGl(gl, glCode);

  // 5 & 6. Shariah charity lock, classification, and asset allowlist verification
  const normalizedClass = validateResolvedGlSemantics(
    gl,
    role,
    resolutionSource,
    options,
    mapping.primaryAsset
  );

  return {
    glCode: gl.glCode,
    glName: gl.name,
    classification: normalizedClass,
    normalBalance: gl.normalSide,
    resolutionSource,
    resolvedFromKey,
    productCode: mapping.productCode,
    productVersion: mapping.version,
  };
}

/**
 * Resolves a product's AccountingRegime and enforces the Murabaha ACCRUAL_UPFRONT Shariah lock.
 * Works both inside a Firestore Transaction (tx !== null) and standalone (tx === null).
 */
export async function resolveProductRule(
  tx: Transaction | null,
  ctx: ExecutionContext,
  productCode: string,
  dbOverride?: Firestore
): Promise<AccountingRegime> {
  const mapping = await loadProductGlMappingTx(
    tx,
    ctx,
    productCode,
    dbOverride
  );

  if (
    mapping.domainType === "MURABAHA" &&
    mapping.accountingRegime === "ACCRUAL_UPFRONT" &&
    ctx.allowNeutralComparisonMode !== true
  ) {
    throw new BankingError(
      "MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN",
      422,
      `Murabaha product ${productCode} cannot execute ACCRUAL_UPFRONT outside neutral comparison mode.`,
      { productCode }
    );
  }

  return mapping.accountingRegime;
}

/**
 * Deduplicated multi-leg Phase-1 GL resolver inside a Firestore transaction.
 * Reads the product mapping once and fetches all distinct target gl_accounts in one tx.getAll(...).
 */
export async function batchResolveProductGlsTx(
  tx: Transaction,
  ctx: ExecutionContext,
  productCode: string,
  requests: readonly {
    key: string;
    role: ProductGlRole;
    options?: ResolveProductGlOptions;
  }[],
  dbOverride?: Firestore
): Promise<Record<string, ResolvedGlAccount>> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const mapping = await loadProductGlMappingTx(tx, ctx, productCode, db);

  if (mapping.status === "DRAFT" || mapping.status === "ARCHIVED") {
    throw new BankingError(
      "PRODUCT_NOT_POSTABLE",
      422,
      `Product ${productCode} is in status ${mapping.status} and cannot post journal entries.`,
      { productCode, status: mapping.status }
    );
  }

  const prelim = requests.map((req) => {
    const opts = req.options ?? {};
    const allowDeprecated = opts.allowDeprecatedProduct ?? true;
    if (mapping.status === "DEPRECATED" && !allowDeprecated) {
      throw new BankingError(
        "PRODUCT_DEPRECATED_FOR_ORIGINATION",
        422,
        `Product ${productCode} is DEPRECATED and closed to new originations.`,
        { productCode }
      );
    }
    const picked = pickGlCodeFromMapping(mapping, req.role, opts);
    return { ...req, options: opts, ...picked };
  });

  const uniqueGlCodes = Array.from(new Set(prelim.map((p) => p.glCode)));
  const glSnaps =
    uniqueGlCodes.length > 0
      ? await tx.getAll(
          ...uniqueGlCodes.map((code) =>
            epochDocFromCtx(db, ctx, "gl_accounts", code)
          )
        )
      : [];
  const glByCode = new Map<string, GlAccountDoc>();
  for (const snap of glSnaps) {
    if (snap.exists) {
      const doc = snap.data() as GlAccountDoc;
      glByCode.set(doc.glCode, doc);
    }
  }

  const result: Record<string, ResolvedGlAccount> = {};
  for (const item of prelim) {
    const gl = glByCode.get(item.glCode);
    assertValidDetailGl(gl, item.glCode);
    const normalizedClass = validateResolvedGlSemantics(
      gl,
      item.role,
      item.resolutionSource,
      item.options,
      mapping.primaryAsset
    );
    result[item.key] = {
      glCode: gl.glCode,
      glName: gl.name,
      classification: normalizedClass,
      normalBalance: gl.normalSide,
      resolutionSource: item.resolutionSource,
      resolvedFromKey: item.resolvedFromKey,
      productCode: mapping.productCode,
      productVersion: mapping.version,
    };
  }
  return result;
}

/**
 * Composable 2-Phase transactional upsert for PRODUCT_MAPPING:UPSERT.
 * Phase 1: All reads (existing mapping, deduplicated gl_accounts, conditional active-record check).
 * Phase 2: Pure validation (lifecycle, Shariah Murabaha lock, Charity lock, DETAIL/class/asset).
 * Phase 3: Returns commit(tx) closure writing product_gl_mappings + product_gl_mapping_revisions.
 */
export async function upsertProductGlMappingTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: UpsertProductMappingInput,
  dbOverride?: Firestore
): Promise<{
  mapping: ProductGlMappingDoc;
  commit: (writeTx: Transaction) => void;
}> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const productCode = input.productCode?.trim().toUpperCase() ?? "";

  if (!PRODUCT_CODE_REGEX.test(productCode)) {
    throw new BankingError(
      "PRODUCT_CODE_INVALID",
      400,
      `Invalid productCode format "${input.productCode}". Expected /^[A-Z0-9-]{3,24}$/.`
    );
  }
  const displayName = input.displayName?.trim() ?? "";
  if (!displayName) {
    throw new BankingError(
      "INVALID_PRODUCT_GL_MAPPING",
      400,
      "Product displayName must be non-empty."
    );
  }
  const changeReason = input.changeReason?.trim() || "Studio mapping update";

  // === PHASE 1: ALL READS FIRST ===
  const mappingRef = epochDocFromCtx(db, ctx, "product_gl_mappings", productCode);
  const existingSnap = await tx.get(mappingRef);
  const existing = existingSnap.exists
    ? (existingSnap.data() as ProductGlMappingDoc)
    : null;

  const cleanRoleBindings: Partial<Record<ProductGlRole, string>> = {};
  for (const [k, v] of Object.entries(input.roleBindings ?? {})) {
    if (v && v.trim().length > 0) {
      cleanRoleBindings[k as ProductGlRole] = v.trim();
    }
  }
  const cleanPaymentOverrides: Partial<Record<PaymentChannelCode, string>> = {};
  for (const [k, v] of Object.entries(input.paymentTypeOverrides ?? {})) {
    if (v && v.trim().length > 0) {
      cleanPaymentOverrides[k as PaymentChannelCode] = v.trim();
    }
  }
  const cleanChargeOverrides: Partial<Record<ChargeOverrideCode, string>> = {};
  for (const [k, v] of Object.entries(input.chargeOverrides ?? {})) {
    if (v && v.trim().length > 0) {
      cleanChargeOverrides[k as ChargeOverrideCode] = v.trim();
    }
  }

  const referencedGlCodes = new Set<string>([
    ...Object.values(cleanRoleBindings).filter((c): c is string => Boolean(c)),
    ...Object.values(cleanPaymentOverrides).filter((c): c is string =>
      Boolean(c)
    ),
    ...Object.values(cleanChargeOverrides).filter((c): c is string =>
      Boolean(c)
    ),
  ]);

  const glRefs = Array.from(referencedGlCodes).map((code) =>
    epochDocFromCtx(db, ctx, "gl_accounts", code)
  );
  const glSnaps = glRefs.length > 0 ? await tx.getAll(...glRefs) : [];
  const glMap = new Map<string, GlAccountDoc>();
  for (const snap of glSnaps) {
    if (snap.exists) {
      const data = snap.data() as GlAccountDoc;
      glMap.set(data.glCode, data);
    }
  }

  const needsActiveRecordCheck =
    existing !== null &&
    (input.status === "ARCHIVED" ||
      existing.accountingRegime !== input.accountingRegime);

  let activeRecordCount = 0;
  if (needsActiveRecordCheck) {
    activeRecordCount = await countActiveRecordsForProductTx(
      tx,
      ctx,
      productCode,
      existing.domainType,
      db
    );
  }

  // === PHASE 2: PURE VALIDATION (ZERO WRITES) ===
  if (existing) {
    if (existing.status === "ARCHIVED") {
      throw new BankingError(
        "PRODUCT_ARCHIVED_IMMUTABLE",
        422,
        `Archived product ${productCode} cannot be modified.`
      );
    }
    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      throw new BankingError(
        "CONCURRENCY_CONFLICT",
        409,
        `Expected version ${input.expectedVersion}, found ${existing.version} for product ${productCode}.`
      );
    }
    if (existing.domainType !== input.domainType) {
      throw new BankingError(
        "PRODUCT_DOMAIN_IMMUTABLE",
        422,
        `Cannot change domainType from ${existing.domainType} to ${input.domainType}.`
      );
    }
    if (existing.primaryAsset !== input.primaryAsset) {
      throw new BankingError(
        "PRODUCT_PRIMARY_ASSET_IMMUTABLE",
        422,
        `Cannot change primaryAsset from ${existing.primaryAsset} to ${input.primaryAsset} on an existing product.`
      );
    }
    if (!isAllowedProductTransition(existing.status, input.status)) {
      throw new BankingError(
        "INVALID_PRODUCT_STATE_TRANSITION",
        422,
        `Transition ${existing.status} -> ${input.status} is forbidden.`
      );
    }
    if (
      existing.accountingRegime !== input.accountingRegime &&
      activeRecordCount > 0
    ) {
      throw new BankingError(
        "PRODUCT_REGIME_LOCKED_BY_ACTIVE_CONTRACTS",
        422,
        `Cannot switch accountingRegime while ${activeRecordCount} active record(s) exist.`
      );
    }
    if (input.status === "ARCHIVED" && activeRecordCount > 0) {
      throw new BankingError(
        "PRODUCT_HAS_ACTIVE_RECORDS",
        422,
        `Cannot archive product ${productCode} while ${activeRecordCount} active record(s) exist.`
      );
    }
  } else if (input.status !== "DRAFT" && input.status !== "ACTIVE") {
    throw new BankingError(
      "INVALID_PRODUCT_STATE_TRANSITION",
      422,
      `New product ${productCode} must start in DRAFT or ACTIVE.`
    );
  }

  // 2b. Shariah Murabaha Upfront Accrual Hard Block
  if (
    input.domainType === "MURABAHA" &&
    input.accountingRegime === "ACCRUAL_UPFRONT" &&
    ctx.allowNeutralComparisonMode !== true
  ) {
    throw new BankingError(
      "MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN",
      422,
      `ACCRUAL_UPFRONT is forbidden on MURABAHA product ${productCode} unless allowNeutralComparisonMode is explicitly enabled.`
    );
  }

  // 2c. Mandatory role completeness when ACTIVE
  if (input.status === "ACTIVE") {
    const requiredRoles = REQUIRED_ROLES_BY_DOMAIN[input.domainType];
    const missingRoles = requiredRoles.filter((r) => !cleanRoleBindings[r]);
    if (missingRoles.length > 0) {
      throw new BankingError(
        "PRODUCT_REQUIRED_ROLES_MISSING",
        422,
        `Cannot activate ${productCode}; missing required roles: ${missingRoles.join(", ")}.`
      );
    }
  }

  // 2d. Validate every base role binding
  for (const [roleKey, glCode] of Object.entries(cleanRoleBindings)) {
    if (!glCode) continue;
    const role = roleKey as ProductGlRole;
    const spec = ROLE_SPEC_REGISTRY[role];
    if (!spec) {
      throw new BankingError(
        "INVALID_PRODUCT_GL_MAPPING",
        400,
        `Unknown ProductGlRole "${roleKey}".`
      );
    }
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);

    const normalizedClass = normalizeGlClassification(gl.classification);
    if (role === "CHARITY_TAZIR_POOL") {
      if (
        normalizedClass === "INCOME" ||
        !SHARIAH_CHARITY_GL_CODES.has(gl.glCode)
      ) {
        throw new BankingError(
          "CHARITY_INCOME_CLASSIFICATION_FORBIDDEN",
          422,
          `CHARITY_TAZIR_POOL must map to Liability charity pool 2410 or 2420; got ${glCode} (${normalizedClass}).`
        );
      }
    }
    if (normalizedClass !== spec.expectedClassification) {
      throw new BankingError(
        "GL_CLASSIFICATION_MISMATCH",
        422,
        `Role ${role} requires ${spec.expectedClassification}, got ${normalizedClass} (${glCode}).`
      );
    }
    const requiredAssets: readonly AssetCode[] =
      spec.requiredAssets.length > 0
        ? spec.requiredAssets
        : [input.primaryAsset];
    for (const asset of requiredAssets) {
      if (
        !gl.allowedAssets.includes("*") &&
        !gl.allowedAssets.includes(asset)
      ) {
        throw new BankingError(
          "GL_ASSET_INCOMPATIBLE",
          422,
          `GL ${glCode} does not support asset ${asset} required by role ${role}.`
        );
      }
    }
  }

  // 2e. Validate paymentTypeOverrides
  for (const [channel, glCode] of Object.entries(cleanPaymentOverrides)) {
    if (!glCode) continue;
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);
    const normalizedClass = normalizeGlClassification(gl.classification);
    const expectedClass: GlClassification =
      channel === "DEPOSIT_AUTO" ? "LIABILITY" : "ASSET";
    if (normalizedClass !== expectedClass) {
      throw new BankingError(
        "GL_CLASSIFICATION_MISMATCH",
        422,
        `paymentTypeOverrides.${channel} requires ${expectedClass}, got ${normalizedClass} (${glCode}).`
      );
    }
    if (
      !gl.allowedAssets.includes("*") &&
      !gl.allowedAssets.includes(input.primaryAsset)
    ) {
      throw new BankingError(
        "GL_ASSET_INCOMPATIBLE",
        422,
        `paymentTypeOverrides.${channel} GL ${glCode} does not support ${input.primaryAsset}.`
      );
    }
  }

  // 2f. Validate chargeOverrides
  for (const [chargeCode, glCode] of Object.entries(cleanChargeOverrides)) {
    if (!glCode) continue;
    const gl = glMap.get(glCode);
    assertValidDetailGl(gl, glCode);
    const normalizedClass = normalizeGlClassification(gl.classification);
    if (chargeCode === "TAZIR") {
      if (
        normalizedClass === "INCOME" ||
        !SHARIAH_CHARITY_GL_CODES.has(gl.glCode)
      ) {
        throw new BankingError(
          "CHARITY_INCOME_CLASSIFICATION_FORBIDDEN",
          422,
          `chargeOverrides.TAZIR must map to Liability charity pool 2410 or 2420; got ${glCode} (${normalizedClass}).`
        );
      }
    } else if (normalizedClass !== "INCOME") {
      throw new BankingError(
        "GL_CLASSIFICATION_MISMATCH",
        422,
        `chargeOverrides.${chargeCode} requires INCOME, got ${normalizedClass} (${glCode}).`
      );
    }
  }

  // Build next document state
  const nextVersion = existing ? existing.version + 1 : 1;
  const nowUtc = ctx.nowIso || new Date().toISOString();
  const nextDoc: ProductGlMappingDoc = {
    productCode,
    displayName,
    domainType: input.domainType,
    primaryAsset: input.primaryAsset,
    supportedAssets: Array.from(
      new Set<AssetCode>([input.primaryAsset, ...(input.supportedAssets ?? [])])
    ),
    accountingRegime: input.accountingRegime,
    status: input.status,
    roleBindings: cleanRoleBindings,
    paymentTypeOverrides: cleanPaymentOverrides,
    chargeOverrides: cleanChargeOverrides,
    updatedByUserId: ctx.actorId,
    updatedAtUtc: nowUtc,
    createdAtUtc: existing ? existing.createdAtUtc : nowUtc,
    version: nextVersion,
  };

  const revisionId = `${productCode}__v${nextVersion}`;
  const revisionRef = epochDocFromCtx(
    db,
    ctx,
    "product_gl_mapping_revisions",
    revisionId
  );

  const revisionDoc: ProductGlMappingRevisionDoc = {
    revisionId,
    productCode,
    version: nextVersion,
    snapshot: nextDoc,
    changedByUserId: ctx.actorId,
    changeReason,
    recordedAtUtc: nowUtc,
  };

  // === PHASE 3: RETURN COMMIT CLOSURE (WRITES ONLY) ===
  return {
    mapping: nextDoc,
    commit: (writeTx: Transaction) => {
      writeTx.set(mappingRef, nextDoc);
      writeTx.set(revisionRef, revisionDoc);
    },
  };
}

/**
 * Pure diagnostic validator checking a ProductGlMappingDoc against a loaded GL account map.
 * Used by the Product GL Studio catalog to compute live green/red validation badges.
 */
export function validateProductMappingAgainstCoa(
  mapping: ProductGlMappingDoc,
  glByCode: ReadonlyMap<string, GlAccountDoc>,
  allowNeutralComparisonMode: boolean
): ProductValidationSummary {
  const issues: ProductValidationIssue[] = [];
  const requiredRoles = REQUIRED_ROLES_BY_DOMAIN[mapping.domainType] ?? [];

  if (
    mapping.domainType === "MURABAHA" &&
    mapping.accountingRegime === "ACCRUAL_UPFRONT" &&
    !allowNeutralComparisonMode
  ) {
    issues.push({
      field: "accountingRegime",
      code: "MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN",
      message: "ACCRUAL_UPFRONT forbidden on MURABAHA outside neutral comparison mode.",
    });
  }

  for (const role of requiredRoles) {
    if (!mapping.roleBindings[role]) {
      issues.push({
        field: `roleBindings.${role}`,
        code: "PRODUCT_REQUIRED_ROLES_MISSING",
        message: `Required role ${role} is unbound.`,
      });
    }
  }

  for (const [roleKey, glCode] of Object.entries(mapping.roleBindings)) {
    if (!glCode) continue;
    const role = roleKey as ProductGlRole;
    const gl = glByCode.get(glCode);
    if (!gl) {
      issues.push({
        field: `roleBindings.${role}`,
        code: "GL_ACCOUNT_NOT_FOUND",
        message: `GL ${glCode} does not exist in COA.`,
      });
      continue;
    }
    if (gl.usage !== "DETAIL") {
      issues.push({
        field: `roleBindings.${role}`,
        code: "GL_ACCOUNT_NOT_DETAIL",
        message: `GL ${glCode} is a ${gl.usage} account.`,
      });
      continue;
    }
    if (gl.disabled) {
      issues.push({
        field: `roleBindings.${role}`,
        code: "GL_ACCOUNT_DISABLED",
        message: `GL ${glCode} is disabled.`,
      });
      continue;
    }
    try {
      validateResolvedGlSemantics(gl, role, "BASE_ROLE", {}, mapping.primaryAsset);
    } catch (err: unknown) {
      issues.push({
        field: `roleBindings.${role}`,
        code: err instanceof BankingError ? err.code : "INVALID_PRODUCT_GL_MAPPING",
        message: err instanceof Error ? err.message : "Invalid role binding.",
      });
    }
  }

  for (const [channel, glCode] of Object.entries(
    mapping.paymentTypeOverrides ?? {}
  )) {
    if (!glCode) continue;
    const gl = glByCode.get(glCode);
    if (!gl || gl.usage !== "DETAIL" || gl.disabled) {
      issues.push({
        field: `paymentTypeOverrides.${channel}`,
        code: !gl
          ? "GL_ACCOUNT_NOT_FOUND"
          : gl.usage !== "DETAIL"
            ? "GL_ACCOUNT_NOT_DETAIL"
            : "GL_ACCOUNT_DISABLED",
        message: `Override ${channel} -> ${glCode} targets missing/header/disabled GL.`,
      });
      continue;
    }
    try {
      validateResolvedGlSemantics(
        gl,
        "FUND_SOURCE",
        "PAYMENT_TYPE_OVERRIDE",
        { paymentType: channel as PaymentChannelCode },
        mapping.primaryAsset
      );
    } catch (err: unknown) {
      issues.push({
        field: `paymentTypeOverrides.${channel}`,
        code: err instanceof BankingError ? err.code : "INVALID_PRODUCT_GL_MAPPING",
        message: err instanceof Error ? err.message : "Invalid payment override.",
      });
    }
  }

  for (const [chargeCode, glCode] of Object.entries(
    mapping.chargeOverrides ?? {}
  )) {
    if (!glCode) continue;
    const gl = glByCode.get(glCode);
    if (!gl || gl.usage !== "DETAIL" || gl.disabled) {
      issues.push({
        field: `chargeOverrides.${chargeCode}`,
        code: !gl
          ? "GL_ACCOUNT_NOT_FOUND"
          : gl.usage !== "DETAIL"
            ? "GL_ACCOUNT_NOT_DETAIL"
            : "GL_ACCOUNT_DISABLED",
        message: `Charge override ${chargeCode} -> ${glCode} targets missing/header/disabled GL.`,
      });
      continue;
    }
    try {
      validateResolvedGlSemantics(
        gl,
        chargeCode === "TAZIR" ? "CHARITY_TAZIR_POOL" : "FEE_INCOME",
        "CHARGE_OVERRIDE",
        { chargeCode: chargeCode as ChargeOverrideCode },
        mapping.primaryAsset
      );
    } catch (err: unknown) {
      issues.push({
        field: `chargeOverrides.${chargeCode}`,
        code: err instanceof BankingError ? err.code : "INVALID_PRODUCT_GL_MAPPING",
        message: err instanceof Error ? err.message : "Invalid charge override.",
      });
    }
  }

  const boundRoleCount = Object.values(mapping.roleBindings).filter(Boolean).length;
  return {
    productCode: mapping.productCode,
    valid: issues.length === 0,
    issues,
    boundRoleCount,
    requiredRoleCount: requiredRoles.length,
  };
}

/**
 * Idempotently seeds all 8 canonical products into the active epoch after validating
 * that the 70-account COA is seeded and every target GL account is a valid DETAIL account.
 */
export async function seedDefaultProductMappings(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<{
  seededCount: number;
  existingCount: number;
  totalCount: number;
}> {
  const db = dbOverride ?? getFirebaseAdmin().db;

  const [existingProductsSnap, allGlSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "product_gl_mappings").get(),
    epochColFromCtx(db, ctx, "gl_accounts").get(),
  ]);

  const glByCode = new Map<string, GlAccountDoc>();
  for (const doc of allGlSnap.docs) {
    const data = doc.data() as GlAccountDoc;
    glByCode.set(data.glCode, data);
  }
  if (glByCode.size === 0) {
    throw new BankingError(
      "COA_NOT_SEEDED",
      409,
      "Chart of Accounts must be seeded in Ledger & COA before seeding Product-to-GL mappings."
    );
  }

  const existingCodes = new Set(existingProductsSnap.docs.map((d) => d.id));
  const nowUtc = ctx.nowIso || new Date().toISOString();
  const batch = db.batch();
  let seededCount = 0;

  for (const seed of PRODUCT_GL_SEED) {
    if (existingCodes.has(seed.productCode)) continue;

    const doc: ProductGlMappingDoc = {
      productCode: seed.productCode,
      displayName: seed.displayName,
      domainType: seed.domainType,
      primaryAsset: seed.primaryAsset,
      supportedAssets: [...seed.supportedAssets],
      accountingRegime: seed.accountingRegime,
      status: "ACTIVE",
      roleBindings: { ...seed.roleBindings },
      paymentTypeOverrides: { ...seed.paymentTypeOverrides },
      chargeOverrides: { ...seed.chargeOverrides },
      updatedByUserId: ctx.actorId,
      updatedAtUtc: nowUtc,
      createdAtUtc: nowUtc,
      version: 1,
    };

    const validation = validateProductMappingAgainstCoa(
      doc,
      glByCode,
      ctx.allowNeutralComparisonMode
    );
    if (!validation.valid) {
      const firstIssue = validation.issues[0];
      throw new BankingError(
        firstIssue.code,
        422,
        `Seed validation failed for ${seed.productCode} (${firstIssue.field}): ${firstIssue.message}`
      );
    }

    const mappingRef = epochDocFromCtx(
      db,
      ctx,
      "product_gl_mappings",
      seed.productCode
    );
    const revId = `${seed.productCode}__v1`;
    const revRef = epochDocFromCtx(
      db,
      ctx,
      "product_gl_mapping_revisions",
      revId
    );
    const revDoc: ProductGlMappingRevisionDoc = {
      revisionId: revId,
      productCode: seed.productCode,
      version: 1,
      snapshot: doc,
      changedByUserId: ctx.actorId,
      changeReason: "Initial canonical V3 product-to-GL seed",
      recordedAtUtc: nowUtc,
    };

    batch.set(mappingRef, doc);
    batch.set(revRef, revDoc);
    seededCount += 1;
  }

  if (seededCount > 0) {
    await batch.commit();
  }

  return {
    seededCount,
    existingCount: PRODUCT_GL_SEED.length - seededCount,
    totalCount: PRODUCT_GL_SEED.length,
  };
}

/**
 * Lists all product_gl_mappings in the active epoch together with live COA validation status
 * and the list of COA GL accounts for the Studio editor dropdowns (zero composite indexes).
 */
export async function listProductGlMappingsWithValidation(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<{
  products: ProductGlMappingDoc[];
  validations: Record<string, ProductValidationSummary>;
  glAccounts: GlAccountDoc[];
}> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const [productsSnap, glSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "product_gl_mappings").get(),
    epochColFromCtx(db, ctx, "gl_accounts").get(),
  ]);

  const glAccounts = glSnap.docs
    .map((d) => d.data() as GlAccountDoc)
    .sort((a, b) => a.glCode.localeCompare(b.glCode));
  const glByCode = new Map<string, GlAccountDoc>(
    glAccounts.map((g) => [g.glCode, g])
  );

  const seedOrder = new Map<string, number>(
    PRODUCT_GL_SEED.map((s, idx) => [s.productCode, idx])
  );

  const products = productsSnap.docs
    .map((d) => d.data() as ProductGlMappingDoc)
    .sort((a, b) => {
      const ia = seedOrder.get(a.productCode) ?? 999;
      const ib = seedOrder.get(b.productCode) ?? 999;
      if (ia !== ib) return ia - ib;
      return a.productCode.localeCompare(b.productCode);
    });

  const validations: Record<string, ProductValidationSummary> = {};
  for (const p of products) {
    validations[p.productCode] = validateProductMappingAgainstCoa(
      p,
      glByCode,
      ctx.allowNeutralComparisonMode
    );
  }

  return { products, validations, glAccounts };
}

/**
 * Lists immutable revisions for a productCode, newest version first (zero composite indexes).
 */
export async function listProductMappingRevisions(
  ctx: ExecutionContext,
  productCode: string,
  dbOverride?: Firestore
): Promise<ProductGlMappingRevisionDoc[]> {
  const db = dbOverride ?? getFirebaseAdmin().db;
  const snap = await epochColFromCtx(db, ctx, "product_gl_mapping_revisions")
    .where("productCode", "==", productCode)
    .get();
  const revisions = snap.docs.map(
    (d) => d.data() as ProductGlMappingRevisionDoc
  );
  revisions.sort((a, b) => b.version - a.version);
  return revisions;
}
