// Client-safe: ZERO server-only imports.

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
  | "PENDING_DISTRIBUTIONS_COUNT"
  | "RECONCILIATION_HEALTH";

export interface AppTileDescriptor {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  readonly iconName: string;
  readonly category: AppCategory;
  readonly accentColor: string;
  readonly dynamicBadgeKey?: DynamicBadgeKey;
}

export type DemoActorId =
  | "maker_omar"
  | "checker_sarah"
  | "admin_root"
  | "teller_ali";

export type DemoActorRole = "MAKER" | "CHECKER" | "ADMIN" | "TELLER";

export type BusinessDayStatus = "OPEN" | "EOD_RUNNING";

export interface DemoActorDescriptor {
  readonly id: DemoActorId;
  readonly displayName: string;
  readonly role: DemoActorRole;
  readonly title: string;
}

export const DEMO_ACTOR_LIST: readonly DemoActorDescriptor[] = [
  {
    id: "maker_omar",
    displayName: "Omar Al-Mansoor",
    role: "MAKER",
    title: "Operations Maker",
  },
  {
    id: "checker_sarah",
    displayName: "Sarah Haddad",
    role: "CHECKER",
    title: "Credit & Ledger Checker",
  },
  {
    id: "admin_root",
    displayName: "Tariq Al-Khatib",
    role: "ADMIN",
    title: "System Administrator",
  },
  {
    id: "teller_ali",
    displayName: "Ali Rahman",
    role: "TELLER",
    title: "Branch Head Teller",
  },
] as const;

export interface DemoOfficeDescriptor {
  readonly id: string;
  readonly name: string;
  readonly region: string;
}

export const DEMO_OFFICE_LIST: readonly DemoOfficeDescriptor[] = [
  { id: "HO-001", name: "Head Office — Main Vault", region: "Central" },
  { id: "BR-002", name: "Trade Finance Branch", region: "Commercial District" },
  { id: "TR-003", name: "Treasury & Sukuk Desk", region: "Capital Markets" },
] as const;

export const APP_CATEGORY_META: Readonly<
  Record<AppCategory, { label: string; order: number }>
> = {
  CORE_LEDGER: { label: "Core Ledger", order: 1 },
  GOVERNANCE: { label: "Governance", order: 2 },
  OPERATIONS: { label: "Operations", order: 3 },
  ISLAMIC_FINANCING: { label: "Islamic Financing", order: 4 },
  TREASURY_EQUITY: { label: "Treasury & Equity", order: 5 },
} as const;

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
  readonly role: DemoActorRole;
  readonly officeId: string;
  readonly recentJournalCount: number;
  readonly pendingApprovalCount: number;
  readonly lastAuditSeq: number;
  readonly lastAuditHashPrefix: string;
}

export const APP_REGISTRY: readonly AppTileDescriptor[] = [
  {
    id: "system-foundation",
    title: "Core Control Center",
    subtitle: "Active epoch lifecycle, business date status, and Firebase runtime diagnostics",
    href: "/",
    iconName: "LayoutGrid",
    category: "CORE_LEDGER",
    accentColor: "emerald",
    dynamicBadgeKey: "RECONCILIATION_HEALTH",
  },
  {
    id: "ledger-coa",
    title: "Ledger & COA",
    subtitle:
      "70-account hierarchical chart of accounts, multi-asset journal engine, accounting rules, and mirror reversals",
    href: "/apps/ledger",
    iconName: "BookOpen",
    category: "CORE_LEDGER",
    accentColor: "emerald",
  },
  {
    id: "governance-cob",
    title: "Governance & COB",
    subtitle:
      "4-eyes Maker-Checker queue, SHA-256 audit hash-chain verifier, GL period closures, and Close-of-Business date runner",
    href: "/apps/governance",
    iconName: "ShieldCheck",
    category: "GOVERNANCE",
    accentColor: "emerald",
    dynamicBadgeKey: "PENDING_APPROVALS_COUNT",
  },
  {
    id: "product-gl-studio",
    title: "Product GL Studio",
    subtitle:
      "Dynamic product-to-GL role mappings, payment & charge override matrix, Shariah accounting regime locks, and live resolution simulator",
    href: "/apps/products",
    iconName: "Layers",
    category: "CORE_LEDGER",
    accentColor: "emerald",
  },
  {
    id: "parties-offices",
    title: "Parties & Offices",
    subtitle:
      "Dot-encoded multi-branch hierarchy, client KYC lifecycle, 4-eyes supplier verification, and single-obligor exposure controls",
    href: "/apps/parties",
    iconName: "Building2",
    category: "OPERATIONS",
    accentColor: "emerald",
  },
  {
    id: "procurement-inventory",
    title: "Procurement & Inventory",
    subtitle:
      "Verified supplier purchase orders, 4-leg goods receipt & inspection, bank-owned Qabd inventory lots, and AP settlement",
    href: "/apps/procurement",
    iconName: "Store",
    category: "OPERATIONS",
    accentColor: "emerald",
    dynamicBadgeKey: "OPEN_POS_COUNT",
  },
  {
    id: "deposits-teller",
    title: "Deposits & Teller",
    subtitle:
      "Multi-asset Wadiah USD deposits, physical Gold Custody, partial/full earmarked holds, vault funding, and teller shift reconciliation",
    href: "/apps/deposits",
    iconName: "Vault",
    category: "OPERATIONS",
    accentColor: "emerald",
    dynamicBadgeKey: "OPEN_TELLER_SHIFTS_COUNT",
  },
  {
    id: "contracts-financing",
    title: "Contracts (Murabaha & Salam)",
    subtitle:
      "Shariah-compliant Murabaha cost-plus financing, verified bank-owned inventory Qabd lock, exact BigInt schedules, and Salam forward contracts",
    href: "/apps/contracts",
    iconName: "Scale",
    category: "ISLAMIC_FINANCING",
    accentColor: "emerald",
    dynamicBadgeKey: "ACTIVE_MURABAHA_COUNT",
  },
  // @SLOT:APP_REGISTRY
];
