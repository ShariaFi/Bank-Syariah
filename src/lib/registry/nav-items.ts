// Client-safe: ZERO server-only imports.

import type { AppCategory } from "./app-registry";

export interface NavItemDescriptor {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly iconName: string;
  readonly group: AppCategory;
  readonly order: number;
}

export const NAV_ITEMS: readonly NavItemDescriptor[] = [
  {
    id: "nav-app-launcher",
    label: "App Launcher",
    href: "/",
    iconName: "LayoutGrid",
    group: "CORE_LEDGER",
    order: 1,
  },
  {
    id: "nav-ledger-coa",
    label: "Ledger & COA",
    href: "/apps/ledger",
    iconName: "BookOpen",
    group: "CORE_LEDGER",
    order: 2,
  },
  {
    id: "nav-governance-cob",
    label: "Governance & COB",
    href: "/apps/governance",
    iconName: "ShieldCheck",
    group: "GOVERNANCE",
    order: 1,
  },
  {
    id: "nav-product-gl-studio",
    label: "Product GL Studio",
    href: "/apps/products",
    iconName: "Layers",
    group: "CORE_LEDGER",
    order: 3,
  },
  {
    id: "nav-parties-offices",
    label: "Parties & Offices",
    href: "/apps/parties",
    iconName: "Building2",
    group: "OPERATIONS",
    order: 1,
  },
  {
    id: "nav-procurement-inventory",
    label: "Procurement & Inventory",
    href: "/apps/procurement",
    iconName: "Store",
    group: "OPERATIONS",
    order: 2,
  },
  {
    id: "nav-deposits-teller",
    label: "Deposits & Teller",
    href: "/apps/deposits",
    iconName: "Vault",
    group: "OPERATIONS",
    order: 3,
  },
  {
    id: "nav-contracts-financing",
    label: "Contracts (Murabaha & Salam)",
    href: "/apps/contracts",
    iconName: "Scale",
    group: "ISLAMIC_FINANCING",
    order: 1,
  },
  // @SLOT:NAV_ITEMS
];
