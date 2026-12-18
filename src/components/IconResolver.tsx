"use client";

import {
  Activity,
  ArrowLeftRight,
  Banknote,
  BookOpen,
  Building2,
  Calculator,
  CheckCircle2,
  ClipboardCheck,
  Coins,
  FileSpreadsheet,
  FolderKanban,
  Landmark,
  Layers,
  LayoutGrid,
  Scale,
  ShieldCheck,
  Store,
  Users,
  Vault,
  Wallet,
  type LucideIcon,
} from "lucide-react";

const ICON_MAP: Readonly<Record<string, LucideIcon>> = {
  Activity,
  ArrowLeftRight,
  Banknote,
  BookOpen,
  Building2,
  Calculator,
  CheckCircle2,
  ClipboardCheck,
  Coins,
  FileSpreadsheet,
  FolderKanban,
  Landmark,
  Layers,
  LayoutGrid,
  Scale,
  ShieldCheck,
  Store,
  Users,
  Vault,
  Wallet,
};

interface IconResolverProps {
  name: string;
  className?: string;
}

export function IconResolver({ name, className }: IconResolverProps) {
  const IconComponent = ICON_MAP[name] ?? LayoutGrid;
  return <IconComponent className={className} aria-hidden="true" />;
}
