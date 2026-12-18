# 08 — Murabaha Financing Engine: Origination, Repayment Waterfall, Accruals, PAR Provisioning & Overdue Governance (V3 Full-Depth Spec)

**Module Scope:** Complete Shariah-compliant Murabaha Sale-Based Financing Engine structured into three implementation tiers aligned with build prompts `08A`, `08B`, and `08C`:
- **PART A (`08A`):** Origination, Verified Bank-Owned Inventory Lock (`1410`/`1420`), Unified Exposure Guard, `ACCRUAL_UPFRONT` Rejection, and Exact `BigInt` Installment Schedule Generator.
- **PART B (`08B`):** Configurable Repayment Allocation Waterfall (Exact, Partial, Multi-Installment Lump Sum, and Overpayment Suspense `2140`), Early Settlement with Voluntary Rebate (`Ibra`), and Chronological LIFO Transaction Reversal.
- **PART C (`08C`):** COB Periodic Margin Accruals (`2310 -> 4110`), Arrears/PAR Aging Buckets, Incremental Contra-Asset Provisioning (`1310`/`5110`), Zero-Riba Rescheduling, Write-Off & Post-Write-Off Recovery (`5120`/`4240`), and Segregated Overdue `Ta'zir` (`2410`) vs `Ta'widh` (`4230`) Gate.

**Domain Provenance:** Apache Fineract Module 06 (Loan & Progressive Loan Engine: Schedule Generation, Payment Allocation Waterfall, Backdated/LIFO Reversal, Rescheduling, Delinquency Buckets, Write-Off, and Periodic Accrual) refactored to AAOIFI FAS 2 / FAS 28 Murabaha accounting mechanics.
**Runtime Locks:** Next.js 15+ App Router (`import "server-only"` under `src/modules/contracts/**`), Firebase Admin SDK single-transaction 2-phase composition (no nested `runTransaction`), Zero-Float `bigint` minor units (`USD` scale 2: `100n = $1.00`; inventory `qtyMinor` scale 3: `1000n = 1.000 unit`), Dynamic Product-to-GL Resolution via `MRB-RETAIL-01`.

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Canonical Enums & Configuration Types

```ts
// src/modules/contracts/murabaha-types.ts
import "server-only";

export type MurabahaProductCode = "MRB-RETAIL-01";
export type MurabahaPaymentType = "VAULT" | "WIRE" | "TELLER" | "DEPOSIT_AUTO";

export type MurabahaContractStatus =
  | "ACTIVE"
  | "CLOSED_PAID"
  | "CLOSED_EARLY_IBRA"
  | "WRITTEN_OFF"
  | "WRITTEN_OFF_RECOVERED";

export type MurabahaInstallmentStatus =
  | "SCHEDULED"
  | "PARTIALLY_PAID"
  | "OVERDUE"
  | "PAID"
  | "WAIVED_IBRA"
  | "WRITTEN_OFF"
  | "SUPERSEDED_RESCHEDULE";

export type MurabahaTxType =
  | "ORIGINATION"
  | "REPAYMENT"
  | "EARLY_SETTLEMENT_IBRA"
  | "ACCRUAL_MARGIN"
  | "OVERDUE_TAZIR"
  | "OVERDUE_TAWIDH"
  | "PROVISION_DELTA"
  | "RESCHEDULE"
  | "WRITE_OFF"
  | "WRITEOFF_RECOVERY"
  | "REVERSAL";

export type MurabahaAllocationSlot =
  | "TAWIDH_RECOVERY"
  | "OVERDUE_PRINCIPAL"
  | "OVERDUE_MARGIN"
  | "CURRENT_PRINCIPAL"
  | "CURRENT_MARGIN";

export type ParAgingBucket =
  | "CURRENT"      // 0 days past due (0% = 0 bps)
  | "PAR_1_30"     // 1 to 30 days past due (5% = 500 bps)
  | "PAR_31_60"    // 31 to 60 days past due (25% = 2500 bps)
  | "PAR_61_90"    // 61 to 90 days past due (50% = 5000 bps)
  | "PAR_90_PLUS"; // > 90 days past due (100% = 10000 bps)

export type OverduePolicyMode =
  | "TAZIR_CHARITY"
  | "TAWIDH_RECOVERY"
  | "NEUTRAL_COMPARISON";

export interface ParProvisionPolicy {
  readonly CURRENT: number;      // Default: 0 bps (0%)
  readonly PAR_1_30: number;     // Default: 500 bps (5%)
  readonly PAR_31_60: number;    // Default: 2500 bps (25%)
  readonly PAR_61_90: number;    // Default: 5000 bps (50%)
  readonly PAR_90_PLUS: number;  // Default: 10000 bps (100%)
}

export const DEFAULT_PAR_PROVISION_POLICY: ParProvisionPolicy = {
  CURRENT: 0,
  PAR_1_30: 500,
  PAR_31_60: 2500,
  PAR_61_90: 5000,
  PAR_90_PLUS: 10000,
};

export const DEFAULT_ALLOCATION_WATERFALL: readonly MurabahaAllocationSlot[] = [
  "TAWIDH_RECOVERY",
  "OVERDUE_PRINCIPAL",
  "OVERDUE_MARGIN",
  "CURRENT_PRINCIPAL",
  "CURRENT_MARGIN",
] as const;
```

### 1.2 Firestore Document Schemas & Serialization Rules

All `bigint` monetary and quantity fields are stored as canonical base-10 integer strings and parsed via `BigInt(...)` in server modules. Every external response passes through `serializeBigInts<T>(data)`.

```ts
// Collection: murabaha_contracts/{contractId}
export interface MurabahaContractDoc {
  contractId: string;
  contractNumber: string;              // Deterministic human-readable code, e.g. "MRB-2026-00001"
  officeId: string;
  partyId: string;                     // Must reference an ACTIVE party
  productCode: MurabahaProductCode;    // "MRB-RETAIL-01"
  assetCode: "USD";
  status: MurabahaContractStatus;
  skuId: string;                       // Verified bank-owned inventory SKU consumed at origination
  qtyMinor: string;                    // bigint string (scale 3)
  inventorySourceGlRole: "INVENTORY_ASSET" | "SALAM_INVENTORY"; // 1410 or 1420
  costPriceMinor: string;              // C: original principal cost (1210)
  marginMinor: string;                 // M: original agreed Murabaha profit (1215 / 2310)
  totalSalePriceMinor: string;         // S = C + M (immutable upper bound; zero compounding)
  installmentCount: number;            // Active schedule installment count
  originationBusinessDate: string;     // YYYY-MM-DD
  firstDueDate: string;                // YYYY-MM-DD
  maturityDate: string;                // YYYY-MM-DD (last active installment dueDate)
  // Running balance summary (all bigint strings)
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  outstandingPrincipalMinor: string;   // Invariant: costPriceMinor - paidPrincipalMinor - writtenOffPrincipalMinor
  accruedMarginMinor: string;          // Cumulative 2310 -> 4110 recognized margin
  unaccruedMarginMinor: string;        // Remaining 2310 unearned margin
  ibraRebateMinor: string;             // Cumulative voluntary Ibra rebate granted
  outstandingDeferredMarginMinor: string; // Remaining 1215 balance: marginMinor - paidMarginMinor - ibraRebateMinor - writtenOffMarginMinor
  outstandingTawidhMinor: string;      // Remaining 1240 Ta'widh actual-cost receivable
  overpaymentSuspenseMinor: string;    // Unapplied excess credit held in 2140
  // Risk, PAR & Provisioning state
  daysPastDue: number;
  parBucket: ParAgingBucket;
  currentAllowanceMinor: string;       // Allocated contra-asset in 1310
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  recoveredPrincipalMinor: string;
  rescheduleCount: number;
  allocationWaterfall: MurabahaAllocationSlot[];
  originationJournalEntryId: string;
  closedBusinessDate: string | null;
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

// Collection: murabaha_installments/{contractId}__{seq}
export interface MurabahaInstallmentDoc {
  installmentId: string;               // "${contractId}__${String(seq).padStart(4, '0')}"
  contractId: string;
  officeId: string;
  seq: number;                         // 1-based monotonic sequence across reschedules
  scheduleVersion: number;             // 1 for initial schedule; incremented on each reschedule
  dueDate: string;                     // YYYY-MM-DD
  principalDueMinor: string;           // P_k
  marginDueMinor: string;              // M_k
  totalDueMinor: string;               // P_k + M_k
  paidPrincipalMinor: string;
  paidMarginMinor: string;
  waivedIbraMarginMinor: string;
  writtenOffPrincipalMinor: string;
  writtenOffMarginMinor: string;
  accruedMarginMinor: string;          // 0n or M_k once accrued via 2310 -> 4110
  accrualJournalEntryId: string | null;
  status: MurabahaInstallmentStatus;
  paidBusinessDate: string | null;
  version: number;
}

// Collection: murabaha_transactions/{txId}
export interface MurabahaTransactionDoc {
  txId: string;
  contractId: string;
  officeId: string;
  seqNo: number;                       // Strictly monotonic per-contract sequence (enforces LIFO reversal)
  txType: MurabahaTxType;
  businessDate: string;
  paymentType: MurabahaPaymentType | null;
  sourceAccountId: string | null;      // Deposit accountId when paymentType === "DEPOSIT_AUTO"
  tellerSessionId: string | null;      // Teller sessionId when paymentType === "TELLER"
  totalAmountMinor: string;
  principalPortionMinor: string;
  marginPortionMinor: string;
  tawidhPortionMinor: string;
  overpaymentSuspenseDeltaMinor: string; // Positive when booking to 2140
  ibraRebateMinor: string;
  installmentDeltas: Array<{
    installmentId: string;
    seq: number;
    principalDeltaMinor: string;
    marginDeltaMinor: string;
    previousStatus: MurabahaInstallmentStatus;
    newStatus: MurabahaInstallmentStatus;
  }>;
  journalEntryId: string;
  reversed: boolean;
  reversedByTxId: string | null;
  reversesTxId: string | null;         // Set when txType === "REVERSAL"
  note: string;
  createdByUserId: string;
  createdAt: string;
}

// Collection: murabaha_overdue_events/{eventId}
export interface MurabahaOverdueEventDoc {
  eventId: string;
  contractId: string;
  officeId: string;
  partyId: string;
  policyMode: OverduePolicyMode;
  amountMinor: string;
  solvencyVerified: boolean;
  partySolvencyStatusSnapshot: string;
  actualCostEvidenceRef: string | null;
  verifiedDirectCostMinor: string | null;
  simulationTag: "NON_SHARIAH_COMPARISON" | null;
  journalEntryId: string;
  businessDate: string;
  createdByUserId: string;
  createdAt: string;
}
```

### 1.3 Query Patterns (Zero Composite Indexes)

| Collection | Single-Field Query + In-Memory Filter/Sort | Purpose |
| :--- | :--- | :--- |
| `murabaha_contracts` | `.where("partyId", "==", ...)` + in-memory `status` filter | Unified Client Exposure aggregation across active contracts |
| `murabaha_contracts` | `.where("officeId", "==", ...)` + in-memory `status` / `parBucket` filter | Branch PAR portfolio reporting and COB batch sweeps |
| `murabaha_installments` | `.where("contractId", "==", ...)` + in-memory `.sort((a, b) => a.seq - b.seq)` | Deterministic waterfall allocation and schedule rendering |
| `murabaha_installments` | `.where("contractId", "==", ...)` + in-memory `status` filter & `dueDate` / `seq` sort | COB accrual sweep and oldest overdue installment lookup |
| `murabaha_transactions` | `.where("contractId", "==", ...)` + in-memory `.sort((a, b) => b.seqNo - a.seqNo)` | Chronological LIFO reversal guard and transaction ledger |

---

## 2. Complete State Transition Matrix

### 2.1 Murabaha Contract Lifecycle

```mermaid
stateDiagram-v2
    [*] --> ACTIVE : MURABAHA_CONTRACT:EXECUTE (Inventory 1410/1420 locked)
    ACTIVE --> ACTIVE : REPAY (partial/installment), ACCRUE_MARGIN, APPLY_OVERDUE, PROVISION_PAR, RESCHEDULE
    ACTIVE --> CLOSED_PAID : REPAY (outstandingPrincipal=0 && outstandingDeferredMargin=0 && outstandingTawidh=0)
    CLOSED_PAID --> ACTIVE : REVERSE_TX (LIFO reversal of closing repayment)
    ACTIVE --> CLOSED_EARLY_IBRA : EARLY_SETTLE (with voluntary Ibra rebate <= unaccruedMargin)
    ACTIVE --> WRITTEN_OFF : WRITE_OFF (consumes 1310 then 5120, cancels 2310/1215)
    WRITTEN_OFF --> WRITTEN_OFF : RECOVER_WRITEOFF (partial recovery < writtenOffPrincipal)
    WRITTEN_OFF --> WRITTEN_OFF_RECOVERED : RECOVER_WRITEOFF (cumulative recovery === writtenOffPrincipal)
    CLOSED_EARLY_IBRA --> [*]
    WRITTEN_OFF_RECOVERED --> [*]
```

