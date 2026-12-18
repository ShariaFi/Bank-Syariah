import "server-only";
import type {
  AccountingRegime,
  AssetCode,
  ChargeOverrideCode,
  PaymentChannelCode,
  ProductDomainType,
  ProductGlRole,
} from "./types";

export interface ProductSeedDefinition {
  readonly productCode: string;
  readonly displayName: string;
  readonly domainType: ProductDomainType;
  readonly primaryAsset: AssetCode;
  readonly supportedAssets: readonly AssetCode[];
  readonly accountingRegime: AccountingRegime;
  readonly roleBindings: Readonly<Partial<Record<ProductGlRole, string>>>;
  readonly paymentTypeOverrides: Readonly<
    Partial<Record<PaymentChannelCode, string>>
  >;
  readonly chargeOverrides: Readonly<
    Partial<Record<ChargeOverrideCode, string>>
  >;
}

/**
 * Canonical 8-Product Seed Matrix (LOCKED V3 Baseline — Spec 04 Section 1.5 + Addendum).
 * Zero omitted products, roles, paymentTypeOverrides, or chargeOverrides.
 */
export const PRODUCT_GL_SEED: readonly ProductSeedDefinition[] = [
  {
    productCode: "WAD-USD-01",
    displayName: "Wadiah Demand Deposit (USD)",
    domainType: "DEPOSIT_WADIAH",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "CASH_BASED",
    roleBindings: {
      FUND_SOURCE: "1110",
      TELLER_CASH: "1120",
      DEPOSIT_CONTROL: "2110",
      HOLD_ESCROW: "2130",
      FEE_INCOME: "4210",
    },
    paymentTypeOverrides: {},
    chargeOverrides: {},
  },
  {
    productCode: "GLD-CUST-01",
    displayName: "Precious Metals Gold Custody (GOLD_G)",
    domainType: "CUSTODY_METAL",
    primaryAsset: "GOLD_G",
    supportedAssets: ["GOLD_G"],
    accountingRegime: "CASH_BASED",
    roleBindings: {
      VAULT_BULLION: "1110",
      CUSTODY_LIABILITY: "2120",
      HOLD_ESCROW: "2130",
      OPENING_CONTRA: "1930",
    },
    paymentTypeOverrides: {},
    chargeOverrides: {},
  },
  {
    productCode: "PROC-STD",
    displayName: "Standard Physical Trade Procurement",
    domainType: "PROCUREMENT",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "ACCRUAL_PERIODIC",
    roleBindings: {
      FUND_SOURCE: "1110",
      INVENTORY_ASSET: "1410",
      GOODS_IN_TRANSIT: "1430",
      SUPPLIER_PAYABLE: "2210",
    },
    paymentTypeOverrides: {
      WIRE: "1140",
    },
    chargeOverrides: {},
  },
  {
    productCode: "TELLER-OPS-01",
    displayName: "Branch Vault & Teller Operations",
    domainType: "TELLER_VAULT",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "CASH_BASED",
    roleBindings: {
      VAULT_CASH: "1110",
      TELLER_CASH: "1120",
      CASH_VARIANCE: "5210",
      CAPITAL_FUNDING_CONTRA: "3220",
    },
    paymentTypeOverrides: {},
    chargeOverrides: {},
  },
  {
    productCode: "MRB-RETAIL-01",
    displayName: "Retail Murabaha Cost-Plus Financing",
    domainType: "MURABAHA",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "ACCRUAL_PERIODIC",
    roleBindings: {
      FUND_SOURCE: "1110",
      INVENTORY_ASSET: "1410",
      RECEIVABLE_CONTROL: "1210",
      DEFERRED_MARGIN_RECV: "1215",
      OVERDUE_RECEIVABLE: "1230",
      TAWIDH_RECEIVABLE: "1240",
      UNEARNED_MARGIN: "2310",
      OVERPAYMENT_SUSPENSE: "2140",
      RECOGNIZED_MARGIN_INCOME: "4110",
      LOSS_ALLOWANCE: "1310",
      PROVISION_EXPENSE: "5110",
      WRITE_OFF_EXPENSE: "5120",
      BAD_DEBT_RECOVERY: "4240",
      CHARITY_TAZIR_POOL: "2410",
      TAWIDH_RECOVERY_INCOME: "4230",
      FEE_INCOME: "4210",
    },
    paymentTypeOverrides: {
      WIRE: "1140",
      DEPOSIT_AUTO: "2110",
      TELLER: "1120",
    },
    chargeOverrides: {
      TAZIR: "2410",
      TAWIDH: "4230",
    },
  },
  {
    productCode: "SLM-AGRI-01",
    displayName: "Agricultural Salam Forward Financing",
    domainType: "SALAM",
    primaryAsset: "USD",
    supportedAssets: ["USD", "SPEC_UNIT"],
    accountingRegime: "ACCRUAL_PERIODIC",
    roleBindings: {
      FUND_SOURCE: "1110",
      SALAM_ADVANCE: "1220",
      SALAM_SPEC_CONTROL: "1225",
      SALAM_SPEC_MEMO: "9210",
      SALAM_INVENTORY: "1420",
      SALAM_TRADING_GAIN: "4120",
      OPERATING_LOSS_EXPENSE: "5230",
      MULTI_ASSET_BRIDGE: "1910",
    },
    paymentTypeOverrides: {
      WIRE: "1140",
      DEPOSIT_AUTO: "2110",
    },
    chargeOverrides: {},
  },
  {
    productCode: "DST-POOL-A",
    displayName: "Unrestricted Mudharabah Investment Pool A",
    domainType: "INVESTMENT_POOL_SYIRKAH",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "CASH_BASED",
    roleBindings: {
      FUND_SOURCE: "1110",
      TEMP_SYIRKAH_POOL: "3110",
      PROFIT_DIST_EXPENSE: "5220",
      DIST_CLEARING: "2230",
    },
    paymentTypeOverrides: {
      DEPOSIT_AUTO: "2110",
    },
    chargeOverrides: {},
  },
  {
    productCode: "EQ-SHARES-01",
    displayName: "Member Paid-In Share Equity",
    domainType: "MEMBER_SHARES",
    primaryAsset: "USD",
    supportedAssets: ["USD"],
    accountingRegime: "CASH_BASED",
    roleBindings: {
      FUND_SOURCE: "1110",
      EQUITY_PAID_IN: "3210",
      EQUITY_DIVIDEND_DEBIT: "3230",
      DIST_CLEARING: "2230",
    },
    paymentTypeOverrides: {
      DEPOSIT_AUTO: "2110",
    },
    chargeOverrides: {},
  },
] as const;

if (PRODUCT_GL_SEED.length !== 8) {
  throw new Error(
    `PRODUCT_GL_SEED integrity violation: expected 8 canonical products, got ${PRODUCT_GL_SEED.length}.`
  );
}
