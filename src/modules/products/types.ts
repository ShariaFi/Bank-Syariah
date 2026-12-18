import "server-only";
import type { AssetCode } from "@/lib/money";

export type { AssetCode };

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

export interface ProductGlRoleSpec {
  readonly role: ProductGlRole;
  readonly expectedClassification: GlClassification;
  readonly expectedNormalBalance: GlNormalBalance;
  /** Empty array means any asset matching product primaryAsset. */
  readonly requiredAssets: readonly AssetCode[];
  /** When true, GL code MUST be in Liability 2400 group (2410/2420). */
  readonly shariahCharityOnly?: boolean;
}

export interface ProductGlMappingDoc {
  productCode: string;
  displayName: string;
  domainType: ProductDomainType;
  primaryAsset: AssetCode;
  supportedAssets: AssetCode[];
  accountingRegime: AccountingRegime;
  status: ProductLifecycleStatus;
  roleBindings: Partial<Record<ProductGlRole, string>>;
  paymentTypeOverrides: Partial<Record<PaymentChannelCode, string>>;
  chargeOverrides: Partial<Record<ChargeOverrideCode, string>>;
  updatedByUserId: string;
  updatedAtUtc: string;
  createdAtUtc: string;
  version: number;
}

export interface ProductGlMappingRevisionDoc {
  revisionId: string;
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
  assetCode?: AssetCode;
  allowDeprecatedProduct?: boolean;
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

export interface ProductValidationIssue {
  field: string;
  code: string;
  message: string;
}

export interface ProductValidationSummary {
  productCode: string;
  valid: boolean;
  issues: ProductValidationIssue[];
  boundRoleCount: number;
  requiredRoleCount: number;
}

/**
 * Normalizes Ledger COA classifications (EQUITY_AND_TEMP_SYIRKAH / OFF_BALANCE_MEMO)
 * to Spec 04 canonical Product GlClassification values (EQUITY / OFF_BALANCE_SHEET).
 */
export function normalizeGlClassification(raw: string): GlClassification {
  switch (raw) {
    case "EQUITY_AND_TEMP_SYIRKAH":
    case "EQUITY":
      return "EQUITY";
    case "OFF_BALANCE_MEMO":
    case "OFF_BALANCE_SHEET":
      return "OFF_BALANCE_SHEET";
    case "ASSET":
      return "ASSET";
    case "LIABILITY":
      return "LIABILITY";
    case "INCOME":
      return "INCOME";
    case "EXPENSE":
      return "EXPENSE";
    default:
      return "ASSET";
  }
}

/**
 * Canonical 39-role Classification, Normal Balance, Asset & Shariah Registry (Spec 04 Section 1.4).
 */
export const ROLE_SPEC_REGISTRY: Readonly<
  Record<ProductGlRole, ProductGlRoleSpec>
> = {
  FUND_SOURCE: {
    role: "FUND_SOURCE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: [],
  },
  TELLER_CASH: {
    role: "TELLER_CASH",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  VAULT_CASH: {
    role: "VAULT_CASH",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  VAULT_BULLION: {
    role: "VAULT_BULLION",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["GOLD_G"],
  },
  DEPOSIT_CONTROL: {
    role: "DEPOSIT_CONTROL",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  CUSTODY_LIABILITY: {
    role: "CUSTODY_LIABILITY",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["GOLD_G"],
  },
  HOLD_ESCROW: {
    role: "HOLD_ESCROW",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: [],
  },
  OPENING_CONTRA: {
    role: "OPENING_CONTRA",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: [],
  },
  FEE_INCOME: {
    role: "FEE_INCOME",
    expectedClassification: "INCOME",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  INVENTORY_ASSET: {
    role: "INVENTORY_ASSET",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  GOODS_IN_TRANSIT: {
    role: "GOODS_IN_TRANSIT",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  SUPPLIER_PAYABLE: {
    role: "SUPPLIER_PAYABLE",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  CASH_VARIANCE: {
    role: "CASH_VARIANCE",
    expectedClassification: "EXPENSE",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  CAPITAL_FUNDING_CONTRA: {
    role: "CAPITAL_FUNDING_CONTRA",
    expectedClassification: "EQUITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  RECEIVABLE_CONTROL: {
    role: "RECEIVABLE_CONTROL",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  DEFERRED_MARGIN_RECV: {
    role: "DEFERRED_MARGIN_RECV",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  OVERDUE_RECEIVABLE: {
    role: "OVERDUE_RECEIVABLE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  TAWIDH_RECEIVABLE: {
    role: "TAWIDH_RECEIVABLE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  UNEARNED_MARGIN: {
    role: "UNEARNED_MARGIN",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  OVERPAYMENT_SUSPENSE: {
    role: "OVERPAYMENT_SUSPENSE",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  RECOGNIZED_MARGIN_INCOME: {
    role: "RECOGNIZED_MARGIN_INCOME",
    expectedClassification: "INCOME",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  LOSS_ALLOWANCE: {
    role: "LOSS_ALLOWANCE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  PROVISION_EXPENSE: {
    role: "PROVISION_EXPENSE",
    expectedClassification: "EXPENSE",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  WRITE_OFF_EXPENSE: {
    role: "WRITE_OFF_EXPENSE",
    expectedClassification: "EXPENSE",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  BAD_DEBT_RECOVERY: {
    role: "BAD_DEBT_RECOVERY",
    expectedClassification: "INCOME",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  CHARITY_TAZIR_POOL: {
    role: "CHARITY_TAZIR_POOL",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
    shariahCharityOnly: true,
  },
  TAWIDH_RECOVERY_INCOME: {
    role: "TAWIDH_RECOVERY_INCOME",
    expectedClassification: "INCOME",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  SALAM_ADVANCE: {
    role: "SALAM_ADVANCE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  SALAM_SPEC_CONTROL: {
    role: "SALAM_SPEC_CONTROL",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["SPEC_UNIT"],
  },
  SALAM_SPEC_MEMO: {
    role: "SALAM_SPEC_MEMO",
    expectedClassification: "OFF_BALANCE_SHEET",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["SPEC_UNIT"],
  },
  SALAM_INVENTORY: {
    role: "SALAM_INVENTORY",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  SALAM_TRADING_GAIN: {
    role: "SALAM_TRADING_GAIN",
    expectedClassification: "INCOME",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  OPERATING_LOSS_EXPENSE: {
    role: "OPERATING_LOSS_EXPENSE",
    expectedClassification: "EXPENSE",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  MULTI_ASSET_BRIDGE: {
    role: "MULTI_ASSET_BRIDGE",
    expectedClassification: "ASSET",
    expectedNormalBalance: "DEBIT",
    requiredAssets: [],
  },
  TEMP_SYIRKAH_POOL: {
    role: "TEMP_SYIRKAH_POOL",
    expectedClassification: "EQUITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  PROFIT_DIST_EXPENSE: {
    role: "PROFIT_DIST_EXPENSE",
    expectedClassification: "EXPENSE",
    expectedNormalBalance: "DEBIT",
    requiredAssets: ["USD"],
  },
  DIST_CLEARING: {
    role: "DIST_CLEARING",
    expectedClassification: "LIABILITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  EQUITY_PAID_IN: {
    role: "EQUITY_PAID_IN",
    expectedClassification: "EQUITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
  EQUITY_DIVIDEND_DEBIT: {
    role: "EQUITY_DIVIDEND_DEBIT",
    expectedClassification: "EQUITY",
    expectedNormalBalance: "CREDIT",
    requiredAssets: ["USD"],
  },
} as const;

/**
 * Mandatory role bindings required before a product can transition to or remain ACTIVE.
 */
export const REQUIRED_ROLES_BY_DOMAIN: Readonly<
  Record<ProductDomainType, readonly ProductGlRole[]>
> = {
  DEPOSIT_WADIAH: [
    "FUND_SOURCE",
    "TELLER_CASH",
    "DEPOSIT_CONTROL",
    "HOLD_ESCROW",
    "FEE_INCOME",
  ],
  CUSTODY_METAL: [
    "VAULT_BULLION",
    "CUSTODY_LIABILITY",
    "HOLD_ESCROW",
    "OPENING_CONTRA",
  ],
  PROCUREMENT: [
    "FUND_SOURCE",
    "INVENTORY_ASSET",
    "GOODS_IN_TRANSIT",
    "SUPPLIER_PAYABLE",
  ],
  TELLER_VAULT: [
    "VAULT_CASH",
    "TELLER_CASH",
    "CASH_VARIANCE",
    "CAPITAL_FUNDING_CONTRA",
  ],
  MURABAHA: [
    "FUND_SOURCE",
    "INVENTORY_ASSET",
    "RECEIVABLE_CONTROL",
    "DEFERRED_MARGIN_RECV",
    "OVERDUE_RECEIVABLE",
    "TAWIDH_RECEIVABLE",
    "UNEARNED_MARGIN",
    "OVERPAYMENT_SUSPENSE",
    "RECOGNIZED_MARGIN_INCOME",
    "LOSS_ALLOWANCE",
    "PROVISION_EXPENSE",
    "WRITE_OFF_EXPENSE",
    "BAD_DEBT_RECOVERY",
    "CHARITY_TAZIR_POOL",
    "TAWIDH_RECOVERY_INCOME",
  ],
  SALAM: [
    "FUND_SOURCE",
    "SALAM_ADVANCE",
    "SALAM_SPEC_CONTROL",
    "SALAM_SPEC_MEMO",
    "SALAM_INVENTORY",
    "SALAM_TRADING_GAIN",
    "OPERATING_LOSS_EXPENSE",
    "MULTI_ASSET_BRIDGE",
  ],
  INVESTMENT_POOL_SYIRKAH: [
    "FUND_SOURCE",
    "TEMP_SYIRKAH_POOL",
    "PROFIT_DIST_EXPENSE",
    "DIST_CLEARING",
  ],
  MEMBER_SHARES: [
    "FUND_SOURCE",
    "EQUITY_PAID_IN",
    "EQUITY_DIVIDEND_DEBIT",
    "DIST_CLEARING",
  ],
} as const;

/**
 * Optional domain roles (such as FEE_INCOME on MURABAHA for Neutral Comparison Mode).
 */
export const OPTIONAL_ROLES_BY_DOMAIN: Readonly<
  Record<ProductDomainType, readonly ProductGlRole[]>
> = {
  DEPOSIT_WADIAH: [],
  CUSTODY_METAL: ["FEE_INCOME"],
  PROCUREMENT: [],
  TELLER_VAULT: [],
  MURABAHA: ["FEE_INCOME"],
  SALAM: [],
  INVESTMENT_POOL_SYIRKAH: [],
  MEMBER_SHARES: [],
} as const;

export const ALLOWED_PRODUCT_TRANSITIONS: Readonly<
  Record<ProductLifecycleStatus, readonly ProductLifecycleStatus[]>
> = {
  DRAFT: ["DRAFT", "ACTIVE", "ARCHIVED"],
  ACTIVE: ["ACTIVE", "DEPRECATED"],
  DEPRECATED: ["DEPRECATED", "ACTIVE", "ARCHIVED"],
  ARCHIVED: [],
} as const;

export function isAllowedProductTransition(
  from: ProductLifecycleStatus,
  to: ProductLifecycleStatus
): boolean {
  return ALLOWED_PRODUCT_TRANSITIONS[from].includes(to);
}