| Current Status | Command | Guard Conditions | Next Status | Error Code on Violation |
| :--- | :--- | :--- | :--- | :--- |
| `(none)` | `MURABAHA_CONTRACT:EXECUTE` | `party.status === "ACTIVE"`; owned inventory `>= qtyMinor`; unified exposure within limit; accounting rule !== `ACCRUAL_UPFRONT` (unless neutral mode); Maker-Checker if `totalSalePriceMinor >= 2500000n` | `ACTIVE` | `422 MURABAHA_INSUFFICIENT_OWNED_INVENTORY`, `422 PARTY_EXPOSURE_LIMIT_EXCEEDED`, `422 SHARIAH_ACCRUAL_UPFRONT_FORBIDDEN` |
| `ACTIVE` | `MURABAHA_CONTRACT:REPAY` | `amountMinor > 0n`; sub-ledger funds valid (`DEPOSIT_AUTO` or `TELLER`) | `ACTIVE` or `CLOSED_PAID` | `400 INVALID_AMOUNT`, `422 DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE` |
| `ACTIVE` | `MURABAHA_CONTRACT:EARLY_SETTLE` | `0n <= ibraRebateMinor <= contract.unaccruedMarginMinor`; exact net payoff paid | `CLOSED_EARLY_IBRA` | `422 IBRA_EXCEEDS_UNACCRUED_MARGIN` |
| `ACTIVE` / `CLOSED_PAID` | `MURABAHA_CONTRACT:REVERSE_TX` | Target `txId` MUST be the highest `seqNo` non-reversed financial tx (`REPAYMENT` or `EARLY_SETTLEMENT_IBRA`) on the contract | `ACTIVE` | `409 REVERSAL_LIFO_VIOLATION`, `409 TX_ALREADY_REVERSED`, `422 CANNOT_REVERSE_ORIGINATION` |
| `ACTIVE` | `MURABAHA_CONTRACT:ACCRUE_MARGIN` | Product rule `=== "ACCRUAL_PERIODIC"`; unaccrued installments with `dueDate <= businessDate` (or `accrueNextUnaccrued === true`) | `ACTIVE` | `422 ACCRUAL_MODE_NOT_PERIODIC` |
| `ACTIVE` | `MURABAHA_CONTRACT:PROVISION_PAR` | Recomputes `daysPastDue` and `parBucket`; posts delta if `targetAllowance !== currentAllowance` | `ACTIVE` | `409 CONTRACT_NOT_ACTIVE` |
| `ACTIVE` | `MURABAHA_CONTRACT:RESCHEDULE` | `newInstallmentCount >= 1`; `newFirstDueDate >= ctx.businessDate`; strictly zero increase in remaining principal or margin | `ACTIVE` (`rescheduleCount + 1`) | `422 RESCHEDULE_PRICE_INCREASE_FORBIDDEN` |
| `ACTIVE` | `MURABAHA_CONTRACT:WRITE_OFF` | `outstandingPrincipalMinor > 0n`; Maker-Checker gated | `WRITTEN_OFF` | `409 CONTRACT_NOT_ACTIVE`, `422 NOTHING_TO_WRITE_OFF` |
| `WRITTEN_OFF` | `MURABAHA_CONTRACT:RECOVER_WRITEOFF` | `0n < amountMinor <= writtenOffPrincipalMinor - recoveredPrincipalMinor` | `WRITTEN_OFF` or `WRITTEN_OFF_RECOVERED` | `422 RECOVERY_EXCEEDS_WRITTEN_OFF_PRINCIPAL`, `409 CONTRACT_NOT_WRITTEN_OFF` |
| `ACTIVE` | `MURABAHA_CONTRACT:APPLY_OVERDUE` | `TAZIR_CHARITY`: `solvencyVerified === true && party.solvencyStatus !== "INSOLVENT_DISTRESSED"`; `TAWIDH_RECOVERY`: `actualCostEvidenceRef` non-empty and `amount <= verifiedDirectCostMinor` | `ACTIVE` | `422 TAZIR_SOLVENCY_GATE_FAILED`, `422 TAWIDH_EVIDENCE_OR_CAP_FAILED`, `422 NEUTRAL_MODE_DISABLED` |
| `CLOSED_EARLY_IBRA` / `WRITTEN_OFF_RECOVERED` | Any mutating command | Terminal state (except LIFO reversal of `EARLY_SETTLEMENT_IBRA` if permitted before GL closure) | N/A | `409 CONTRACT_ALREADY_TERMINAL` |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode (Parts A, B & C)

---

### PART A — Origination, Verified Inventory Lock & Exact `BigInt` Schedule Generator (`Prompt 08A`)

#### Algorithm 8A.1: Execute Murabaha Contract (`MURABAHA_CONTRACT:EXECUTE`)

Enforces four non-negotiable server invariants inside a single Firestore transaction before committing any receivable or inventory write:
1. **Verified Bank-Owned Inventory Gate:** Calls `prepareConsumeOwnedInventoryTx(tx, ctx, { lotId: cmd.lotId, qtyMinor: cmd.qtyMinor })` in Phase 1; rejects with `422 MURABAHA_INSUFFICIENT_OWNED_INVENTORY` if unowned or insufficient.
2. **Shariah Accounting Rule Guard:** Rejects `ACCRUAL_UPFRONT` with `422 SHARIAH_ACCRUAL_UPFRONT_FORBIDDEN` unless `ctx.allowNeutralComparisonMode === true`.
3. **Unified Client Exposure Guard:** Sums `outstandingPrincipalMinor` across all `ACTIVE` Murabaha contracts (and active Salam advances) for `partyId` and verifies `currentExposure + costPriceMinor + marginMinor <= party.creditLimitMinor`.
4. **Zero Day-0 Income Recognition:** Credits `UNEARNED_MARGIN (2310)` for `100%` of `marginMinor` on origination; `RECOGNIZED_MARGIN_INCOME (4110)` is NEVER credited at Day 0.

