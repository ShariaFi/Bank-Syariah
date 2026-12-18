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

export type OfficeScopeMode =
  | "EXACT_OFFICE"
  | "OFFICE_SUBTREE"
  | "INSTITUTION_WIDE";

export interface ExposureOfficeScope {
  mode: OfficeScopeMode;
  officeId?: string;
}

export interface OfficeDoc {
  officeId: string;
  numericId: number;
  code: string;
  name: string;
  parentOfficeId: string | null;
  hierarchy: string;
  depth: number;
  openingDate: string;
  status: OfficeStatus;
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
  allowedCommodityCategories: string[];
  verifiedByUserId: string | null;
  verifiedAtUtc: string | null;
  verificationNotes: string | null;
}

export interface PartyDoc {
  partyId: string;
  officeId: string;
  officeHierarchy: string;
  partyType: PartyType;
  legalName: string;
  taxOrIdRef: string;
  solvencyStatus: SolvencyStatus;
  kycStatus: PartyKycStatus;
  singleObligorOverrideLimitMinor: string | null;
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
  murabahaPrincipalMinor: bigint;
  murabahaDeferredMarginMinor: bigint;
  tawidhReceivableMinor: bigint;
  salamAdvanceMinor: bigint;
  totalActiveExposureMinor: bigint;
  proposedAdditionalMinor: bigint;
  projectedTotalExposureMinor: bigint;
  effectiveLimitMinor: bigint;
  remainingHeadroomMinor: bigint;
  isLimitExceeded: boolean;
  activeMurabahaCount: number;
  activeSalamCount: number;
  activeDepositCount: number;
}

export interface CreateOfficeInput {
  officeId: string;
  name: string;
  parentOfficeId: string | null;
  openingDate: string;
  singleObligorLimitMinor: string;
}

export interface CreatePartyInput {
  partyId?: string;
  officeId: string;
  partyType: Exclude<PartyType, "SUPPLIER">;
  legalName: string;
  taxOrIdRef: string;
  solvencyStatus?: SolvencyStatus;
  singleObligorOverrideLimitMinor?: string | null;
  activateImmediately?: boolean;
}

export interface TransitionPartyStatusInput {
  partyId: string;
  targetStatus: PartyKycStatus;
  reason: string;
  solvencyStatus?: SolvencyStatus;
  transferToOfficeId?: string;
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
  requireFourEyes?: boolean;
  expectedVersion?: number;
}

export const ALLOWED_PARTY_TRANSITIONS: Readonly<
  Record<PartyKycStatus, readonly PartyKycStatus[]>
> = {
  PENDING: ["ACTIVE", "CLOSED", "BLACKLISTED"],
  ACTIVE: ["ON_HOLD", "CLOSED", "BLACKLISTED"],
  ON_HOLD: ["ACTIVE", "CLOSED", "BLACKLISTED"],
  CLOSED: ["ACTIVE"],
  BLACKLISTED: [],
};

export const ALLOWED_SUPPLIER_VERIFICATION_TRANSITIONS: Readonly<
  Record<SupplierVerificationStatus, readonly SupplierVerificationStatus[]>
> = {
  UNVERIFIED: ["VERIFIED", "BLACKLISTED"],
  VERIFIED: ["SUSPENDED", "BLACKLISTED"],
  SUSPENDED: ["VERIFIED", "BLACKLISTED"],
  BLACKLISTED: [],
};