```ts
// File: src/modules/contracts/murabaha-origination.ts
async function executeMurabahaContract(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    officeId: string;
    partyId: string;
    lotId: string;                  // Deterministic inventory_lots/{officeId}__{warehouseId}__{sku}__{batchId}
    skuId: string;
    qtyMinor: bigint;               // scale 3 (1000n = 1.000 unit)
    marginMinor: bigint;            // USD scale 2 (agreed fixed markup >= 0n)
    installmentCount: number;       // integer >= 1, <= 360
    firstDueDate: string;           // YYYY-MM-DD, strictly > ctx.businessDate
    allocationWaterfall?: MurabahaAllocationSlot[];
    idempotencyKey: string;
  }
): Promise<{
  contractId: string;
  costPriceMinor: bigint;
  marginMinor: bigint;
  totalSalePriceMinor: bigint;
  journalEntryId: string;
  installmentCount: number;
}> {
  // Phase 1: Input & structural validation
  if (cmd.qtyMinor <= 0n) {
    throw new BankingError("INVALID_QUANTITY", 400, "qtyMinor must be strictly positive.");
  }
  if (cmd.marginMinor < 0n) {
    throw new BankingError("INVALID_MARGIN", 400, "Murabaha marginMinor cannot be negative.");
  }
  if (!Number.isInteger(cmd.installmentCount) || cmd.installmentCount < 1 || cmd.installmentCount > 360) {
    throw new BankingError("INVALID_INSTALLMENT_COUNT", 400, "installmentCount must be an integer between 1 and 360.");
  }
  if (cmd.firstDueDate <= ctx.businessDate) {
    throw new BankingError("INVALID_FIRST_DUE_DATE", 400, "firstDueDate must be strictly after origination businessDate.");
  }

  // Validate custom waterfall never injects Ta'zir into bank income
  const waterfall = cmd.allocationWaterfall ?? [...DEFAULT_ALLOCATION_WATERFALL];
  const allowedSlots = new Set<string>(DEFAULT_ALLOCATION_WATERFALL);
  for (const slot of waterfall) {
    if (!allowedSlots.has(slot)) {
      throw new BankingError("INVALID_WATERFALL_SLOT", 400, `Unsupported or forbidden allocation slot: ${slot}`);
    }
  }

  // Phase 1 Reads: Party, Product GL Mapping, Active Contracts (Exposure), and Owned Inventory Lock
  const partyRef = epochColFromCtx(db, ctx, "parties").doc(cmd.partyId);
  const activeContractsQuery = epochColFromCtx(db, ctx, "murabaha_contracts")
    .where("partyId", "==", cmd.partyId);

  const [partySnap, productMap, activeContractsSnap, invOp] = await Promise.all([
    tx.get(partyRef),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
    tx.get(activeContractsQuery),
    prepareConsumeOwnedInventoryTx(tx, ctx, {
      lotId: cmd.lotId,
      qtyMinor: cmd.qtyMinor,
    }),
  ]);

  if (!partySnap.exists) {
    throw new BankingError("PARTY_NOT_FOUND", 404, `Party ${cmd.partyId} not found.`);
  }
  const party = partySnap.data() as PartyDoc;
  if (party.status !== "ACTIVE") {
    throw new BankingError("PARTY_NOT_ACTIVE", 422, `Party ${cmd.partyId} is ${party.status}.`);
  }

  // Hard Shariah Rule: Forbid ACCRUAL_UPFRONT
  if (productMap.accountingRegime === "ACCRUAL_UPFRONT" && !ctx.allowNeutralComparisonMode) {
    throw new BankingError("SHARIAH_ACCRUAL_UPFRONT_FORBIDDEN", 422, "ACCRUAL_UPFRONT day-0 profit recognition is prohibited on MRB-RETAIL-01."
    );
  }

  const costPriceMinor = invOp.costMinor; // C: exact weighted-average / FIFO owned cost from inventory module
  const marginMinor = cmd.marginMinor;    // M: fixed agreed markup
  const totalSalePriceMinor = costPriceMinor + marginMinor; // S = C + M

  // Unified Client Exposure Check (active contracts filtered in memory; zero composite indexes)
  let existingExposure = 0n;
  for (const doc of activeContractsSnap.docs) {
    const c = doc.data() as MurabahaContractDoc;
    if (c.status !== "ACTIVE") continue;
    existingExposure += BigInt(c.outstandingPrincipalMinor) + BigInt(c.outstandingDeferredMarginMinor);
  }
  const creditLimitMinor = BigInt(party.creditLimitMinor);
  if (existingExposure + totalSalePriceMinor > creditLimitMinor) {
    throw new BankingError("PARTY_EXPOSURE_LIMIT_EXCEEDED", 422, `Proposed exposure (${existingExposure + totalSalePriceMinor}) exceeds party credit limit (${creditLimitMinor}).`
    );
  }

  // Generate exact zero-drift BigInt installment schedule
  const contractId = generateDeterministicId("mrb", cmd.idempotencyKey);
  const installments = generateMurabahaSchedule({
    contractId,
    officeId: cmd.officeId,
    costPriceMinor,
    marginMinor,
    installmentCount: cmd.installmentCount,
    firstDueDate: cmd.firstDueDate,
    startSeq: 1,
    scheduleVersion: 1,
  });
  const maturityDate = installments[installments.length - 1].dueDate;

  // Build balanced 4-leg origination journal entry (omitting margin legs cleanly if marginMinor === 0n)
  const inventoryGlCode =
    invOp.sourceGlRole === "SALAM_INVENTORY"
      ? productMap.roleBindings.SALAM_INVENTORY   // 1420
      : productMap.roleBindings.INVENTORY_ASSET;  // 1410

  const legs: JournalLegInput[] = [
    { glCode: productMap.roleBindings.RECEIVABLE_CONTROL, assetCode: "USD", side: "DEBIT", amountMinor: costPriceMinor },  // 1210
    { glCode: inventoryGlCode, assetCode: "USD", side: "CREDIT", amountMinor: costPriceMinor },                            // 1410 or 1420
  ];
  if (marginMinor > 0n) {
    legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "DEBIT", amountMinor: marginMinor }); // 1215
    legs.push({ glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "CREDIT", amountMinor: marginMinor });     // 2310
  }

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: cmd.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Murabaha origination ${contractId} (SKU=${cmd.skuId}, C=${costPriceMinor}, M=${marginMinor})`,
    sourceModule: "murabaha",
    sourceEntityId: contractId,
    legs,
  });

  // Phase 3: Atomic writes (Inventory consumption + GL Entry + Contract + Schedule + Origination Tx)
  invOp.commit(tx);
  preparedJe.commit(tx);

  const contractDoc: MurabahaContractDoc = {
    contractId,
    contractNumber: `MRB-${ctx.businessDate.slice(0, 4)}-${contractId.slice(-6).toUpperCase()}`,
    officeId: cmd.officeId,
    partyId: cmd.partyId,
    productCode: "MRB-RETAIL-01",
    assetCode: "USD",
    status: "ACTIVE",
    skuId: cmd.skuId,
    qtyMinor: cmd.qtyMinor.toString(),
    inventorySourceGlRole: invOp.sourceGlRole,
    costPriceMinor: costPriceMinor.toString(),
    marginMinor: marginMinor.toString(),
    totalSalePriceMinor: totalSalePriceMinor.toString(),
    installmentCount: cmd.installmentCount,
    originationBusinessDate: ctx.businessDate,
    firstDueDate: cmd.firstDueDate,
    maturityDate,
    paidPrincipalMinor: "0",
    paidMarginMinor: "0",
    outstandingPrincipalMinor: costPriceMinor.toString(),
    accruedMarginMinor: "0",
    unaccruedMarginMinor: marginMinor.toString(),
    ibraRebateMinor: "0",
    outstandingDeferredMarginMinor: marginMinor.toString(),
    outstandingTawidhMinor: "0",
    overpaymentSuspenseMinor: "0",
    daysPastDue: 0,
    parBucket: "CURRENT",
    currentAllowanceMinor: "0",
    writtenOffPrincipalMinor: "0",
    writtenOffMarginMinor: "0",
    recoveredPrincipalMinor: "0",
    rescheduleCount: 0,
    allocationWaterfall: waterfall,
    originationJournalEntryId: preparedJe.entryId,
    closedBusinessDate: null,
    version: 1,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
    updatedAt: ctx.nowIso,
  };
  tx.set(epochColFromCtx(db, ctx, "murabaha_contracts").doc(contractId), contractDoc);

  for (const inst of installments) {
    tx.set(epochColFromCtx(db, ctx, "murabaha_installments").doc(inst.installmentId), inst);
  }

  const origTxId = generateDeterministicId("mtx", `${contractId}:ORIG`);
  tx.set(epochColFromCtx(db, ctx, "murabaha_transactions").doc(origTxId), {
    txId: origTxId,
    contractId,
    officeId: cmd.officeId,
    seqNo: 1,
    txType: "ORIGINATION",
    businessDate: ctx.businessDate,
    paymentType: null,
    sourceAccountId: null,
    tellerSessionId: null,
    totalAmountMinor: totalSalePriceMinor.toString(),
    principalPortionMinor: costPriceMinor.toString(),
    marginPortionMinor: marginMinor.toString(),
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: `Origination for SKU ${cmd.skuId}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies MurabahaTransactionDoc);

  return {
    contractId,
    costPriceMinor,
    marginMinor,
    totalSalePriceMinor,
    journalEntryId: preparedJe.entryId,
    installmentCount: cmd.installmentCount,
  };
}
```

#### Algorithm 8A.2: Deterministic `BigInt` Installment Schedule Generator (Zero Drift + Month-End Clamping)

Uses Euclidean integer division (`/` and `%`) on `bigint` so `sum(principalDueMinor) === costPriceMinor` and `sum(marginDueMinor) === marginMinor` identically, absorbing any positive remainder into the final installment (`k === N`), matching Fineract Module 06's final-installment rounding-absorption invariant without floating point.

```ts
function addMonthsClamped(isoDate: string, monthsToAdd: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const totalMonths = (y * 12 + (m - 1)) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = totalMonths % 12; // 0..11
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  const mm = String(targetMonthIndex + 1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${targetYear}-${mm}-${dd}`;
}

export function generateMurabahaSchedule(params: {
  contractId: string;
  officeId: string;
  costPriceMinor: bigint;
  marginMinor: bigint;
  installmentCount: number;
  firstDueDate: string;
  startSeq: number;
  scheduleVersion: number;
}): MurabahaInstallmentDoc[] {
  const N = BigInt(params.installmentCount);
  const basePrincipal = params.costPriceMinor / N;
  const remPrincipal = params.costPriceMinor % N;
  const baseMargin = params.marginMinor / N;
  const remMargin = params.marginMinor % N;

  const schedule: MurabahaInstallmentDoc[] = [];
  let verifyPrincipal = 0n;
  let verifyMargin = 0n;

  for (let i = 0; i < params.installmentCount; i++) {
    const isLast = i === params.installmentCount - 1;
    const seq = params.startSeq + i;
    const pDue = isLast ? basePrincipal + remPrincipal : basePrincipal;
    const mDue = isLast ? baseMargin + remMargin : baseMargin;
    verifyPrincipal += pDue;
    verifyMargin += mDue;

    schedule.push({
      installmentId: `${params.contractId}__${String(seq).padStart(4, "0")}`,
      contractId: params.contractId,
      officeId: params.officeId,
      seq,
      scheduleVersion: params.scheduleVersion,
      dueDate: addMonthsClamped(params.firstDueDate, i),
      principalDueMinor: pDue.toString(),
      marginDueMinor: mDue.toString(),
      totalDueMinor: (pDue + mDue).toString(),
      paidPrincipalMinor: "0",
      paidMarginMinor: "0",
      waivedIbraMarginMinor: "0",
      writtenOffPrincipalMinor: "0",
      writtenOffMarginMinor: "0",
      accruedMarginMinor: "0",
      accrualJournalEntryId: null,
      status: "SCHEDULED",
      paidBusinessDate: null,
      version: 1,
    });
  }

  // Loop invariant assertion: exact zero-drift conservation
  if (verifyPrincipal !== params.costPriceMinor || verifyMargin !== params.marginMinor) {
    throw new BankingError("SCHEDULE_CONSERVATION_ERROR", 500, "Generated schedule failed exact BigInt sum invariant.");
  }
  return schedule;
}
```

---

### PART B — Repayment Allocation Waterfall, Overpayment Suspense (`2140`), Early Settlement (`Ibra`) & LIFO Reversal (`Prompt 08B`)

#### Algorithm 8B.1: Repayment Allocation Waterfall (`MURABAHA_CONTRACT:REPAY`)

Executes the configurable priority waterfall (`TAWIDH_RECOVERY -> OVERDUE_PRINCIPAL -> OVERDUE_MARGIN -> CURRENT_PRINCIPAL -> CURRENT_MARGIN`), cleanly handling:
1. Exact single-installment repayment;
2. Partial repayment (`status: PARTIALLY_PAID`, preserving maturity date);
3. Multi-installment lump sum cascading chronologically across installments until `remaining === 0n`;
4. Overpayment above total remaining contract balance routed into `OVERPAYMENT_SUSPENSE (2140)` so receivables (`1210`, `1215`, `1240`) NEVER go negative.

```ts
// File: src/modules/contracts/murabaha-repayment.ts
async function executeMurabahaRepayment(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    amountMinor: bigint;
    paymentType: MurabahaPaymentType;
    sourceAccountId?: string; // Required if paymentType === "DEPOSIT_AUTO"
    tellerSessionId?: string; // Required if paymentType === "TELLER"
    note: string;
    idempotencyKey: string;
  }
): Promise<{
  txId: string;
  journalEntryId: string;
  allocatedPrincipalMinor: bigint;
  allocatedMarginMinor: bigint;
  allocatedTawidhMinor: bigint;
  overpaymentSuspenseMinor: bigint;
  contractStatus: MurabahaContractStatus;
}> {
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Repayment amountMinor must be strictly positive.");
  }

  // Phase 1: Read contract, installments, transactions, and product GL mapping (zero composite indexes)
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap, txsSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments")
        .where("contractId", "==", cmd.contractId)
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions")
        .where("contractId", "==", cmd.contractId)
    ),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Cannot repay contract in status ${contract.status}.`);
  }

  const sortedTxs = txsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const nextSeqNo = sortedTxs.length === 0 ? 1 : sortedTxs[0].seqNo + 1;

  const sortedInstDocs = [...instSnap.docs].sort(
    (a, b) => (a.data() as MurabahaInstallmentDoc).seq - (b.data() as MurabahaInstallmentDoc).seq
  );

  // Working copy of active (non-superseded, non-paid) installments in seq ASC order
  interface WorkingInst {
    ref: FirebaseFirestore.DocumentReference;
    doc: MurabahaInstallmentDoc;
    remPrincipal: bigint;
    remMargin: bigint;
    deltaPrincipal: bigint;
    deltaMargin: bigint;
    isOverdue: boolean;
  }

  const working: WorkingInst[] = [];
  for (const d of sortedInstDocs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    if (inst.status === "SUPERSEDED_RESCHEDULE" || inst.status === "PAID" || inst.status === "WAIVED_IBRA" || inst.status === "WRITTEN_OFF") {
      continue;
    }
    const remP = BigInt(inst.principalDueMinor) - BigInt(inst.paidPrincipalMinor) - BigInt(inst.writtenOffPrincipalMinor);
    const remM = BigInt(inst.marginDueMinor) - BigInt(inst.paidMarginMinor) - BigInt(inst.waivedIbraMarginMinor) - BigInt(inst.writtenOffMarginMinor);
    working.push({
      ref: d.ref,
      doc: inst,
      remPrincipal: remP,
      remMargin: remM,
      deltaPrincipal: 0n,
      deltaMargin: 0n,
      isOverdue: inst.dueDate < ctx.businessDate,
    });
  }

  // Phase 2: Execute deterministic allocation waterfall
  let remaining = cmd.amountMinor;
  let allocTawidh = 0n;
  let allocPrincipal = 0n;
  let allocMargin = 0n;
  let remTawidhBalance = BigInt(contract.outstandingTawidhMinor);

  for (const slot of contract.allocationWaterfall) {
    if (remaining === 0n) break;

    if (slot === "TAWIDH_RECOVERY" && remTawidhBalance > 0n) {
      const take = remaining < remTawidhBalance ? remaining : remTawidhBalance;
      allocTawidh += take;
      remTawidhBalance -= take;
      remaining -= take;
    } else if (slot === "OVERDUE_PRINCIPAL") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (!w.isOverdue || w.remPrincipal === 0n) continue;
        const take = remaining < w.remPrincipal ? remaining : w.remPrincipal;
        w.deltaPrincipal += take;
        w.remPrincipal -= take;
        allocPrincipal += take;
        remaining -= take;
      }
    } else if (slot === "OVERDUE_MARGIN") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (!w.isOverdue || w.remMargin === 0n) continue;
        const take = remaining < w.remMargin ? remaining : w.remMargin;
        w.deltaMargin += take;
        w.remMargin -= take;
        allocMargin += take;
        remaining -= take;
      }
    } else if (slot === "CURRENT_PRINCIPAL") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (w.isOverdue || w.remPrincipal === 0n) continue;
        const take = remaining < w.remPrincipal ? remaining : w.remPrincipal;
        w.deltaPrincipal += take;
        w.remPrincipal -= take;
        allocPrincipal += take;
        remaining -= take;
      }
    } else if (slot === "CURRENT_MARGIN") {
      for (const w of working) {
        if (remaining === 0n) break;
        if (w.isOverdue || w.remMargin === 0n) continue;
        const take = remaining < w.remMargin ? remaining : w.remMargin;
        w.deltaMargin += take;
        w.remMargin -= take;
        allocMargin += take;
        remaining -= take;
      }
    }
  }

  // Any leftover amount strictly goes to OVERPAYMENT_SUSPENSE (2140), never negative receivables
  const overpaymentDelta = remaining;

  // Conservation invariant check
  if (allocTawidh + allocPrincipal + allocMargin + overpaymentDelta !== cmd.amountMinor) {
    throw new BankingError("WATERFALL_CONSERVATION_ERROR", 500, "Allocated portions do not sum to repayment amount.");
  }

  // Resolve payment-type debit GL code
  const fundSourceGl = resolveFundSourceGl(productMap, cmd.paymentType); // 1110, 1140, 1120, or 2110

  // Construct balanced GL legs (strictly omitting 0n legs)
  const legs: JournalLegInput[] = [
    { glCode: fundSourceGl, assetCode: "USD", side: "DEBIT", amountMinor: cmd.amountMinor },
  ];
  if (allocPrincipal > 0n) {
    legs.push({ glCode: productMap.roleBindings.RECEIVABLE_CONTROL, assetCode: "USD", side: "CREDIT", amountMinor: allocPrincipal }); // 1210
  }
  if (allocMargin > 0n) {
    legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "CREDIT", amountMinor: allocMargin }); // 1215
  }
  if (allocTawidh > 0n) {
    legs.push({ glCode: productMap.roleBindings.TAWIDH_RECEIVABLE, assetCode: "USD", side: "CREDIT", amountMinor: allocTawidh }); // 1240
  }
  if (overpaymentDelta > 0n) {
    legs.push({ glCode: productMap.roleBindings.OVERPAYMENT_SUSPENSE, assetCode: "USD", side: "CREDIT", amountMinor: overpaymentDelta }); // 2140
  }
  // If product accounting mode is CASH_BASED, recognize margin immediately upon collection
  let cashBasedAccrualDelta = 0n;
  if (productMap.accountingRegime === "CASH_BASED" && allocMargin > 0n) {
    const unaccruedAvail = BigInt(contract.unaccruedMarginMinor);
    cashBasedAccrualDelta = allocMargin < unaccruedAvail ? allocMargin : unaccruedAvail;
    if (cashBasedAccrualDelta > 0n) {
      legs.push({ glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "DEBIT", amountMinor: cashBasedAccrualDelta });          // 2310
      legs.push({ glCode: productMap.roleBindings.RECOGNIZED_MARGIN_INCOME, assetCode: "USD", side: "CREDIT", amountMinor: cashBasedAccrualDelta }); // 4110
    }
  }

  const txId = generateDeterministicId("mtx", cmd.idempotencyKey);
  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Murabaha repayment ${contract.contractNumber} (P=${allocPrincipal}, M=${allocMargin}, W=${allocTawidh}, Susp=${overpaymentDelta})`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs,
  });

  // Mandatory 2-phase sub-ledger sync for DEPOSIT_AUTO or TELLER
  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null = null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  if (cmd.paymentType === "DEPOSIT_AUTO") {
    if (!cmd.sourceAccountId) {
      throw new BankingError("DEPOSIT_ACCOUNT_REQUIRED", 400, "DEPOSIT_AUTO repayment requires sourceAccountId.");
    }
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: cmd.sourceAccountId,
      amountMinor: cmd.amountMinor,
      expectedAssetCode: "USD",
      referenceId: txId,
      note: `Murabaha repayment ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  } else if (cmd.paymentType === "TELLER") {
    if (!cmd.tellerSessionId) {
      throw new BankingError("TELLER_SESSION_REQUIRED", 400, "TELLER repayment requires tellerSessionId.");
    }
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: cmd.tellerSessionId,
      deltaMinor: cmd.amountMinor, // Positive CASH_IN into teller drawer
      referenceId: txId,
      note: `Murabaha repayment ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  }

  // Compute updated contract totals & installment deltas
  const nextOutPrincipal = BigInt(contract.outstandingPrincipalMinor) - allocPrincipal;
  const nextOutMargin = BigInt(contract.outstandingDeferredMarginMinor) - allocMargin;
  const nextOutTawidh = remTawidhBalance;
  const nextSuspense = BigInt(contract.overpaymentSuspenseMinor) + overpaymentDelta;
  const isFullyPaid = nextOutPrincipal === 0n && nextOutMargin === 0n && nextOutTawidh === 0n;
  const nextStatus: MurabahaContractStatus = isFullyPaid ? "CLOSED_PAID" : "ACTIVE";

  const installmentDeltas: MurabahaTransactionDoc["installmentDeltas"] = [];
  for (const w of working) {
    if (w.deltaPrincipal === 0n && w.deltaMargin === 0n) continue;
    const newInstStatus: MurabahaInstallmentStatus =
      w.remPrincipal === 0n && w.remMargin === 0n ? "PAID" : "PARTIALLY_PAID";
    installmentDeltas.push({
      installmentId: w.doc.installmentId,
      seq: w.doc.seq,
      principalDeltaMinor: w.deltaPrincipal.toString(),
      marginDeltaMinor: w.deltaMargin.toString(),
      previousStatus: w.doc.status,
      newStatus: newInstStatus,
    });
  }

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  if (depositOp) depositOp.commit(tx);
  if (tellerOp) tellerOp.commit(tx);

  for (const w of working) {
    if (w.deltaPrincipal === 0n && w.deltaMargin === 0n) continue;
    const newInstStatus: MurabahaInstallmentStatus =
      w.remPrincipal === 0n && w.remMargin === 0n ? "PAID" : "PARTIALLY_PAID";
    tx.update(w.ref, {
      paidPrincipalMinor: (BigInt(w.doc.paidPrincipalMinor) + w.deltaPrincipal).toString(),
      paidMarginMinor: (BigInt(w.doc.paidMarginMinor) + w.deltaMargin).toString(),
      status: newInstStatus,
      paidBusinessDate: newInstStatus === "PAID" ? ctx.businessDate : w.doc.paidBusinessDate,
      version: w.doc.version + 1,
    });
  }

  tx.update(contractRef, {
    status: nextStatus,
    paidPrincipalMinor: (BigInt(contract.paidPrincipalMinor) + allocPrincipal).toString(),
    paidMarginMinor: (BigInt(contract.paidMarginMinor) + allocMargin).toString(),
    outstandingPrincipalMinor: nextOutPrincipal.toString(),
    outstandingDeferredMarginMinor: nextOutMargin.toString(),
    accruedMarginMinor: (BigInt(contract.accruedMarginMinor) + cashBasedAccrualDelta).toString(),
    unaccruedMarginMinor: (BigInt(contract.unaccruedMarginMinor) - cashBasedAccrualDelta).toString(),
    outstandingTawidhMinor: nextOutTawidh.toString(),
    overpaymentSuspenseMinor: nextSuspense.toString(),
    closedBusinessDate: isFullyPaid ? ctx.businessDate : null,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  tx.set(epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId), {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "REPAYMENT",
    businessDate: ctx.businessDate,
    paymentType: cmd.paymentType,
    sourceAccountId: cmd.sourceAccountId ?? null,
    tellerSessionId: cmd.tellerSessionId ?? null,
    totalAmountMinor: cmd.amountMinor.toString(),
    principalPortionMinor: allocPrincipal.toString(),
    marginPortionMinor: allocMargin.toString(),
    tawidhPortionMinor: allocTawidh.toString(),
    overpaymentSuspenseDeltaMinor: overpaymentDelta.toString(),
    ibraRebateMinor: "0",
    installmentDeltas,
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: cmd.note,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies MurabahaTransactionDoc);

  return {
    txId,
    journalEntryId: preparedJe.entryId,
    allocatedPrincipalMinor: allocPrincipal,
    allocatedMarginMinor: allocMargin,
    allocatedTawidhMinor: allocTawidh,
    overpaymentSuspenseMinor: overpaymentDelta,
    contractStatus: nextStatus,
  };
}
```

#### Algorithm 8B.2: Early Settlement & Voluntary Rebate (`Ibra`) (`MURABAHA_CONTRACT:EARLY_SETTLE`)

Under AAOIFI Shariah Standard No. 8 (Murabaha), the bank may grant a voluntary discretionary rebate (`Ibra`) up to the remaining unaccrued unearned margin (`0n <= ibraRebateMinor <= unaccruedMarginMinor`). The rebated unearned margin is cancelled (`DR 2310 / CR 1215`), any non-rebated unaccrued margin is recognized on settlement (`DR 2310 / CR 4110`), and the net cash payoff clears `1210`, remaining `1215`, and any unpaid `1240`.

```ts
async function executeEarlySettlementIbra(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    ibraRebateMinor: bigint;
    paymentType: MurabahaPaymentType;
    sourceAccountId?: string;
    tellerSessionId?: string;
    note: string;
    idempotencyKey: string;
  }
): Promise<{
  txId: string;
  journalEntryId: string;
  netPayoffMinor: bigint;
  ibraRebateMinor: bigint;
  recognizedFinalMarginMinor: bigint;
}> {
  if (cmd.ibraRebateMinor < 0n) {
    throw new BankingError("INVALID_IBRA_REBATE", 400, "ibraRebateMinor cannot be negative.");
  }

  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap, txsSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments")
        .where("contractId", "==", cmd.contractId)
    ),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions")
        .where("contractId", "==", cmd.contractId)
    ),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Cannot early-settle contract in status ${contract.status}.`);
  }

  const remPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const remDeferredMargin = BigInt(contract.outstandingDeferredMarginMinor);
  const unaccruedMargin = BigInt(contract.unaccruedMarginMinor);
  const remTawidh = BigInt(contract.outstandingTawidhMinor);

  if (cmd.ibraRebateMinor > unaccruedMargin) {
    throw new BankingError("IBRA_EXCEEDS_UNACCRUED_MARGIN", 422, `Voluntary Ibra rebate (${cmd.ibraRebateMinor}) exceeds remaining unaccrued margin (${unaccruedMargin}).`
    );
  }

  const netMarginPayable = remDeferredMargin - cmd.ibraRebateMinor;
  const nonRebatedUnaccruedMargin = unaccruedMargin - cmd.ibraRebateMinor;
  const netPayoffMinor = remPrincipal + netMarginPayable + remTawidh;
  const fundSourceGl = resolveFundSourceGl(productMap, cmd.paymentType);

  // Build balanced multi-leg early settlement journal entry
  const legs: JournalLegInput[] = [];
  if (cmd.ibraRebateMinor > 0n) {
    // Cancel rebated unearned margin against deferred margin receivable
    legs.push({ glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "DEBIT", amountMinor: cmd.ibraRebateMinor });       // 2310
    legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "CREDIT", amountMinor: cmd.ibraRebateMinor }); // 1215
  }
  if (nonRebatedUnaccruedMargin > 0n) {
    // Recognize remaining non-rebated unearned margin upon full contract settlement
    legs.push({ glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "DEBIT", amountMinor: nonRebatedUnaccruedMargin });           // 2310
    legs.push({ glCode: productMap.roleBindings.RECOGNIZED_MARGIN_INCOME, assetCode: "USD", side: "CREDIT", amountMinor: nonRebatedUnaccruedMargin }); // 4110
  }
  if (netPayoffMinor > 0n) {
    legs.push({ glCode: fundSourceGl, assetCode: "USD", side: "DEBIT", amountMinor: netPayoffMinor });
    if (remPrincipal > 0n) {
      legs.push({ glCode: productMap.roleBindings.RECEIVABLE_CONTROL, assetCode: "USD", side: "CREDIT", amountMinor: remPrincipal }); // 1210
    }
    if (netMarginPayable > 0n) {
      legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "CREDIT", amountMinor: netMarginPayable }); // 1215
    }
    if (remTawidh > 0n) {
      legs.push({ glCode: productMap.roleBindings.TAWIDH_RECEIVABLE, assetCode: "USD", side: "CREDIT", amountMinor: remTawidh }); // 1240
    }
  }

  const txId = generateDeterministicId("mtx", cmd.idempotencyKey);
  const sortedTxs = txsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const nextSeqNo = sortedTxs.length === 0 ? 1 : sortedTxs[0].seqNo + 1;

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Early settlement (Ibra=${cmd.ibraRebateMinor}, NetPayoff=${netPayoffMinor}) on ${contract.contractNumber}`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs,
  });

  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null = null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  if (netPayoffMinor > 0n && cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: cmd.sourceAccountId!,
      amountMinor: netPayoffMinor,
      expectedAssetCode: "USD",
      referenceId: txId,
      note: `Early settlement ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  } else if (netPayoffMinor > 0n && cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: cmd.tellerSessionId!,
      deltaMinor: netPayoffMinor,
      referenceId: txId,
      note: `Early settlement ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  }

  // Distribute Ibra rebate backward from final installment to earliest unaccrued installment
  let ibraToAllocate = cmd.ibraRebateMinor;
  const openInsts = instSnap.docs
    .map((d) => ({ ref: d.ref, doc: d.data() as MurabahaInstallmentDoc }))
    .filter((x) => x.doc.status !== "PAID" && x.doc.status !== "SUPERSEDED_RESCHEDULE")
    .sort((a, b) => a.doc.seq - b.doc.seq);

  const instUpdates: Array<{ ref: FirebaseFirestore.DocumentReference; patch: Record<string, unknown> }> = [];
  for (let i = openInsts.length - 1; i >= 0; i--) {
    const { ref, doc } = openInsts[i];
    const remP = BigInt(doc.principalDueMinor) - BigInt(doc.paidPrincipalMinor);
    const remM = BigInt(doc.marginDueMinor) - BigInt(doc.paidMarginMinor);
    const instUnaccrued = BigInt(doc.marginDueMinor) - BigInt(doc.accruedMarginMinor);
    const maxIbraForInst = remM < instUnaccrued ? remM : instUnaccrued;
    const ibraHere = ibraToAllocate < maxIbraForInst ? ibraToAllocate : maxIbraForInst;
    ibraToAllocate -= ibraHere;
    const marginPaidHere = remM - ibraHere;

    instUpdates.push({
      ref,
      patch: {
        paidPrincipalMinor: (BigInt(doc.paidPrincipalMinor) + remP).toString(),
        paidMarginMinor: (BigInt(doc.paidMarginMinor) + marginPaidHere).toString(),
        waivedIbraMarginMinor: (BigInt(doc.waivedIbraMarginMinor) + ibraHere).toString(),
        status: ibraHere > 0n ? "WAIVED_IBRA" : "PAID",
        paidBusinessDate: ctx.businessDate,
        version: doc.version + 1,
      },
    });
  }

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  if (depositOp) depositOp.commit(tx);
  if (tellerOp) tellerOp.commit(tx);
  for (const u of instUpdates) {
    tx.update(u.ref, u.patch);
  }
  tx.update(contractRef, {
    status: "CLOSED_EARLY_IBRA",
    paidPrincipalMinor: (BigInt(contract.paidPrincipalMinor) + remPrincipal).toString(),
    paidMarginMinor: (BigInt(contract.paidMarginMinor) + netMarginPayable).toString(),
    outstandingPrincipalMinor: "0",
    outstandingDeferredMarginMinor: "0",
    accruedMarginMinor: (BigInt(contract.accruedMarginMinor) + nonRebatedUnaccruedMargin).toString(),
    unaccruedMarginMinor: "0",
    ibraRebateMinor: (BigInt(contract.ibraRebateMinor) + cmd.ibraRebateMinor).toString(),
    outstandingTawidhMinor: "0",
    closedBusinessDate: ctx.businessDate,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  tx.set(epochColFromCtx(db, ctx, "murabaha_transactions").doc(txId), {
    txId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: nextSeqNo,
    txType: "EARLY_SETTLEMENT_IBRA",
    businessDate: ctx.businessDate,
    paymentType: cmd.paymentType,
    sourceAccountId: cmd.sourceAccountId ?? null,
    tellerSessionId: cmd.tellerSessionId ?? null,
    totalAmountMinor: netPayoffMinor.toString(),
    principalPortionMinor: remPrincipal.toString(),
    marginPortionMinor: netMarginPayable.toString(),
    tawidhPortionMinor: remTawidh.toString(),
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: cmd.ibraRebateMinor.toString(),
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: cmd.note,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies MurabahaTransactionDoc);

  return {
    txId,
    journalEntryId: preparedJe.entryId,
    netPayoffMinor,
    ibraRebateMinor: cmd.ibraRebateMinor,
    recognizedFinalMarginMinor: nonRebatedUnaccruedMargin,
  };
}
```

#### Algorithm 8B.3: Chronological LIFO Transaction Reversal / Undo (`MURABAHA_CONTRACT:REVERSE_TX`)

Enforces strict Last-In-First-Out (LIFO) reversal ordering on `REPAYMENT` transactions, restores exact per-installment `paidPrincipalMinor`, `paidMarginMinor`, `status`, and `overpaymentSuspenseMinor`, reopens `CLOSED_PAID -> ACTIVE`, performs inverse sub-ledger sync, and posts a linked Mirror Reversal journal entry.

```ts
async function executeReverseMurabahaTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    targetTxId: string;
    reason: string;
    idempotencyKey: string;
  }
): Promise<{ reversalTxId: string; mirrorJournalEntryId: string; contractStatus: MurabahaContractStatus }> {
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const targetTxRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(cmd.targetTxId);

  const [contractSnap, targetTxSnap, recentTxsSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(targetTxRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_transactions")
        .where("contractId", "==", cmd.contractId)
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  if (!targetTxSnap.exists) {
    throw new BankingError("TX_NOT_FOUND", 404, `Transaction ${cmd.targetTxId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  const targetTx = targetTxSnap.data() as MurabahaTransactionDoc;

  if (targetTx.contractId !== contract.contractId) {
    throw new BankingError("TX_CONTRACT_MISMATCH", 400, "Target transaction does not belong to specified contract.");
  }
  if (targetTx.reversed) {
    throw new BankingError("TX_ALREADY_REVERSED", 409, `Transaction ${targetTx.txId} is already reversed.`);
  }
  if (targetTx.txType !== "REPAYMENT") {
    throw new BankingError("CANNOT_REVERSE_TX_TYPE", 422, `LIFO reversal only supports REPAYMENT transactions; got ${targetTx.txType}.`);
  }

  // Strict LIFO guard: targetTx MUST be the highest seqNo non-reversed REPAYMENT (sorted in memory)
  const allRecent = recentTxsSnap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => b.seqNo - a.seqNo);
  const highestSeqNo = allRecent.length > 0 ? allRecent[0].seqNo : targetTx.seqNo;
  const latestNonReversedRepayment = allRecent.find((t) => t.txType === "REPAYMENT" && !t.reversed);
  if (!latestNonReversedRepayment || latestNonReversedRepayment.txId !== targetTx.txId) {
    throw new BankingError("REVERSAL_LIFO_VIOLATION", 409, `Must reverse latest non-reversed repayment (${latestNonReversedRepayment?.txId}) before reversing ${targetTx.txId}.`
    );
  }

  // Read original journal entry and all affected installment docs in Phase 1
  const origJeRef = epochColFromCtx(db, ctx, "journal_entries").doc(targetTx.journalEntryId);
  const instRefs = targetTx.installmentDeltas.map((d) => epochColFromCtx(db, ctx, "murabaha_installments").doc(d.installmentId));
  const [origJeSnap, ...instSnaps] = await Promise.all([
    tx.get(origJeRef),
    ...instRefs.map((ref) => tx.get(ref)),
  ]);
  if (!origJeSnap.exists) {
    throw new BankingError("ORIGINAL_JE_MISSING", 500, `Original journal entry ${targetTx.journalEntryId} missing.`);
  }
  const origJe = origJeSnap.data() as JournalEntryDoc;

  // Build exact Mirror Reversal legs (swap DEBIT <-> CREDIT)
  const mirrorLegs: JournalLegInput[] = origJe.legs.map((leg) => ({
    glCode: leg.glCode,
    assetCode: leg.assetCode,
    side: leg.side === "DEBIT" ? "CREDIT" : "DEBIT",
    amountMinor: BigInt(leg.amountMinor),
  }));

  const reversalTxId = generateDeterministicId("mtx", cmd.idempotencyKey);
  const preparedMirrorJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Mirror Reversal of ${targetTx.txId} (${contract.contractNumber}): ${cmd.reason}`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    reversesTransactionId: origJe.entryId,
    legs: mirrorLegs,
  });

  // Inverse sub-ledger sync
  const totalAmt = BigInt(targetTx.totalAmountMinor);
  let depositOp: Awaited<ReturnType<typeof prepareCreditDepositTx>> | null = null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  if (targetTx.paymentType === "DEPOSIT_AUTO" && targetTx.sourceAccountId) {
    depositOp = await prepareCreditDepositTx(tx, ctx, {
      accountId: targetTx.sourceAccountId,
      amountMinor: totalAmt,
      expectedAssetCode: "USD",
      referenceId: reversalTxId,
      note: `Reversal of Murabaha repayment ${targetTx.txId}`,
      journalEntryId: preparedMirrorJe.entryId,
    });
  } else if (targetTx.paymentType === "TELLER" && targetTx.tellerSessionId) {
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: targetTx.tellerSessionId,
      deltaMinor: -totalAmt, // Cash paid back out of open teller drawer
      referenceId: reversalTxId,
      note: `Reversal of Murabaha repayment ${targetTx.txId}`,
      journalEntryId: preparedMirrorJe.entryId,
    });
  }

  // Phase 3: Atomic commit
  preparedMirrorJe.commit(tx);
  if (depositOp) depositOp.commit(tx);
  if (tellerOp) tellerOp.commit(tx);

  // Restore each affected installment
  for (let i = 0; i < targetTx.installmentDeltas.length; i++) {
    const delta = targetTx.installmentDeltas[i];
    const inst = instSnaps[i].data() as MurabahaInstallmentDoc;
    const restoredPaidP = BigInt(inst.paidPrincipalMinor) - BigInt(delta.principalDeltaMinor);
    const restoredPaidM = BigInt(inst.paidMarginMinor) - BigInt(delta.marginDeltaMinor);
    tx.update(instRefs[i], {
      paidPrincipalMinor: restoredPaidP.toString(),
      paidMarginMinor: restoredPaidM.toString(),
      status: delta.previousStatus,
      paidBusinessDate: null,
      version: inst.version + 1,
    });
  }

  const pPortion = BigInt(targetTx.principalPortionMinor);
  const mPortion = BigInt(targetTx.marginPortionMinor);
  const wPortion = BigInt(targetTx.tawidhPortionMinor);
  const suspDelta = BigInt(targetTx.overpaymentSuspenseDeltaMinor);

  tx.update(targetTxRef, {
    reversed: true,
    reversedByTxId: reversalTxId,
  });

  tx.update(contractRef, {
    status: "ACTIVE", // Reopens CLOSED_PAID -> ACTIVE automatically
    paidPrincipalMinor: (BigInt(contract.paidPrincipalMinor) - pPortion).toString(),
    paidMarginMinor: (BigInt(contract.paidMarginMinor) - mPortion).toString(),
    outstandingPrincipalMinor: (BigInt(contract.outstandingPrincipalMinor) + pPortion).toString(),
    outstandingDeferredMarginMinor: (BigInt(contract.outstandingDeferredMarginMinor) + mPortion).toString(),
    outstandingTawidhMinor: (BigInt(contract.outstandingTawidhMinor) + wPortion).toString(),
    overpaymentSuspenseMinor: (BigInt(contract.overpaymentSuspenseMinor) - suspDelta).toString(),
    closedBusinessDate: null,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  tx.set(epochColFromCtx(db, ctx, "murabaha_transactions").doc(reversalTxId), {
    txId: reversalTxId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    seqNo: highestSeqNo + 1,
    txType: "REVERSAL",
    businessDate: ctx.businessDate,
    paymentType: targetTx.paymentType,
    sourceAccountId: targetTx.sourceAccountId,
    tellerSessionId: targetTx.tellerSessionId,
    totalAmountMinor: targetTx.totalAmountMinor,
    principalPortionMinor: targetTx.principalPortionMinor,
    marginPortionMinor: targetTx.marginPortionMinor,
    tawidhPortionMinor: targetTx.tawidhPortionMinor,
    overpaymentSuspenseDeltaMinor: (-suspDelta).toString(),
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedMirrorJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: targetTx.txId,
    note: cmd.reason,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies MurabahaTransactionDoc);

  return {
    reversalTxId,
    mirrorJournalEntryId: preparedMirrorJe.entryId,
    contractStatus: "ACTIVE",
  };
}
```

---

### PART C — COB Periodic Accruals, PAR Provisioning, Zero-Riba Rescheduling, Write-Off/Recovery & Segregated `Ta'zir` Gate (`Prompt 08C`)

#### Algorithm 8C.1: COB Periodic Margin Accrual (`MURABAHA_CONTRACT:ACCRUE_MARGIN` & `runMurabahaAccruals`)

Invoked automatically by `BUSINESS_DATE:ADVANCE` COB orchestrator (per-contract independent transactions so one contract failure never blocks others) or manually with `accrueNextUnaccrued: true` for deterministic demonstrations.

```ts
// File: src/modules/contracts/murabaha-lifecycle-ops.ts
async function executeAccrueContractMarginTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    accrueNextUnaccrued?: boolean;
  }
): Promise<{ accruedInstallmentCount: number; totalAccruedMinor: bigint; journalEntryId: string | null }> {
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments")
        .where("contractId", "==", cmd.contractId)
    ),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    return { accruedInstallmentCount: 0, totalAccruedMinor: 0n, journalEntryId: null };
  }
  if (productMap.accountingRegime !== "ACCRUAL_PERIODIC") {
    throw new BankingError("ACCRUAL_MODE_NOT_PERIODIC", 422, "Periodic accrual requires ACCRUAL_PERIODIC product rule.");
  }

  const sortedInstDocs = [...instSnap.docs].sort(
    (a, b) => (a.data() as MurabahaInstallmentDoc).seq - (b.data() as MurabahaInstallmentDoc).seq
  );

  const eligible: Array<{ ref: FirebaseFirestore.DocumentReference; doc: MurabahaInstallmentDoc; delta: bigint }> = [];
  for (const d of sortedInstDocs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    if (inst.status === "SUPERSEDED_RESCHEDULE" || inst.status === "WAIVED_IBRA" || inst.status === "WRITTEN_OFF") {
      continue;
    }
    const unaccruedHere = BigInt(inst.marginDueMinor) - BigInt(inst.accruedMarginMinor);
    if (unaccruedHere <= 0n) continue;

    if (cmd.accrueNextUnaccrued) {
      eligible.push({ ref: d.ref, doc: inst, delta: unaccruedHere });
      break; // Deterministic single next unaccrued installment for manual demo trigger
    }
    if (inst.dueDate <= ctx.businessDate) {
      eligible.push({ ref: d.ref, doc: inst, delta: unaccruedHere });
    }
  }

  if (eligible.length === 0) {
    return { accruedInstallmentCount: 0, totalAccruedMinor: 0n, journalEntryId: null };
  }

  let totalAccrued = 0n;
  for (const e of eligible) totalAccrued += e.delta;

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? `mrb-accrual:${contract.contractId}:${ctx.businessDate}`,
    description: `Periodic Murabaha margin accrual ${contract.contractNumber} (seqs=${eligible.map((e) => e.doc.seq).join(",")})`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs: [
      { glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "DEBIT", amountMinor: totalAccrued },           // 2310
      { glCode: productMap.roleBindings.RECOGNIZED_MARGIN_INCOME, assetCode: "USD", side: "CREDIT", amountMinor: totalAccrued }, // 4110
    ],
  });

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  for (const e of eligible) {
    tx.update(e.ref, {
      accruedMarginMinor: e.doc.marginDueMinor,
      accrualJournalEntryId: preparedJe.entryId,
      version: e.doc.version + 1,
    });
  }
  tx.update(contractRef, {
    accruedMarginMinor: (BigInt(contract.accruedMarginMinor) + totalAccrued).toString(),
    unaccruedMarginMinor: (BigInt(contract.unaccruedMarginMinor) - totalAccrued).toString(),
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  return {
    accruedInstallmentCount: eligible.length,
    totalAccruedMinor: totalAccrued,
    journalEntryId: preparedJe.entryId,
  };
}
```

#### Algorithm 8C.2: Arrears Aging Bucket Engine & Incremental Contra-Asset Provisioning (`MURABAHA_CONTRACT:PROVISION_PAR`)

Computes exact `daysPastDue` from the oldest unpaid installment where `dueDate < ctx.businessDate`, classifies into `ParAgingBucket`, computes `targetAllowanceMinor = (outstandingPrincipalMinor * BigInt(rateBps)) / 10000n`, and posts ONLY the incremental delta (`delta > 0n`: `DR 5110 / CR 1310`; `delta < 0n`: `DR 1310 / CR 5110`).

```ts
function diffCalendarDays(earlierIso: string, laterIso: string): number {
  const t1 = Date.parse(`${earlierIso}T00:00:00Z`);
  const t2 = Date.parse(`${laterIso}T00:00:00Z`);
  return Math.max(0, Math.floor((t2 - t1) / 86_400_000));
}

function classifyParBucket(daysPastDue: number): ParAgingBucket {
  if (daysPastDue <= 0) return "CURRENT";
  if (daysPastDue <= 30) return "PAR_1_30";
  if (daysPastDue <= 60) return "PAR_31_60";
  if (daysPastDue <= 90) return "PAR_61_90";
  return "PAR_90_PLUS";
}

async function executeProvisionParTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    policy?: ParProvisionPolicy;
  }
): Promise<{
  daysPastDue: number;
  parBucket: ParAgingBucket;
  targetAllowanceMinor: bigint;
  deltaMinor: bigint;
  journalEntryId: string | null;
}> {
  const policy = cmd.policy ?? DEFAULT_PAR_PROVISION_POLICY;
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments")
        .where("contractId", "==", cmd.contractId)
    ),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Cannot run PAR provisioning on status ${contract.status}.`);
  }

  const sortedInstDocs = [...instSnap.docs].sort(
    (a, b) => (a.data() as MurabahaInstallmentDoc).seq - (b.data() as MurabahaInstallmentDoc).seq
  );

  let oldestOverdueDate: string | null = null;
  const newlyOverdueRefs: Array<{ ref: FirebaseFirestore.DocumentReference; version: number }> = [];
  for (const d of sortedInstDocs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    if (inst.status === "PAID" || inst.status === "WAIVED_IBRA" || inst.status === "WRITTEN_OFF" || inst.status === "SUPERSEDED_RESCHEDULE") {
      continue;
    }
    if (inst.dueDate < ctx.businessDate) {
      if (oldestOverdueDate === null || inst.dueDate < oldestOverdueDate) {
        oldestOverdueDate = inst.dueDate;
      }
      if (inst.status === "SCHEDULED") {
        newlyOverdueRefs.push({ ref: d.ref, version: inst.version });
      }
    }
  }

  const daysPastDue = oldestOverdueDate ? diffCalendarDays(oldestOverdueDate, ctx.businessDate) : 0;
  const parBucket = classifyParBucket(daysPastDue);
  const rateBps = BigInt(policy[parBucket]);
  const outPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const targetAllowanceMinor = (outPrincipal * rateBps) / 10000n;
  const currentAllowanceMinor = BigInt(contract.currentAllowanceMinor);
  const deltaMinor = targetAllowanceMinor - currentAllowanceMinor;

  let preparedJe: PreparedJournalEntry | null = null;
  if (deltaMinor > 0n) {
    preparedJe = await prepareJournalEntryTx(tx, ctx, {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: ctx.idempotencyKey ?? `mrb-par:${contract.contractId}:${ctx.businessDate}:inc`,
      description: `PAR Provision increase ${contract.contractNumber} (${parBucket}, DPD=${daysPastDue}, +${deltaMinor})`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs: [
        { glCode: productMap.roleBindings.PROVISION_EXPENSE, assetCode: "USD", side: "DEBIT", amountMinor: deltaMinor }, // 5110
        { glCode: productMap.roleBindings.LOSS_ALLOWANCE, assetCode: "USD", side: "CREDIT", amountMinor: deltaMinor },   // 1310
      ],
    });
  } else if (deltaMinor < 0n) {
    const releaseAmt = -deltaMinor;
    preparedJe = await prepareJournalEntryTx(tx, ctx, {
      officeId: contract.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: ctx.idempotencyKey ?? `mrb-par:${contract.contractId}:${ctx.businessDate}:rel`,
      description: `PAR Provision release ${contract.contractNumber} (${parBucket}, DPD=${daysPastDue}, -${releaseAmt})`,
      sourceModule: "murabaha",
      sourceEntityId: contract.contractId,
      legs: [
        { glCode: productMap.roleBindings.LOSS_ALLOWANCE, assetCode: "USD", side: "DEBIT", amountMinor: releaseAmt },     // 1310
        { glCode: productMap.roleBindings.PROVISION_EXPENSE, assetCode: "USD", side: "CREDIT", amountMinor: releaseAmt }, // 5110
      ],
    });
  }

  // Phase 3: Atomic commit
  if (preparedJe) preparedJe.commit(tx);
  for (const ov of newlyOverdueRefs) {
    tx.update(ov.ref, { status: "OVERDUE", version: ov.version + 1 });
  }
  tx.update(contractRef, {
    daysPastDue,
    parBucket,
    currentAllowanceMinor: targetAllowanceMinor.toString(),
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  return {
    daysPastDue,
    parBucket,
    targetAllowanceMinor,
    deltaMinor,
    journalEntryId: preparedJe ? preparedJe.entryId : null,
  };
}
```

#### Algorithm 8C.3: Zero-Riba Rescheduling (`MURABAHA_CONTRACT:RESCHEDULE`)

Restructures remaining unpaid principal and remaining unpaid margin across `newInstallmentCount` installments starting on `newFirstDueDate`. Strictly prohibits adding any new profit, interest, or compounding fee (`sum(newPrincipal) === oldRemainingPrincipal && sum(newMargin) === oldRemainingMargin`). Zero GL entry is emitted because total receivable (`1210`, `1215`) and unearned margin (`2310`) remain unchanged.

```ts
async function executeRescheduleMurabahaTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    newInstallmentCount: number;
    newFirstDueDate: string;
    reason: string;
  }
): Promise<{ contractId: string; newScheduleVersion: number; newMaturityDate: string }> {
  if (!Number.isInteger(cmd.newInstallmentCount) || cmd.newInstallmentCount < 1 || cmd.newInstallmentCount > 360) {
    throw new BankingError("INVALID_INSTALLMENT_COUNT", 400, "newInstallmentCount must be between 1 and 360.");
  }
  if (cmd.newFirstDueDate < ctx.businessDate) {
    throw new BankingError("INVALID_FIRST_DUE_DATE", 400, "newFirstDueDate cannot precede current businessDate.");
  }

  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap] = await Promise.all([
    tx.get(contractRef),
    tx.get(
      epochColFromCtx(db, ctx, "murabaha_installments")
        .where("contractId", "==", cmd.contractId)
    ),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Cannot reschedule contract in status ${contract.status}.`);
  }

  const sortedInstDocs = [...instSnap.docs].sort(
    (a, b) => (a.data() as MurabahaInstallmentDoc).seq - (b.data() as MurabahaInstallmentDoc).seq
  );

  let remPrincipal = 0n;
  let remMargin = 0n;
  let maxSeq = 0;
  const toSupersede: Array<{ ref: FirebaseFirestore.DocumentReference; version: number }> = [];

  for (const d of sortedInstDocs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    if (inst.seq > maxSeq) maxSeq = inst.seq;
    if (inst.status === "PAID" || inst.status === "WAIVED_IBRA" || inst.status === "SUPERSEDED_RESCHEDULE") {
      continue;
    }
    remPrincipal += BigInt(inst.principalDueMinor) - BigInt(inst.paidPrincipalMinor);
    remMargin += BigInt(inst.marginDueMinor) - BigInt(inst.paidMarginMinor);
    toSupersede.push({ ref: d.ref, version: inst.version });
  }

  // Hard Zero-Riba Invariant: remaining totals must match contract control balances exactly
  if (remPrincipal !== BigInt(contract.outstandingPrincipalMinor) || remMargin !== BigInt(contract.outstandingDeferredMarginMinor)) {
    throw new BankingError("RESCHEDULE_BALANCE_DIVERGENCE", 500, "Installment remaining totals diverged from contract control balance.");
  }
  if (remPrincipal === 0n && remMargin === 0n) {
    throw new BankingError("NOTHING_TO_RESCHEDULE", 422, "Contract has zero remaining balance to reschedule.");
  }

  const nextScheduleVersion = contract.rescheduleCount + 2;
  const newInsts = generateMurabahaSchedule({
    contractId: contract.contractId,
    officeId: contract.officeId,
    costPriceMinor: remPrincipal,
    marginMinor: remMargin,
    installmentCount: cmd.newInstallmentCount,
    firstDueDate: cmd.newFirstDueDate,
    startSeq: maxSeq + 1,
    scheduleVersion: nextScheduleVersion,
  });
  const newMaturityDate = newInsts[newInsts.length - 1].dueDate;

  // Phase 3: Atomic commit
  for (const s of toSupersede) {
    tx.update(s.ref, { status: "SUPERSEDED_RESCHEDULE", version: s.version + 1 });
  }
  for (const ni of newInsts) {
    tx.set(epochColFromCtx(db, ctx, "murabaha_installments").doc(ni.installmentId), ni);
  }
  tx.update(contractRef, {
    installmentCount: cmd.newInstallmentCount,
    maturityDate: newMaturityDate,
    rescheduleCount: contract.rescheduleCount + 1,
    daysPastDue: 0,
    parBucket: "CURRENT",
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  return { contractId: contract.contractId, newScheduleVersion: nextScheduleVersion, newMaturityDate };
}
```

#### Algorithm 8C.4: Write-Off (`MURABAHA_CONTRACT:WRITE_OFF`) & Post-Write-Off Recovery (`MURABAHA_CONTRACT:RECOVER_WRITEOFF`)

```ts
async function executeWriteOffMurabahaTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: { contractId: string; reason: string; idempotencyKey: string }
): Promise<{ journalEntryId: string; allowanceConsumedMinor: bigint; writeOffExpenseMinor: bigint; cancelledUnearnedMarginMinor: bigint }> {
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, instSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    tx.get(epochColFromCtx(db, ctx, "murabaha_installments").where("contractId", "==", cmd.contractId)),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);

  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Cannot write off contract in status ${contract.status}.`);
  }

  const remPrincipal = BigInt(contract.outstandingPrincipalMinor);
  const remDeferredMargin = BigInt(contract.outstandingDeferredMarginMinor);
  const unaccruedMargin = BigInt(contract.unaccruedMarginMinor);
  const accruedUnpaidMargin = remDeferredMargin - unaccruedMargin; // Margin previously recognized in 4110 but unpaid
  const currentAllowance = BigInt(contract.currentAllowanceMinor);

  if (remPrincipal <= 0n && remDeferredMargin <= 0n) {
    throw new BankingError("NOTHING_TO_WRITE_OFF", 422, "Contract has zero outstanding receivable balance.");
  }

  // Consume allocated LOSS_ALLOWANCE (1310) first; expense shortfall to WRITE_OFF_EXPENSE (5120)
  const allowanceConsumed = currentAllowance < remPrincipal ? currentAllowance : remPrincipal;
  const writeOffShortfall = remPrincipal - allowanceConsumed;
  const excessAllowanceToRelease = currentAllowance - allowanceConsumed;

  const legs: JournalLegInput[] = [];
  if (unaccruedMargin > 0n) {
    legs.push({ glCode: productMap.roleBindings.UNEARNED_MARGIN, assetCode: "USD", side: "DEBIT", amountMinor: unaccruedMargin });       // 2310
    legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "CREDIT", amountMinor: unaccruedMargin }); // 1215
  }
  if (accruedUnpaidMargin > 0n) {
    // Reverse unpaid accrued margin from recognized income so 1215 clears to exactly 0n
    legs.push({ glCode: productMap.roleBindings.RECOGNIZED_MARGIN_INCOME, assetCode: "USD", side: "DEBIT", amountMinor: accruedUnpaidMargin }); // 4110
    legs.push({ glCode: productMap.roleBindings.DEFERRED_MARGIN_RECV, assetCode: "USD", side: "CREDIT", amountMinor: accruedUnpaidMargin });    // 1215
  }
  if (remPrincipal > 0n) {
    if (allowanceConsumed > 0n) {
      legs.push({ glCode: productMap.roleBindings.LOSS_ALLOWANCE, assetCode: "USD", side: "DEBIT", amountMinor: allowanceConsumed });      // 1310
    }
    if (writeOffShortfall > 0n) {
      legs.push({ glCode: productMap.roleBindings.WRITE_OFF_EXPENSE, assetCode: "USD", side: "DEBIT", amountMinor: writeOffShortfall });   // 5120
    }
    legs.push({ glCode: productMap.roleBindings.RECEIVABLE_CONTROL, assetCode: "USD", side: "CREDIT", amountMinor: remPrincipal });        // 1210
  }
  if (excessAllowanceToRelease > 0n) {
    legs.push({ glCode: productMap.roleBindings.LOSS_ALLOWANCE, assetCode: "USD", side: "DEBIT", amountMinor: excessAllowanceToRelease });     // 1310
    legs.push({ glCode: productMap.roleBindings.PROVISION_EXPENSE, assetCode: "USD", side: "CREDIT", amountMinor: excessAllowanceToRelease }); // 5110
  }

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Write-off ${contract.contractNumber} (Principal=${remPrincipal}, Allow=${allowanceConsumed}, Exp=${writeOffShortfall}): ${cmd.reason}`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs,
  });

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  for (const d of instSnap.docs) {
    const inst = d.data() as MurabahaInstallmentDoc;
    if (inst.status === "PAID" || inst.status === "WAIVED_IBRA" || inst.status === "SUPERSEDED_RESCHEDULE") continue;
    const pRem = BigInt(inst.principalDueMinor) - BigInt(inst.paidPrincipalMinor);
    const mRem = BigInt(inst.marginDueMinor) - BigInt(inst.paidMarginMinor);
    tx.update(d.ref, {
      writtenOffPrincipalMinor: pRem.toString(),
      writtenOffMarginMinor: mRem.toString(),
      status: "WRITTEN_OFF",
      version: inst.version + 1,
    });
  }
  tx.update(contractRef, {
    status: "WRITTEN_OFF",
    outstandingPrincipalMinor: "0",
    outstandingDeferredMarginMinor: "0",
    unaccruedMarginMinor: "0",
    currentAllowanceMinor: "0",
    writtenOffPrincipalMinor: remPrincipal.toString(),
    writtenOffMarginMinor: remDeferredMargin.toString(),
    closedBusinessDate: ctx.businessDate,
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  return {
    journalEntryId: preparedJe.entryId,
    allowanceConsumedMinor: allowanceConsumed,
    writeOffExpenseMinor: writeOffShortfall,
    cancelledUnearnedMarginMinor: unaccruedMargin,
  };
}

async function executeRecoverWriteOffTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    recoveryAmountMinor: bigint;
    paymentType: MurabahaPaymentType;
    sourceAccountId?: string;
    tellerSessionId?: string;
    note: string;
    idempotencyKey: string;
  }
): Promise<{ journalEntryId: string; cumulativeRecoveredMinor: bigint; contractStatus: MurabahaContractStatus }> {
  if (cmd.recoveryAmountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "recoveryAmountMinor must be strictly positive.");
  }
  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);
  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "WRITTEN_OFF") {
    throw new BankingError("CONTRACT_NOT_WRITTEN_OFF", 409, `Recovery requires WRITTEN_OFF status; got ${contract.status}.`);
  }

  const maxRecoverable = BigInt(contract.writtenOffPrincipalMinor) - BigInt(contract.recoveredPrincipalMinor);
  if (cmd.recoveryAmountMinor > maxRecoverable) {
    throw new BankingError("RECOVERY_EXCEEDS_WRITTEN_OFF_PRINCIPAL", 422, `Recovery (${cmd.recoveryAmountMinor}) exceeds remaining written-off principal (${maxRecoverable}).`
    );
  }

  const fundSourceGl = resolveFundSourceGl(productMap, cmd.paymentType);
  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Post-write-off recovery ${contract.contractNumber}: ${cmd.note}`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs: [
      { glCode: fundSourceGl, assetCode: "USD", side: "DEBIT", amountMinor: cmd.recoveryAmountMinor },
      { glCode: productMap.roleBindings.BAD_DEBT_RECOVERY, assetCode: "USD", side: "CREDIT", amountMinor: cmd.recoveryAmountMinor }, // 4240
    ],
  });

  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null = null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  if (cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: cmd.sourceAccountId!,
      amountMinor: cmd.recoveryAmountMinor,
      expectedAssetCode: "USD",
      referenceId: cmd.idempotencyKey,
      note: `Write-off recovery ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  } else if (cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: cmd.tellerSessionId!,
      deltaMinor: cmd.recoveryAmountMinor,
      referenceId: cmd.idempotencyKey,
      note: `Write-off recovery ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  }

  const nextRecovered = BigInt(contract.recoveredPrincipalMinor) + cmd.recoveryAmountMinor;
  const nextStatus: MurabahaContractStatus =
    nextRecovered === BigInt(contract.writtenOffPrincipalMinor) ? "WRITTEN_OFF_RECOVERED" : "WRITTEN_OFF";

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  if (depositOp) depositOp.commit(tx);
  if (tellerOp) tellerOp.commit(tx);
  tx.update(contractRef, {
    status: nextStatus,
    recoveredPrincipalMinor: nextRecovered.toString(),
    version: contract.version + 1,
    updatedAt: ctx.nowIso,
  });

  return {
    journalEntryId: preparedJe.entryId,
    cumulativeRecoveredMinor: nextRecovered,
    contractStatus: nextStatus,
  };
}
```

#### Algorithm 8C.5: Segregated Overdue `Ta'zir` vs `Ta'widh` Gate (`MURABAHA_CONTRACT:APPLY_OVERDUE`)

```ts
async function executeApplyOverduePolicyTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    contractId: string;
    policyMode: OverduePolicyMode;
    amountMinor: bigint;
    paymentType: MurabahaPaymentType;
    sourceAccountId?: string;
    tellerSessionId?: string;
    solvencyVerified?: boolean;          // Mandatory true for TAZIR_CHARITY
    actualCostEvidenceRef?: string;      // Mandatory non-empty for TAWIDH_RECOVERY
    verifiedDirectCostMinor?: bigint;    // Mandatory >= amountMinor for TAWIDH_RECOVERY
    collectImmediately?: boolean;        // For TAWIDH_RECOVERY: true -> DR FUND_SOURCE, false -> DR 1240 receivable
    idempotencyKey: string;
  }
): Promise<{ eventId: string; journalEntryId: string; creditGlCode: string }> {
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Overdue amountMinor must be strictly positive.");
  }

  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(cmd.contractId);
  const [contractSnap, productMap] = await Promise.all([
    tx.get(contractRef),
    loadProductGlMappingTx(tx, ctx, "MRB-RETAIL-01"),
  ]);
  if (!contractSnap.exists) {
    throw new BankingError("CONTRACT_NOT_FOUND", 404, `Murabaha contract ${cmd.contractId} not found.`);
  }
  const contract = contractSnap.data() as MurabahaContractDoc;
  if (contract.status !== "ACTIVE") {
    throw new BankingError("CONTRACT_NOT_ACTIVE", 409, `Overdue charges require ACTIVE contract; got ${contract.status}.`);
  }

  const partySnap = await tx.get(epochColFromCtx(db, ctx, "parties").doc(contract.partyId));
  const party = partySnap.data() as PartyDoc;

  let debitGl: string;
  let creditGl: string;
  let simulationTag: "NON_SHARIAH_COMPARISON" | null = null;
  let tawidhReceivableDelta = 0n;
  let needsSubLedgerCollection = true;

  if (cmd.policyMode === "TAZIR_CHARITY") {
    // Hard Shariah Solvency Gate: NEVER levy Ta'zir on unverified or insolvent debtors; NEVER credit 4xxx income
    if (cmd.solvencyVerified !== true || party.solvencyStatus === "INSOLVENT_DISTRESSED") {
      throw new BankingError("TAZIR_SOLVENCY_GATE_FAILED", 422, "Ta'zir requires solvencyVerified === true and non-insolvent debtor status."
      );
    }
    debitGl = resolveFundSourceGl(productMap, cmd.paymentType);
    creditGl = productMap.roleBindings.CHARITY_TAZIR_POOL; // 2410 — strictly Liability / Charity Pool, NEVER 4xxx
  } else if (cmd.policyMode === "TAWIDH_RECOVERY") {
    if (!cmd.actualCostEvidenceRef || cmd.actualCostEvidenceRef.trim().length === 0) {
      throw new BankingError("TAWIDH_EVIDENCE_OR_CAP_FAILED", 422, "Ta'widh requires actualCostEvidenceRef.");
    }
    if (cmd.verifiedDirectCostMinor === undefined || cmd.amountMinor > cmd.verifiedDirectCostMinor) {
      throw new BankingError("TAWIDH_EVIDENCE_OR_CAP_FAILED", 422, "Ta'widh amount cannot exceed verifiedDirectCostMinor.");
    }
    creditGl = productMap.roleBindings.TAWIDH_RECOVERY_INCOME; // 4230
    if (cmd.collectImmediately === false) {
      debitGl = productMap.roleBindings.TAWIDH_RECEIVABLE; // 1240
      tawidhReceivableDelta = cmd.amountMinor;
      needsSubLedgerCollection = false;
    } else {
      debitGl = resolveFundSourceGl(productMap, cmd.paymentType);
    }
  } else {
    // NEUTRAL_COMPARISON
    if (!ctx.allowNeutralComparisonMode) {
      throw new BankingError("NEUTRAL_MODE_DISABLED", 422, "NEUTRAL_COMPARISON mode is disabled in Shariah-compliant operation.");
    }
    debitGl = resolveFundSourceGl(productMap, cmd.paymentType);
    creditGl = (await resolveProductGl(tx, ctx, contract.productCode, "FEE_INCOME", { chargeCode: "NEUTRAL_FEE" })).glCode; // Dynamic role binding -> 4210 in MRB-RETAIL-01
    simulationTag = "NON_SHARIAH_COMPARISON";
  }

  const eventId = generateDeterministicId("moe", cmd.idempotencyKey);
  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Overdue ${cmd.policyMode} on ${contract.contractNumber}${simulationTag ? ` [SIMULATION_MODE: ${simulationTag}]` : ""}`,
    sourceModule: "murabaha",
    sourceEntityId: contract.contractId,
    legs: [
      { glCode: debitGl, assetCode: "USD", side: "DEBIT", amountMinor: cmd.amountMinor },
      { glCode: creditGl, assetCode: "USD", side: "CREDIT", amountMinor: cmd.amountMinor },
    ],
  });

  let depositOp: Awaited<ReturnType<typeof prepareDebitDepositTx>> | null = null;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  if (needsSubLedgerCollection && cmd.paymentType === "DEPOSIT_AUTO") {
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: cmd.sourceAccountId!,
      amountMinor: cmd.amountMinor,
      expectedAssetCode: "USD",
      referenceId: eventId,
      note: `Overdue ${cmd.policyMode} ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  } else if (needsSubLedgerCollection && cmd.paymentType === "TELLER") {
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: cmd.tellerSessionId!,
      deltaMinor: cmd.amountMinor,
      referenceId: eventId,
      note: `Overdue ${cmd.policyMode} ${contract.contractNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  }

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  if (depositOp) depositOp.commit(tx);
  if (tellerOp) tellerOp.commit(tx);
  if (tawidhReceivableDelta > 0n) {
    tx.update(contractRef, {
      outstandingTawidhMinor: (BigInt(contract.outstandingTawidhMinor) + tawidhReceivableDelta).toString(),
      version: contract.version + 1,
      updatedAt: ctx.nowIso,
    });
  }
  tx.set(epochColFromCtx(db, ctx, "murabaha_overdue_events").doc(eventId), {
    eventId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    partyId: contract.partyId,
    policyMode: cmd.policyMode,
    amountMinor: cmd.amountMinor.toString(),
    solvencyVerified: cmd.solvencyVerified === true,
    partySolvencyStatusSnapshot: party.solvencyStatus,
    actualCostEvidenceRef: cmd.actualCostEvidenceRef ?? null,
    verifiedDirectCostMinor: cmd.verifiedDirectCostMinor !== undefined ? cmd.verifiedDirectCostMinor.toString() : null,
    simulationTag,
    journalEntryId: preparedJe.entryId,
    businessDate: ctx.businessDate,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies MurabahaOverdueEventDoc);

  return { eventId, journalEntryId: preparedJe.entryId, creditGlCode: creditGl };
}
```

---

## 4. Exact Debit/Credit Posting Tables (Parts A, B & C + Mirror Reversals)

All GL accounts resolve dynamically via `MRB-RETAIL-01` (`FUND_SOURCE` resolves via `paymentTypeOverrides`: `VAULT -> 1110`, `WIRE -> 1140`, `TELLER -> 1120`, `DEPOSIT_AUTO -> 2110`).

| Part | Lifecycle Event | Primary Entry (DR / CR) | Mirror Reversal / Undo (DR / CR) |
| :---: | :--- | :--- | :--- |
| **A** | **Murabaha Origination** (`EXECUTE`, `C` cost, `M` margin) | `DR RECEIVABLE_CONTROL (1210)` `C` + `DR DEFERRED_MARGIN_RECV (1215)` `M` / `CR INVENTORY_ASSET (1410\|1420)` `C` + `CR UNEARNED_MARGIN (2310)` `M` | `DR INVENTORY_ASSET (1410\|1420)` `C` + `DR UNEARNED_MARGIN (2310)` `M` / `CR RECEIVABLE_CONTROL (1210)` `C` + `CR DEFERRED_MARGIN_RECV (1215)` `M` |
| **B** | **Installment / Partial / Multi-Installment Repayment** (`REPAY`, `P + M + W + S`) | `DR FUND_SOURCE (1110\|1120\|1140\|2110)` `P+M+W+S` / `CR RECEIVABLE_CONTROL (1210)` `P` + `CR DEFERRED_MARGIN_RECV (1215)` `M` + `[CR TAWIDH_RECEIVABLE (1240) W]` + `[CR OVERPAYMENT_SUSPENSE (2140) S]` | `DR RECEIVABLE_CONTROL (1210)` `P` + `DR DEFERRED_MARGIN_RECV (1215)` `M` + `[DR TAWIDH_RECEIVABLE (1240) W]` + `[DR OVERPAYMENT_SUSPENSE (2140) S]` / `CR FUND_SOURCE (1110\|1120\|1140\|2110)` `P+M+W+S` |
| **B** | **Early Settlement with `Ibra`** (`EARLY_SETTLE`, `I` rebate, `U` non-rebated unaccrued, `P` rem principal, `M_net` net margin) | `DR UNEARNED_MARGIN (2310)` `I` / `CR DEFERRED_MARGIN_RECV (1215)` `I`; `[DR UNEARNED_MARGIN (2310) U / CR RECOGNIZED_MARGIN_INCOME (4110) U]`; `DR FUND_SOURCE` `P+M_net` / `CR RECEIVABLE_CONTROL (1210)` `P` + `CR DEFERRED_MARGIN_RECV (1215)` `M_net` | `DR DEFERRED_MARGIN_RECV (1215)` `I+M_net` + `DR RECEIVABLE_CONTROL (1210)` `P` + `[DR RECOGNIZED_MARGIN_INCOME (4110) U]` / `CR UNEARNED_MARGIN (2310)` `I+U` + `CR FUND_SOURCE` `P+M_net` |
| **C** | **Periodic Margin Accrual** (`ACCRUE_MARGIN`, `M_k`) | `DR UNEARNED_MARGIN (2310)` `M_k` / `CR RECOGNIZED_MARGIN_INCOME (4110)` `M_k` | `DR RECOGNIZED_MARGIN_INCOME (4110)` `M_k` / `CR UNEARNED_MARGIN (2310)` `M_k` |
| **C** | **PAR Provision Increase** (`PROVISION_PAR`, `delta > 0n`) | `DR PROVISION_EXPENSE (5110)` `delta` / `CR LOSS_ALLOWANCE (1310)` `delta` | `DR LOSS_ALLOWANCE (1310)` `delta` / `CR PROVISION_EXPENSE (5110)` `delta` |
| **C** | **PAR Provision Release** (`PROVISION_PAR`, `delta < 0n`, `R = -delta`) | `DR LOSS_ALLOWANCE (1310)` `R` / `CR PROVISION_EXPENSE (5110)` `R` | `DR PROVISION_EXPENSE (5110)` `R` / `CR LOSS_ALLOWANCE (1310)` `R` |
| **C** | **Zero-Riba Rescheduling** (`RESCHEDULE`) | *No GL entry* (remaining principal `1210` and deferred margin `1215`/`2310` strictly unchanged) | *No GL entry* |
| **C** | **Write-Off** (`WRITE_OFF`, `U` unaccrued, `A_m` accrued unpaid margin, `L` allowance used, `E` shortfall, `P = L + E`) | `DR UNEARNED_MARGIN (2310)` `U` + `[DR RECOGNIZED_MARGIN_INCOME (4110) A_m]` / `CR DEFERRED_MARGIN_RECV (1215)` `U+A_m`; `DR LOSS_ALLOWANCE (1310)` `L` + `DR WRITE_OFF_EXPENSE (5120)` `E` / `CR RECEIVABLE_CONTROL (1210)` `P` | `DR DEFERRED_MARGIN_RECV (1215)` `U+A_m` + `DR RECEIVABLE_CONTROL (1210)` `P` / `CR UNEARNED_MARGIN (2310)` `U` + `[CR RECOGNIZED_MARGIN_INCOME (4110) A_m]` + `CR LOSS_ALLOWANCE (1310)` `L` + `CR WRITE_OFF_EXPENSE (5120)` `E` |
| **C** | **Post-Write-Off Recovery** (`RECOVER_WRITEOFF`, `R`) | `DR FUND_SOURCE` `R` / `CR BAD_DEBT_RECOVERY (4240)` `R` | `DR BAD_DEBT_RECOVERY (4240)` `R` / `CR FUND_SOURCE` `R` |
| **C** | **Overdue `Ta'zir` Charity** (`APPLY_OVERDUE`, `T`, solvency verified) | `DR FUND_SOURCE` `T` / `CR CHARITY_TAZIR_POOL (2410)` `T` *(NEVER `4xxx`)* | `DR CHARITY_TAZIR_POOL (2410)` `T` / `CR FUND_SOURCE` `T` |
| **C** | **Overdue `Ta'widh` Actual Cost** (`APPLY_OVERDUE`, `W`, evidenced) | Immediate: `DR FUND_SOURCE` `W` / `CR TAWIDH_RECOVERY_INCOME (4230)` `W`; Accrued: `DR TAWIDH_RECEIVABLE (1240)` `W` / `CR TAWIDH_RECOVERY_INCOME (4230)` `W` | Immediate: `DR TAWIDH_RECOVERY_INCOME (4230)` `W` / `CR FUND_SOURCE` `W`; Accrued: `DR TAWIDH_RECOVERY_INCOME (4230)` `W` / `CR TAWIDH_RECEIVABLE (1240)` `W` |

---

## 5. Concrete Numerical Golden Test Vectors (`GV-08-01` .. `GV-08-09`)

### `GV-08-01` — Origination, Inventory Lock & Exact `BigInt` Remainder Schedule (Part A)
- **Provenance:** Adapted from `TV_PROGRESSIVE_EMI_ACTUAL_ACTUAL_12PCT` final-installment remainder absorption.
- **Pre-State:** `businessDate = "2026-01-31"`. Owned inventory `SKU-LAPTOP-01` has `ownedQuantityMinor = 1000n` (`1.000 unit`) at cost `1000000n` (`$10,000.00` in `1410`). Party `PTY-01` (`ACTIVE`, `creditLimitMinor = 2000000n`).
- **Inputs:** `MURABAHA_CONTRACT:EXECUTE` with `skuId = "SKU-LAPTOP-01"`, `qtyMinor = 1000n`, `marginMinor = 100000n` (`$1,000.00`), `installmentCount = 3`, `firstDueDate = "2026-02-28"`.
- **Expected GL Legs & Schedule Assertions:**
  - Origination JE (`USD`): `DR 1210 1000000n` + `DR 1215 100000n` / `CR 1410 1000000n` + `CR 2310 100000n`. Assert `GL(4110) === 0n` (zero Day-0 income).
  - Schedule (`1000000n / 3n = 333333n rem 1n`; `100000n / 3n = 33333n rem 1n`):
    - `seq 1` (`dueDate = "2026-02-28"`): `principal = 333333n`, `margin = 33333n`, `total = 366666n`.
    - `seq 2` (`dueDate = "2026-03-28"`): `principal = 333333n`, `margin = 33333n`, `total = 366666n`.
    - `seq 3` (`dueDate = "2026-04-28"`): `principal = 333334n` (`+1n` remainder), `margin = 33334n` (`+1n` remainder), `total = 366668n`.
  - Sum assertions: `333333n + 333333n + 333334n === 1000000n`; `33333n + 33333n + 33334n === 100000n`.
  - Negative test: Attempting a second execution on `SKU-LAPTOP-01` rejects with `422 MURABAHA_INSUFFICIENT_OWNED_INVENTORY`.

### `GV-08-02` — Partial Repayment Without Advancing Maturity (Part B)
- **Pre-State:** Contract from `GV-08-01` (`businessDate = "2026-02-28"`). Installment 1 due `366666n` (`P=333333n`, `M=33333n`).
- **Inputs:** `MURABAHA_CONTRACT:REPAY` with `amountMinor = 200000n` (`$2,000.00`), `paymentType = "TELLER"`, `tellerSessionId = "TSH-01"`.
- **Expected Waterfall & Post-State:**
  - Waterfall (`CURRENT_PRINCIPAL` before `CURRENT_MARGIN`): `allocPrincipal = 200000n`, `allocMargin = 0n`.
  - JE: `DR 1120 200000n / CR 1210 200000n`. `TSH-01.expectedCashMinor += 200000n`.
  - Installment 1: `paidPrincipalMinor = 200000n`, `paidMarginMinor = 0n`, `status = "PARTIALLY_PAID"`.
  - Contract: `outstandingPrincipalMinor = 800000n`, `outstandingDeferredMarginMinor = 100000n`, `maturityDate = "2026-04-28"` (unchanged), `status = "ACTIVE"`.

### `GV-08-03` — Multi-Installment Lump Sum + Overpayment Suspense `2140` (Part B)
- **Provenance:** Adapted from `TV_LOAN_AUTO_DOWN_PAYMENT_AND_ADVANCE_REPAYMENT`.
- **Pre-State:** Post-state of `GV-08-02` (`outstandingPrincipal = 800000n`, `outstandingDeferredMargin = 100000n`, total remaining `900000n`).
- **Inputs:** `MURABAHA_CONTRACT:REPAY` with `amountMinor = 950000n` (`$9,500.00`), `paymentType = "WIRE"`.
- **Expected Waterfall & Post-State:**
  - Cascading allocation across Installments 1, 2, 3 clears all `800000n` principal and `100000n` margin; excess `50000n` (`$500.00`) routes to `OVERPAYMENT_SUSPENSE (2140)`.
  - JE: `DR 1140 950000n / CR 1210 800000n + CR 1215 100000n + CR 2140 50000n`. `sum(DR) === 950000n === sum(CR)`.
  - Contract: `outstandingPrincipalMinor = 0n`, `outstandingDeferredMarginMinor = 0n`, `overpaymentSuspenseMinor = 50000n`, `status = "CLOSED_PAID"`. Zero negative receivables.

### `GV-08-04` — Early Settlement & Voluntary Rebate (`Ibra`) (Part B)
- **Pre-State:** Fresh contract `MRB-IBRA` (`C = 600000n`, `M = 60000n`, 3 installments of `P=200000n, M=20000n`). Installment 1 accrued (`accruedMargin = 20000n`, `unaccruedMargin = 40000n`) and paid in full (`outstandingPrincipal = 400000n`, `outstandingDeferredMargin = 40000n`).
- **Inputs:**
  1. Negative test: `MURABAHA_CONTRACT:EARLY_SETTLE` with `ibraRebateMinor = 45000n` (`> 40000n` unaccrued).
  2. Valid test: `MURABAHA_CONTRACT:EARLY_SETTLE` with `ibraRebateMinor = 30000n` (`$300.00`), `paymentType = "DEPOSIT_AUTO"`, `sourceAccountId = "ACC-USD-01"` (available `500000n`).
- **Expected Results:**
  - Step 1: Rejected with `422 IBRA_EXCEEDS_UNACCRUED_MARGIN`.
  - Step 2: `netMarginPayable = 40000n - 30000n = 10000n`; `nonRebatedUnaccruedMargin = 10000n`; `netPayoffMinor = 400000n + 10000n = 410000n`.
  - JE Legs: `DR 2310 30000n / CR 1215 30000n` + `DR 2310 10000n / CR 4110 10000n` + `DR 2110 410000n / CR 1210 400000n + CR 1215 10000n`. `sum(DR) === 450000n === sum(CR)`.
  - Post-State: `status = "CLOSED_EARLY_IBRA"`, `ibraRebateMinor = 30000n`, `unaccruedMarginMinor = 0n`, `ACC-USD-01.available = 90000n`.

### `GV-08-05` — Chronological LIFO Transaction Reversal / Undo (Part B)
- **Provenance:** Adapted from `TV_LOAN_CHARGEBACK_REOPENS_CLOSED_LOAN`.
- **Pre-State:** Post-state of `GV-08-03` (`status = "CLOSED_PAID"`, `seqNo 2 = partial repayment 200000n`, `seqNo 3 = lump sum 950000n` with `50000n` suspense).
- **Inputs:**
  1. Negative test: `MURABAHA_CONTRACT:REVERSE_TX` targeting `seqNo 2` (non-LIFO).
  2. Valid test: `MURABAHA_CONTRACT:REVERSE_TX` targeting `seqNo 3` (`reason = "Wire bounced"`).
  3. Negative test: Repeat `REVERSE_TX` targeting `seqNo 3`.
- **Expected Results:**
  - Step 1: Rejected with `409 REVERSAL_LIFO_VIOLATION`.
  - Step 2: Mirror JE: `DR 1210 800000n + DR 1215 100000n + DR 2140 50000n / CR 1140 950000n`. Contract reopens to `status = "ACTIVE"`, `outstandingPrincipalMinor = 800000n`, `outstandingDeferredMarginMinor = 100000n`, `overpaymentSuspenseMinor = 0n`, Installment 1 restored to `PARTIALLY_PAID`, Installments 2 & 3 restored to `SCHEDULED`.
  - Step 3: Rejected with `409 TX_ALREADY_REVERSED`.

### `GV-08-06` — COB Periodic Margin Accrual & Idempotency (Part C)
- **Pre-State:** Contract from `GV-08-01` (`businessDate = "2026-02-28"`, Installment 1 `dueDate = "2026-02-28"`, `marginDueMinor = 33333n`, `accruedMarginMinor = 0n`).
- **Inputs:**
  1. `MURABAHA_CONTRACT:ACCRUE_MARGIN` on `businessDate = "2026-02-28"`.
  2. Repeat `MURABAHA_CONTRACT:ACCRUE_MARGIN` on `businessDate = "2026-02-28"` (idempotency check).
  3. Manual demo trigger `MURABAHA_CONTRACT:ACCRUE_MARGIN` with `accrueNextUnaccrued = true`.
- **Expected Results:**
  - Step 1: JE `DR 2310 33333n / CR 4110 33333n`. `contract.accruedMarginMinor = 33333n`, `unaccruedMarginMinor = 66667n`.
  - Step 2: `accruedInstallmentCount = 0`, `totalAccruedMinor = 0n`, `journalEntryId = null` (strictly idempotent).
  - Step 3: Accrues Installment 2 (`33333n`): JE `DR 2310 33333n / CR 4110 33333n`. `contract.accruedMarginMinor = 66666n`.

### `GV-08-07` — Arrears Aging / PAR Bucket Classification & Incremental Provisioning Delta (Part C)
- **Pre-State:** Active contract with `outstandingPrincipalMinor = 1000000n` (`$10,000.00`), oldest unpaid installment `dueDate = "2026-02-28"`, `currentAllowanceMinor = 0n`.
- **Inputs:**
  1. Run `MURABAHA_CONTRACT:PROVISION_PAR` on `businessDate = "2026-03-15"` (`15 DPD` -> `PAR_1_30`, `500 bps` = 5%).
  2. Advance to `businessDate = "2026-04-14"` (`45 DPD` -> `PAR_31_60`, `2500 bps` = 25%) and run `PROVISION_PAR`.
  3. Customer pays overdue installment so `0 DPD` (`CURRENT`, `0 bps`) with `outstandingPrincipalMinor = 666667n`, then run `PROVISION_PAR`.
- **Expected GL Legs & Assertions:**
  - Step 1: `targetAllowance = 50000n`, `delta = +50000n`. JE: `DR 5110 50000n / CR 1310 50000n`.
  - Step 2: `targetAllowance = 250000n`, `delta = +200000n` (incremental only!). JE: `DR 5110 200000n / CR 1310 200000n`. Total `1310 = 250000n`.
  - Step 3: `targetAllowance = 0n`, `delta = -250000n` (release). JE: `DR 1310 250000n / CR 5110 250000n`. Total `1310 = 0n`.

### `GV-08-08` — Zero-Riba Rescheduling + Write-Off + Post-Write-Off Recovery (Part C)
- **Provenance:** Adapted from `TV_LOAN_RESCHEDULE_MATURITY_EXTENSION` and `TV_LOAN_CHARGE_OFF_NON_FRAUD_GL`.
- **Sub-Case A (Zero-Riba Rescheduling):** Active contract with `outstandingPrincipal = 500000n`, `outstandingDeferredMargin = 50000n` rescheduled into `2` new installments starting `"2026-06-01"`.
  - Assertions: Zero GL entry posted; `rescheduleCount = 1`; new installments are `(P=250000n, M=25000n)` each (`sum === 550000n`, zero price increase).
- **Sub-Case B (Write-Off & Recovery):** Contract defaults with `outstandingPrincipal = 500000n`, `unaccruedMargin = 50000n`, `accruedUnpaidMargin = 0n`, `currentAllowanceMinor = 250000n` (in `1310`).
  1. `MURABAHA_CONTRACT:WRITE_OFF`: Consumes `250000n` from `1310`, expenses `250000n` shortfall to `5120`, cancels `50000n` unearned margin.
     - JE: `DR 2310 50000n / CR 1215 50000n` + `DR 1310 250000n + DR 5120 250000n / CR 1210 500000n`. `sum(DR) === 550000n === sum(CR)`. `status = "WRITTEN_OFF"`.
  2. `MURABAHA_CONTRACT:RECOVER_WRITEOFF` (`amountMinor = 300000n`, `paymentType = "VAULT"`):
     - JE: `DR 1110 300000n / CR 4240 300000n`. `recoveredPrincipalMinor = 300000n`, `status = "WRITTEN_OFF"`.
  3. Negative recovery test (`amountMinor = 250000n` > remaining `200000n`): Rejected with `422 RECOVERY_EXCEEDS_WRITTEN_OFF_PRINCIPAL`.
  4. Final recovery (`amountMinor = 200000n`): `status = "WRITTEN_OFF_RECOVERED"`, `recoveredPrincipalMinor = 500000n`.

### `GV-08-09` — Segregated Overdue `Ta'zir` Solvency Gate & Documented `Ta'widh` (Part C)
- **Pre-State:** Active overdue contract `MRB-OVD`. Party `PTY-SOLV` (`solvencyStatus = "SOLVENT_VERIFIED"`), Party `PTY-INSOLV` (`solvencyStatus = "INSOLVENT_DISTRESSED"`).
- **Execution Sequence:**
  1. `APPLY_OVERDUE` (`TAZIR_CHARITY`, `amount = 5000n`, `solvencyVerified = false`) on `PTY-SOLV`: Rejected with `422 TAZIR_SOLVENCY_GATE_FAILED`.
  2. `APPLY_OVERDUE` (`TAZIR_CHARITY`, `amount = 5000n`, `solvencyVerified = true`) on `PTY-INSOLV`: Rejected with `422 TAZIR_SOLVENCY_GATE_FAILED`.
  3. `APPLY_OVERDUE` (`TAZIR_CHARITY`, `amount = 5000n`, `solvencyVerified = true`, `paymentType = "VAULT"`) on `PTY-SOLV`:
     - JE: `DR 1110 5000n / CR 2410 5000n`. Assert `creditGlCode === "2410"` and `GL(4xxx)` change `=== 0n`.
  4. `APPLY_OVERDUE` (`TAWIDH_RECOVERY`, `amount = 4000n`, `verifiedDirectCostMinor = 3500n`, `actualCostEvidenceRef = "INV-LEGAL-99"`): Rejected with `422 TAWIDH_EVIDENCE_OR_CAP_FAILED`.
  5. `APPLY_OVERDUE` (`TAWIDH_RECOVERY`, `amount = 3500n`, `verifiedDirectCostMinor = 3500n`, `actualCostEvidenceRef = "INV-LEGAL-99"`, `collectImmediately = false`):
     - JE: `DR 1240 3500n / CR 4230 3500n`. `contract.outstandingTawidhMinor === 3500n`.

## Canonical Cross-Spec Contract Addendum (V3 Rev 2 Harmonized)
- **Zero Hardcoded GL Codes:** All legs — including neutral-comparison fees (`FEE_INCOME`) — resolve dynamically via `loadProductGlMappingTx` / `resolveProductGl`.
- **Murabaha Shariah `ACCRUAL_UPFRONT` Guard:** Reads `productMap.accountingRegime === "ACCRUAL_UPFRONT"` (exact field name on Spec 04's `ProductGlMappingDoc`).
- **`prepareJournalEntryTx` Canonical Input:** Passes `{ idempotencyKey, sourceModule: "murabaha", sourceEntityId: contract.contractId, description, effectiveDate: ctx.businessDate, legs }` with `assetCode: "USD"` on every leg.
- **`prepareConsumeOwnedInventoryTx` Caller Contract:** Resolves the target `lotId` in Phase 1 and calls `prepareConsumeOwnedInventoryTx(tx, ctx, { lotId, qtyMinor })`.
- **Zero Composite Indexes:** All installment and transaction queries use single-field `.where("contractId", "==", ...)` with deterministic in-memory sorting (`seq ASC` or `seqNo DESC`) on `epochColFromCtx(db, ctx, ...)`.
