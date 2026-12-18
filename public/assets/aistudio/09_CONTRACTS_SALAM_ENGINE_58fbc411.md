# 09 — Contracts Engine: Salam Deferred Commodity Financing & Spot Resale (Full-Depth V3 Specification)

**Module Scope:** `src/modules/contracts/**` (strictly `import "server-only"`)
**Execution Split:** Prompt 09A (Part A — Upfront Advance, `SPEC_UNIT` Obligation & Physical Delivery into `1420`) and Prompt 09B (Part B — Spot Resale `R > c / R === c / R < c`, Maturity Extension, Delivery Default, Parallel Salam Decoupling & Cancellation Refund).
**Domain Provenance:** AAOIFI FAS 7 (*Salam and Parallel Salam*) integrated with the Multi-Asset Composable 2-Phase Ledger (`the locked V3 architecture baseline`). Eliminates the V1 asset-vaporization defect permanently by capitalizing physical commodity deliveries directly into Warehouse Stock `1420` with zero `1910` bridge stranding.

---

## PART A — Upfront Capital Advance, `SPEC_UNIT` Obligation & Physical Delivery into `1420` (Prompt 09A)

### 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

All monetary (`USD`) values are `bigint` in scale-2 minor units (`100n = $1.00`) in domain memory and serialized as base-10 decimal strings in Firestore and JSON DTOs via `serializeBigInts<T>()`. All commodity specification quantities (`SPEC_UNIT`) are `bigint` in scale-3 minor units (`1000n = 1.000 unit`).

```typescript
// src/modules/contracts/salam-types.ts
import "server-only";

export type SalamContractStatus =
  | "ACTIVE"
  | "PARTIALLY_DELIVERED"
  | "EXTENDED"
  | "FULFILLED"
  | "DEFAULTED"
  | "CANCELLED_REFUNDED";

export type SalamRole = "BANK_AS_BUYER" | "BANK_AS_SELLER_PARALLEL";

export type SalamPaymentType = "CASH" | "WIRE" | "DEPOSIT_AUTO";

/**
 * Firestore Path: tenants/{tenantId}/epochs/{epochId}/salam_contracts/{contractId}
 * Discriminator: contractType === "SALAM"
 * Query Pattern (Zero Composite Indexes): single-field .where() + in-memory sort/filter
 *  - By office: .where("officeId", "==", officeId) + in-memory filter(contractType === "SALAM", status) & sort(maturityDate ASC)
 *  - By seller: .where("sellerPartyId", "==", sellerPartyId) + in-memory filter(contractType === "SALAM", status)
 *  - By parallel source: .where("parallelSourceContractId", "==", sourceId) + in-memory filter(contractType === "SALAM")
 */
export interface SalamContractDoc {
  contractId: string;
  contractType: "SALAM";
  salamRole: SalamRole;
  officeId: string;
  productCode: "SLM-AGRI-01";
  sellerPartyId: string;           // Counterparty delivering commodity (or Buyer if Parallel)
  buyerPartyId: string;            // "BANK" for BANK_AS_BUYER; third-party ID for Parallel
  sku: string;                     // e.g. "SKU-RICE-PREM"
  itemName: string;                // e.g. "Premium White Rice (kg)"
  commodityGradeSpec: string;      // Mandatory AAOIFI FAS 7 quality/grade specification
  warehouseId: string;             // Target warehouse for physical receipt into 1420
  paymentType: SalamPaymentType;
  linkedDepositAccountId?: string; // Required iff paymentType === "DEPOSIT_AUTO"

  // Monetary capital (USD scale 2: 100n = $1.00)
  totalAdvanceMinor: string;       // P: 100% upfront Salam capital (Ras al-Mal)
  settledAdvanceMinor: string;     // Cumulative cost transferred 1220 -> 1420 upon deliveries
  refundedAdvanceMinor: string;    // Cumulative USD refunded 1220 -> FUND_SOURCE on cancellation

  // Commodity specification obligation (SPEC_UNIT scale 3: 1000n = 1.000 unit)
  contractedQtyMinor: string;      // Q: Total contracted physical units
  deliveredQtyMinor: string;       // Cumulative physical units delivered into 1420
  cancelledQtyMinor: string;       // Cumulative SPEC_UNIT cancelled upon refund

  // Dates & lifecycle metadata (ISO YYYY-MM-DD)
  executionDate: string;
  originalMaturityDate: string;
  maturityDate: string;            // Updated only via EXTEND_MATURITY (zero fee/interest)
  extensionCount: number;
  lastExtensionReason?: string;
  defaultDeclaredDate?: string;
  defaultReason?: string;
  fulfilledDate?: string;
  cancelledDate?: string;

  // Parallel Salam reference (strictly informational — NEVER linked for legal/delivery offset)
  parallelSourceContractId?: string;

  // Journal & audit provenance
  advanceJournalId: string;
  deliveryIds: string[];
  cancellationJournalId?: string;
  status: SalamContractStatus;
  version: number;                 // Optimistic concurrency counter
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

/**
 * Firestore Path: tenants/{tenantId}/epochs/{epochId}/salam_deliveries/{deliveryId}
 * Immutable receipt log for every partial or final physical delivery into 1420.
 */
export interface SalamDeliveryDoc {
  deliveryId: string;
  contractId: string;
  officeId: string;
  sku: string;
  warehouseId: string;
  deliveryDate: string;            // ctx.businessDate
  deliveredQtyMinor: string;       // q (SPEC_UNIT scale 3)
  transferredCostMinor: string;    // c (USD scale 2) moved 1220 -> 1420
  isFinalDelivery: boolean;
  inventoryLotId: string;          // Created/updated lot in inventory_items (sourceType: SALAM_DELIVERY)
  journalEntryId: string;
  qualityInspectionRef: string;
  idempotencyKey: string;
  createdAt: string;
  createdBy: string;
}

/**
 * Firestore Path: tenants/{tenantId}/epochs/{epochId}/salam_spot_sales/{saleId}
 * Immutable record of downstream spot sale from 1420 Warehouse Stock.
 */
export interface SalamSpotSaleDoc {
  saleId: string;
  officeId: string;
  productCode: "SLM-AGRI-01";
  buyerPartyId: string;
  sku: string;
  warehouseId: string;
  saleDate: string;
  soldQtyMinor: string;            // SPEC_UNIT scale 3 consumed from 1420
  costBasisMinor: string;          // c (USD scale 2) consumed from inventory_items
  saleProceedsMinor: string;       // R (USD scale 2) received
  realizedGainMinor: string;       // max(0, R - c)
  realizedLossMinor: string;       // max(0, c - R)
  paymentType: SalamPaymentType;
  linkedDepositAccountId?: string;
  journalEntryId: string;
  idempotencyKey: string;
  createdAt: string;
  createdBy: string;
}

// Command Input Payloads
export interface ExecuteSalamAdvanceInput {
  contractId?: string;
  salamRole?: SalamRole;           // Defaults to "BANK_AS_BUYER"
  sellerPartyId: string;
  buyerPartyId?: string;           // Defaults to "BANK"
  sku: string;
  itemName: string;
  commodityGradeSpec: string;
  warehouseId: string;
  totalAdvanceMinor: bigint;       // Must be > 0n (100% upfront)
  contractedQtyMinor: bigint;      // Must be > 0n (scale 3)
  maturityDate: string;            // Strictly > ctx.businessDate
  paymentType: SalamPaymentType;
  linkedDepositAccountId?: string; // Mandatory when paymentType === "DEPOSIT_AUTO"
  parallelSourceContractId?: string;
  idempotencyKey: string;
}

export interface FulfillSalamDeliveryInput {
  contractId: string;
  deliveredQtyMinor: bigint;       // Must satisfy 0n < q <= remainingQtyMinor
  qualityInspectionRef: string;
  idempotencyKey: string;
}

export interface SalamSpotSaleInput {
  buyerPartyId: string;
  lotId: string;                   // Target SALAM_DELIVERY lot in inventory_lots (1420)
  sku: string;
  warehouseId: string;
  soldQtyMinor: bigint;            // Scale 3, must be > 0n
  saleProceedsMinor: bigint;       // R (USD scale 2), must be > 0n
  paymentType: SalamPaymentType;
  linkedDepositAccountId?: string;
  idempotencyKey: string;
}

export interface ExtendSalamMaturityInput {
  contractId: string;
  newMaturityDate: string;         // Strictly > current maturityDate
  reason: string;
  idempotencyKey: string;
}

export interface DeclareSalamDefaultInput {
  contractId: string;
  reason: string;
  idempotencyKey: string;
}

export interface CancelSalamRefundInput {
  contractId: string;
  refundPaymentType: SalamPaymentType;
  linkedDepositAccountId?: string; // Required if refundPaymentType === "DEPOSIT_AUTO"
  reason: string;
  idempotencyKey: string;
}
```

---

### 2. Complete State Transition Matrix

All state transitions execute inside a single composable Firestore `runTransaction` (with optimistic version checks) and enforce Maker-Checker governance where configured (`SALAM_CONTRACT:EXECUTE_ADVANCE` and `SALAM_CONTRACT:CANCEL_REFUND` are mandatory Maker-Checker gated).

| Current Status | Command Key | Allowed? | Next Status | Guard Conditions | Error Code on Violation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `(NONE)` | `SALAM_CONTRACT:EXECUTE_ADVANCE` | **YES** | `ACTIVE` | `totalAdvanceMinor > 0n`, `contractedQtyMinor > 0n`, `maturityDate > ctx.businessDate`, seller party is `ACTIVE` & verified, `commodityGradeSpec.trim().length > 0`, 100% capital paid upfront | `422 SALAM_INVALID_ADVANCE_AMOUNT`, `422 SALAM_INVALID_MATURITY_DATE`, `422 PARTY_NOT_ACTIVE`, `422 SALAM_MISSING_SPEC` |
| `ACTIVE` | `SALAM_CONTRACT:FULFILL_DELIVERY` | **YES** | `PARTIALLY_DELIVERED` or `FULFILLED` | `0n < q <= remainingQtyMinor`; transitions to `FULFILLED` iff `deliveredQtyMinor + q === contractedQtyMinor` | `422 SALAM_OVER_DELIVERY`, `422 SALAM_INVALID_DELIVERY_QTY` |
| `PARTIALLY_DELIVERED` | `SALAM_CONTRACT:FULFILL_DELIVERY` | **YES** | `PARTIALLY_DELIVERED` or `FULFILLED` | `0n < q <= remainingQtyMinor`; transitions to `FULFILLED` iff `deliveredQtyMinor + q === contractedQtyMinor`; final delivery transfers exact residual `remainingAdvanceMinor` (zero rounding leak) | `422 SALAM_OVER_DELIVERY`, `422 SALAM_INVALID_DELIVERY_QTY` |
| `EXTENDED` | `SALAM_CONTRACT:FULFILL_DELIVERY` | **YES** | `PARTIALLY_DELIVERED` or `FULFILLED` | `0n < q <= remainingQtyMinor`; delivery accepted during approved extension window; transitions to `FULFILLED` iff `deliveredQtyMinor + q === contractedQtyMinor` | `422 SALAM_OVER_DELIVERY`, `422 SALAM_INVALID_DELIVERY_QTY` |
| `ACTIVE` / `PARTIALLY_DELIVERED` / `EXTENDED` | `SALAM_CONTRACT:EXTEND_MATURITY` | **YES** | `EXTENDED` | `newMaturityDate > contract.maturityDate`, `remainingQtyMinor > 0n`, zero extension fee or markup permitted | `422 SALAM_INVALID_EXTENSION_DATE`, `422 SALAM_EXTENSION_FEE_FORBIDDEN` |
| `ACTIVE` / `PARTIALLY_DELIVERED` / `EXTENDED` | `SALAM_CONTRACT:DECLARE_DEFAULT` | **YES** | `DEFAULTED` | `ctx.businessDate > contract.maturityDate` AND `remainingQtyMinor > 0n` | `422 SALAM_NOT_YET_MATURED`, `422 SALAM_ALREADY_FULFILLED` |
| `DEFAULTED` | `SALAM_CONTRACT:CANCEL_REFUND` | **YES** | `CANCELLED_REFUNDED` | `remainingAdvanceMinor > 0n` AND `remainingQtyMinor > 0n`; refunds exact `remainingAdvanceMinor` in `USD` and extinguishes `remainingQtyMinor` in `SPEC_UNIT` | `422 SALAM_NOT_DEFAULTED`, `422 SALAM_ZERO_REFUND_BALANCE` |
| `FULFILLED` | Any mutating contract command | **NO** | — | Terminal state; downstream resale operates on `1420` inventory lots via `SALAM_INVENTORY:SPOT_SALE` | `409 SALAM_CONTRACT_TERMINAL` |
| `CANCELLED_REFUNDED` | Any mutating contract command | **NO** | — | Terminal state | `409 SALAM_CONTRACT_TERMINAL` |
| `DEFAULTED` | `SALAM_CONTRACT:FULFILL_DELIVERY` | **NO** | — | Must either cancel & refund or formally extend before accepting late physical delivery | `409 SALAM_CONTRACT_DEFAULTED` |
| Any Parallel Contract | Offset/Cancel using Original Default | **NO** | — | AAOIFI FAS 7 decoupling rule: Parallel Salam obligation is legally independent | `422 PARALLEL_SALAM_DECOUPLING_VIOLATION` |

**Idempotency Contract:** Every command stores its `idempotencyKey` in `tenants/{tenantId}/epochs/{epochId}/idempotency_claims/{key}` inside the same Firestore transaction. Re-submitting an identical key returns the original persisted result without double-posting GL legs or duplicating inventory lots.

---

### 3. Implementation-Grade Algorithmic Pseudocode (Part A)

#### 3.1 `executeSalamAdvanceTx` (`SALAM_CONTRACT:EXECUTE_ADVANCE`)

```typescript
// src/modules/contracts/salam-core.ts
export async function executeSalamAdvanceTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ExecuteSalamAdvanceInput
): Promise<SalamContractDoc> {
  // === PHASE 1: READS & VALIDATION (ZERO WRITES) ===
  const { db } = getFirebaseAdmin();
  if (input.totalAdvanceMinor <= 0n) {
    throw new BankingError("SALAM_INVALID_ADVANCE_AMOUNT", 422, "Salam capital P must be strictly positive.");
  }
  if (input.contractedQtyMinor <= 0n) {
    throw new BankingError("SALAM_INVALID_QTY", 422, "Contracted SPEC_UNIT quantity Q must be strictly positive.");
  }
  if (input.maturityDate <= ctx.businessDate) {
    throw new BankingError("SALAM_INVALID_MATURITY_DATE", 422, "Maturity date must be strictly after businessDate.");
  }
  if (!input.commodityGradeSpec || input.commodityGradeSpec.trim().length === 0) {
    throw new BankingError("SALAM_MISSING_SPEC", 422, "AAOIFI FAS 7 requires explicit commodity grade specification.");
  }

  const sellerSnap = await tx.get(epochDocFromCtx(db, ctx, "parties", input.sellerPartyId));
  if (!sellerSnap.exists || sellerSnap.data()!.status !== "ACTIVE") {
    throw new BankingError("PARTY_NOT_ACTIVE", 422, "Salam seller party must exist and be ACTIVE.");
  }

  // Parallel Salam validation: if linked to an existing contract, verify it exists and forbid same counterparty
  const salamRole: SalamRole = input.salamRole ?? "BANK_AS_BUYER";
  if (salamRole === "BANK_AS_SELLER_PARALLEL" && input.parallelSourceContractId) {
    const origSnap = await tx.get(epochDocFromCtx(db, ctx, "salam_contracts", input.parallelSourceContractId));
    if (!origSnap.exists) {
      throw new BankingError("SALAM_SOURCE_NOT_FOUND", 404, "Referenced original Salam contract not found.");
    }
    if (origSnap.data()!.sellerPartyId === input.buyerPartyId) {
      throw new BankingError("PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN", 422, "AAOIFI FAS 7 prohibits Parallel Salam with the same counterparty as the original Salam."
      );
    }
  }

  // Resolve Product-to-GL Roles (ZERO hardcoded GL codes — canonical async Phase 1 reads)
  const fundSourceGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "FUND_SOURCE", { paymentType: input.paymentType })).glCode;
  const salamAdvanceGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "SALAM_ADVANCE")).glCode;
  const specControlGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "SALAM_SPEC_CONTROL")).glCode;
  const specMemoGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "SALAM_SPEC_MEMO")).glCode;

  const contractId = input.contractId ?? generateDeterministicId("SLM", input.idempotencyKey);

  // Prepare atomic 4-leg multi-asset journal entry (USD + SPEC_UNIT) before deposit hook so entryId is bound
  const preparedJournal = await prepareJournalEntryTx(tx, ctx, {
    officeId: ctx.officeId,
    effectiveDate: ctx.businessDate,
    sourceModule: "salam",
    sourceEntityId: contractId,
    idempotencyKey: `je:salam:advance:${input.idempotencyKey}`,
    description: `Salam 100% upfront capital advance for ${input.sku} (${input.commodityGradeSpec})`,
    legs: [
      { glCode: salamAdvanceGl, assetCode: "USD", side: "DEBIT", amountMinor: input.totalAdvanceMinor },
      { glCode: fundSourceGl, assetCode: "USD", side: "CREDIT", amountMinor: input.totalAdvanceMinor },
      { glCode: specControlGl, assetCode: "SPEC_UNIT", side: "DEBIT", amountMinor: input.contractedQtyMinor },
      { glCode: specMemoGl, assetCode: "SPEC_UNIT", side: "CREDIT", amountMinor: input.contractedQtyMinor },
    ],
  });

  // Optional DEPOSIT_AUTO hook: if Bank pays seller by crediting seller's Wadiah deposit account (2110)
  let depositOp: PreparedDepositOp | null = null;
  if (input.paymentType === "DEPOSIT_AUTO") {
    if (!input.linkedDepositAccountId) {
      throw new BankingError("MISSING_LINKED_DEPOSIT", 422, "linkedDepositAccountId required for DEPOSIT_AUTO.");
    }
    // Seller receives advance into their 2110 deposit account -> Credit Deposit Liability
    depositOp = await prepareCreditDepositTx(tx, ctx, {
      accountId: input.linkedDepositAccountId,
      amountMinor: input.totalAdvanceMinor,
      expectedAssetCode: "USD",
      referenceId: contractId,
      note: `Salam advance disbursement (${input.sku})`,
      journalEntryId: preparedJournal.entryId,
    });
  }

  // === PHASE 3: ATOMIC WRITES ONLY ===
  if (depositOp) depositOp.commit(tx);
  preparedJournal.commit(tx);
  const journalId = preparedJournal.entryId;

  const nowIso = new Date().toISOString();
  const doc: SalamContractDoc = {
    contractId,
    contractType: "SALAM",
    salamRole,
    officeId: ctx.officeId,
    productCode: "SLM-AGRI-01",
    sellerPartyId: input.sellerPartyId,
    buyerPartyId: input.buyerPartyId ?? "BANK",
    sku: input.sku,
    itemName: input.itemName,
    commodityGradeSpec: input.commodityGradeSpec.trim(),
    warehouseId: input.warehouseId,
    paymentType: input.paymentType,
    linkedDepositAccountId: input.linkedDepositAccountId,
    totalAdvanceMinor: input.totalAdvanceMinor.toString(),
    settledAdvanceMinor: "0",
    refundedAdvanceMinor: "0",
    contractedQtyMinor: input.contractedQtyMinor.toString(),
    deliveredQtyMinor: "0",
    cancelledQtyMinor: "0",
    executionDate: ctx.businessDate,
    originalMaturityDate: input.maturityDate,
    maturityDate: input.maturityDate,
    extensionCount: 0,
    parallelSourceContractId: input.parallelSourceContractId,
    advanceJournalId: journalId,
    deliveryIds: [],
    status: "ACTIVE",
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: ctx.actorId,
  };

  tx.set(epochDocFromCtx(db, ctx, "salam_contracts", contractId), doc);
  return doc;
}
```

#### 3.2 `fulfillSalamDeliveryTx` (`SALAM_CONTRACT:FULFILL_DELIVERY`)

Key zero-rounding-leak formula:
- Let `remainingQty = contractedQty - deliveredQty - cancelledQty`
- Let `remainingAdvance = totalAdvance - settledAdvance - refundedAdvance`
- If `deliveredQtyMinor === remainingQty` (final delivery): `costTransfer = remainingAdvance`
- Else (partial delivery): `costTransfer = (remainingAdvance * deliveredQtyMinor) / remainingQty`

Using `remainingAdvance / remainingQty` on every partial step ensures monotonic convergence and eliminates cumulative rounding drift, while the final-delivery branch guarantees `SUM(costTransfer_k) === totalAdvance` with exact `0n` residual.

```typescript
export async function fulfillSalamDeliveryTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: FulfillSalamDeliveryInput
): Promise<{ contract: SalamContractDoc; delivery: SalamDeliveryDoc }> {
  // === PHASE 1: READS & VALIDATION (ZERO WRITES) ===
  const { db } = getFirebaseAdmin();
  if (input.deliveredQtyMinor <= 0n) {
    throw new BankingError("SALAM_INVALID_DELIVERY_QTY", 422, "Delivered quantity must be > 0n.");
  }

  const cRef = epochDocFromCtx(db, ctx, "salam_contracts", input.contractId);
  const cSnap = await tx.get(cRef);
  if (!cSnap.exists || cSnap.data()!.contractType !== "SALAM") {
    throw new BankingError("SALAM_CONTRACT_NOT_FOUND", 404, `Salam contract ${input.contractId} not found.`);
  }
  const contract = cSnap.data() as SalamContractDoc;

  if (!["ACTIVE", "PARTIALLY_DELIVERED", "EXTENDED"].includes(contract.status)) {
    throw new BankingError(contract.status === "DEFAULTED" ? "SALAM_CONTRACT_DEFAULTED" : "SALAM_CONTRACT_TERMINAL", 409, `Cannot deliver goods for Salam contract in status ${contract.status}.`
    );
  }

  const totalAdvance = BigInt(contract.totalAdvanceMinor);
  const settledAdvance = BigInt(contract.settledAdvanceMinor);
  const refundedAdvance = BigInt(contract.refundedAdvanceMinor);
  const contractedQty = BigInt(contract.contractedQtyMinor);
  const deliveredQty = BigInt(contract.deliveredQtyMinor);
  const cancelledQty = BigInt(contract.cancelledQtyMinor);

  const remainingQty = contractedQty - deliveredQty - cancelledQty;
  const remainingAdvance = totalAdvance - settledAdvance - refundedAdvance;

  if (input.deliveredQtyMinor > remainingQty) {
    throw new BankingError("SALAM_OVER_DELIVERY", 422, `Delivered qty ${input.deliveredQtyMinor} exceeds remaining obligation ${remainingQty}.`
    );
  }

  const isFinalDelivery = input.deliveredQtyMinor === remainingQty;
  const costTransferMinor: bigint = isFinalDelivery
    ? remainingAdvance
    : (remainingAdvance * input.deliveredQtyMinor) / remainingQty;

  if (costTransferMinor <= 0n) {
    throw new BankingError("SALAM_COST_ROUNDED_TO_ZERO", 422, "Delivered quantity is too small; pro-rata USD cost basis rounds to 0n."
    );
  }

  const salamInventoryGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_INVENTORY")).glCode; // 1420
  const salamAdvanceGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_ADVANCE")).glCode;     // 1220
  const specControlGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_SPEC_CONTROL")).glCode; // 1225
  const specMemoGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_SPEC_MEMO")).glCode;       // 9210

  // Prepare Warehouse Stock receipt directly into 1420 (sourceType: "SALAM_DELIVERY")
  const deliverySeq = contract.deliveryIds.length + 1;
  const invOp = await prepareReceiveSalamInventoryTx(tx, ctx, {
    batchId: `SLM-LOT-${input.contractId}-${deliverySeq}`,
    officeId: contract.officeId,
    warehouseId: contract.warehouseId,
    sku: contract.sku,
    itemName: contract.itemName,
    sourceContractId: contract.contractId,
    qtyMinor: input.deliveredQtyMinor,
    costMinor: costTransferMinor,
  });

  const deliveryId = generateDeterministicId("SLMDEL", input.idempotencyKey);

  // Atomic 4-leg multi-asset entry: ZERO 1910 bridge touched!
  const preparedJournal = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    sourceModule: "salam",
    sourceEntityId: deliveryId,
    idempotencyKey: `je:salam:delivery:${input.idempotencyKey}`,
    description: `Salam physical delivery (${isFinalDelivery ? "FINAL" : "PARTIAL"}) for ${contract.contractId}`,
    legs: [
      { glCode: salamInventoryGl, assetCode: "USD", side: "DEBIT", amountMinor: costTransferMinor },
      { glCode: salamAdvanceGl, assetCode: "USD", side: "CREDIT", amountMinor: costTransferMinor },
      { glCode: specMemoGl, assetCode: "SPEC_UNIT", side: "DEBIT", amountMinor: input.deliveredQtyMinor },
      { glCode: specControlGl, assetCode: "SPEC_UNIT", side: "CREDIT", amountMinor: input.deliveredQtyMinor },
    ],
  });

  // === PHASE 3: ATOMIC WRITES ONLY ===
  invOp.commit(tx);
  const inventoryLotId = invOp.lotId;
  preparedJournal.commit(tx);
  const journalId = preparedJournal.entryId;

  const newDeliveredQty = deliveredQty + input.deliveredQtyMinor;
  const newSettledAdvance = settledAdvance + costTransferMinor;
  const newStatus: SalamContractStatus = isFinalDelivery ? "FULFILLED" : "PARTIALLY_DELIVERED";
  const nowIso = new Date().toISOString();

  const updatedContract: SalamContractDoc = {
    ...contract,
    deliveredQtyMinor: newDeliveredQty.toString(),
    settledAdvanceMinor: newSettledAdvance.toString(),
    deliveryIds: [...contract.deliveryIds, deliveryId],
    status: newStatus,
    fulfilledDate: isFinalDelivery ? ctx.businessDate : contract.fulfilledDate,
    version: contract.version + 1,
    updatedAt: nowIso,
  };

  const deliveryDoc: SalamDeliveryDoc = {
    deliveryId,
    contractId: contract.contractId,
    officeId: contract.officeId,
    sku: contract.sku,
    warehouseId: contract.warehouseId,
    deliveryDate: ctx.businessDate,
    deliveredQtyMinor: input.deliveredQtyMinor.toString(),
    transferredCostMinor: costTransferMinor.toString(),
    isFinalDelivery,
    inventoryLotId,
    journalEntryId: journalId,
    qualityInspectionRef: input.qualityInspectionRef,
    idempotencyKey: input.idempotencyKey,
    createdAt: nowIso,
    createdBy: ctx.actorId,
  };

  tx.set(cRef, updatedContract);
  tx.set(epochDocFromCtx(db, ctx, "salam_deliveries", deliveryId), deliveryDoc);
  return { contract: updatedContract, delivery: deliveryDoc };
}
```

---

## PART B — Spot Resale (`R > c`, `R === c`, `R < c`), Maturity Extension, Delivery Default, Parallel Salam & Cancellation Refund (Prompt 09B)

### 3.3 `executeSalamSpotSaleTx` (`SALAM_INVENTORY:SPOT_SALE`)

Consumes physical `SALAM_DELIVERY` inventory from `1420` via `prepareConsumeOwnedInventoryTx` (strictly filtering `sourceType === "SALAM_DELIVERY"` and `warehouseId === input.warehouseId`), computes exact `BigInt` gain or loss, and omits any `0n` leg when `R === c`.

```typescript
export async function executeSalamSpotSaleTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: SalamSpotSaleInput
): Promise<SalamSpotSaleDoc> {
  const { db } = getFirebaseAdmin();
  if (input.soldQtyMinor <= 0n || input.saleProceedsMinor <= 0n) {
    throw new BankingError("SALAM_INVALID_SALE_INPUT", 422, "soldQtyMinor and saleProceedsMinor must be > 0n.");
  }

  const fundSourceGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "FUND_SOURCE", { paymentType: input.paymentType })).glCode;
  const salamInventoryGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "SALAM_INVENTORY")).glCode;        // 1420
  const tradingGainGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "SALAM_TRADING_GAIN")).glCode;        // 4120
  const operatingLossGl = (await resolveProductGl(tx, ctx, "SLM-AGRI-01", "OPERATING_LOSS_EXPENSE")).glCode;  // 5230

  // Phase 1: Consume SALAM_DELIVERY inventory lot via canonical Spec 06 hook
  const consumeOp = await prepareConsumeOwnedInventoryTx(tx, ctx, {
    lotId: input.lotId,
    qtyMinor: input.soldQtyMinor,
  });
  const c = consumeOp.costMinor;
  const R = input.saleProceedsMinor;

  const legs: JournalLegInput[] = [
    { glCode: fundSourceGl, assetCode: "USD", side: "DEBIT", amountMinor: R },
    { glCode: salamInventoryGl, assetCode: "USD", side: "CREDIT", amountMinor: c },
  ];

  let realizedGainMinor = 0n;
  let realizedLossMinor = 0n;

  if (R > c) {
    realizedGainMinor = R - c;
    legs.push({ glCode: tradingGainGl, assetCode: "USD", side: "CREDIT", amountMinor: realizedGainMinor });
  } else if (R < c) {
    realizedLossMinor = c - R;
    legs.push({ glCode: operatingLossGl, assetCode: "USD", side: "DEBIT", amountMinor: realizedLossMinor });
  }
  // When R === c: strictly emit 2 legs only (ZERO 0n legs permitted by ledger validator)

  const saleId = generateDeterministicId("SLMSALE", input.idempotencyKey);
  const preparedJournal = await prepareJournalEntryTx(tx, ctx, {
    officeId: ctx.officeId,
    effectiveDate: ctx.businessDate,
    sourceModule: "salam",
    sourceEntityId: saleId,
    idempotencyKey: `je:salam:spotsale:${input.idempotencyKey}`,
    description: `Salam spot sale of ${input.sku} (proceeds=${R}, cost=${c})`,
    legs,
  });

  // Optional DEPOSIT_AUTO hook: buyer pays from their Wadiah 2110 deposit account
  let depositOp: PreparedDepositOp | null = null;
  if (input.paymentType === "DEPOSIT_AUTO") {
    if (!input.linkedDepositAccountId) {
      throw new BankingError("MISSING_LINKED_DEPOSIT", 422, "linkedDepositAccountId required for DEPOSIT_AUTO.");
    }
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: input.linkedDepositAccountId,
      amountMinor: R,
      expectedAssetCode: "USD",
      referenceId: saleId,
      note: `Salam spot purchase of ${input.sku}`,
      journalEntryId: preparedJournal.entryId,
    });
  }

  // === PHASE 3: ATOMIC WRITES ONLY ===
  consumeOp.commit(tx);
  if (depositOp) depositOp.commit(tx);
  preparedJournal.commit(tx);
  const journalId = preparedJournal.entryId;

  const nowIso = new Date().toISOString();
  const saleDoc: SalamSpotSaleDoc = {
    saleId,
    officeId: ctx.officeId,
    productCode: "SLM-AGRI-01",
    buyerPartyId: input.buyerPartyId,
    sku: input.sku,
    warehouseId: input.warehouseId,
    saleDate: ctx.businessDate,
    soldQtyMinor: input.soldQtyMinor.toString(),
    costBasisMinor: c.toString(),
    saleProceedsMinor: R.toString(),
    realizedGainMinor: realizedGainMinor.toString(),
    realizedLossMinor: realizedLossMinor.toString(),
    paymentType: input.paymentType,
    linkedDepositAccountId: input.linkedDepositAccountId,
    journalEntryId: journalId,
    idempotencyKey: input.idempotencyKey,
    createdAt: nowIso,
    createdBy: ctx.actorId,
  };

  tx.set(epochDocFromCtx(db, ctx, "salam_spot_sales", saleId), saleDoc);
  return saleDoc;
}
```

#### 3.4 Maturity Extension, Delivery Default & Cancellation Refund (`EXTEND_MATURITY`, `DECLARE_DEFAULT`, `CANCEL_REFUND`)

```typescript
export async function extendSalamMaturityTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ExtendSalamMaturityInput
): Promise<SalamContractDoc> {
  const { db } = getFirebaseAdmin();
  const cRef = epochDocFromCtx(db, ctx, "salam_contracts", input.contractId);
  const cSnap = await tx.get(cRef);
  if (!cSnap.exists || cSnap.data()!.contractType !== "SALAM") {
    throw new BankingError("SALAM_CONTRACT_NOT_FOUND", 404, "Salam contract not found.");
  }
  const contract = cSnap.data() as SalamContractDoc;
  if (!["ACTIVE", "PARTIALLY_DELIVERED", "EXTENDED"].includes(contract.status)) {
    throw new BankingError("SALAM_EXTENSION_NOT_ALLOWED", 409, `Cannot extend contract in status ${contract.status}.`);
  }
  if (input.newMaturityDate <= contract.maturityDate) {
    throw new BankingError("SALAM_INVALID_EXTENSION_DATE", 422, "newMaturityDate must be strictly after current maturityDate.");
  }
  // Zero GL entry: Sharia strictly prohibits charging extension fees or increasing commodity quantity on extension.
  const updated: SalamContractDoc = {
    ...contract,
    maturityDate: input.newMaturityDate,
    extensionCount: contract.extensionCount + 1,
    lastExtensionReason: input.reason,
    status: "EXTENDED",
    version: contract.version + 1,
    updatedAt: new Date().toISOString(),
  };
  tx.set(cRef, updated);
  return updated;
}

export async function declareSalamDefaultTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: DeclareSalamDefaultInput
): Promise<SalamContractDoc> {
  const { db } = getFirebaseAdmin();
  const cRef = epochDocFromCtx(db, ctx, "salam_contracts", input.contractId);
  const cSnap = await tx.get(cRef);
  if (!cSnap.exists || cSnap.data()!.contractType !== "SALAM") {
    throw new BankingError("SALAM_CONTRACT_NOT_FOUND", 404, "Salam contract not found.");
  }
  const contract = cSnap.data() as SalamContractDoc;
  if (!["ACTIVE", "PARTIALLY_DELIVERED", "EXTENDED"].includes(contract.status)) {
    throw new BankingError("SALAM_DEFAULT_NOT_ALLOWED", 409, `Cannot declare default in status ${contract.status}.`);
  }
  if (ctx.businessDate <= contract.maturityDate) {
    throw new BankingError("SALAM_NOT_YET_MATURED", 422, "Cannot declare delivery default on or before maturityDate.");
  }
  const remainingQty = BigInt(contract.contractedQtyMinor) - BigInt(contract.deliveredQtyMinor) - BigInt(contract.cancelledQtyMinor);
  if (remainingQty <= 0n) {
    throw new BankingError("SALAM_ALREADY_FULFILLED", 422, "No undelivered SPEC_UNIT quantity remains.");
  }

  // Note: Does NOT mutate any Parallel Salam contract (AAOIFI FAS 7 Decoupling Rule).
  const updated: SalamContractDoc = {
    ...contract,
    status: "DEFAULTED",
    defaultDeclaredDate: ctx.businessDate,
    defaultReason: input.reason,
    version: contract.version + 1,
    updatedAt: new Date().toISOString(),
  };
  tx.set(cRef, updated);
  return updated;
}

export async function cancelSalamAndRefundTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: CancelSalamRefundInput
): Promise<SalamContractDoc> {
  const { db } = getFirebaseAdmin();
  const cRef = epochDocFromCtx(db, ctx, "salam_contracts", input.contractId);
  const cSnap = await tx.get(cRef);
  if (!cSnap.exists || cSnap.data()!.contractType !== "SALAM") {
    throw new BankingError("SALAM_CONTRACT_NOT_FOUND", 404, "Salam contract not found.");
  }
  const contract = cSnap.data() as SalamContractDoc;

  // Enforce Parallel Salam Decoupling Guard
  if (contract.salamRole === "BANK_AS_SELLER_PARALLEL" && input.reason.includes("ORIGINAL_SALAM_DEFAULT")) {
    throw new BankingError("PARALLEL_SALAM_DECOUPLING_VIOLATION", 422, "Original Salam default cannot extinguish or offset a Parallel Salam delivery liability."
    );
  }
  if (contract.status !== "DEFAULTED") {
    throw new BankingError("SALAM_NOT_DEFAULTED", 422, "Contract must be in DEFAULTED status prior to cancellation refund.");
  }

  const remainingAdvance =
    BigInt(contract.totalAdvanceMinor) - BigInt(contract.settledAdvanceMinor) - BigInt(contract.refundedAdvanceMinor);
  const remainingQty =
    BigInt(contract.contractedQtyMinor) - BigInt(contract.deliveredQtyMinor) - BigInt(contract.cancelledQtyMinor);

  if (remainingAdvance <= 0n || remainingQty <= 0n) {
    throw new BankingError("SALAM_ZERO_REFUND_BALANCE", 422, "No remaining advance or SPEC_UNIT balance to refund.");
  }

  const fundSourceGl = (await resolveProductGl(tx, ctx, contract.productCode, "FUND_SOURCE", { paymentType: input.refundPaymentType })).glCode;
  const salamAdvanceGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_ADVANCE")).glCode;     // 1220
  const specControlGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_SPEC_CONTROL")).glCode; // 1225
  const specMemoGl = (await resolveProductGl(tx, ctx, contract.productCode, "SALAM_SPEC_MEMO")).glCode;       // 9210

  const preparedJournal = await prepareJournalEntryTx(tx, ctx, {
    officeId: contract.officeId,
    effectiveDate: ctx.businessDate,
    sourceModule: "salam",
    sourceEntityId: contract.contractId,
    idempotencyKey: `je:salam:refund:${input.idempotencyKey}`,
    description: `Salam default cancellation & exact USD capital refund (${contract.contractId})`,
    legs: [
      { glCode: fundSourceGl, assetCode: "USD", side: "DEBIT", amountMinor: remainingAdvance },
      { glCode: salamAdvanceGl, assetCode: "USD", side: "CREDIT", amountMinor: remainingAdvance },
      { glCode: specMemoGl, assetCode: "SPEC_UNIT", side: "DEBIT", amountMinor: remainingQty },
      { glCode: specControlGl, assetCode: "SPEC_UNIT", side: "CREDIT", amountMinor: remainingQty },
    ],
  });

  let depositOp: PreparedDepositOp | null = null;
  if (input.refundPaymentType === "DEPOSIT_AUTO") {
    if (!input.linkedDepositAccountId) {
      throw new BankingError("MISSING_LINKED_DEPOSIT", 422, "linkedDepositAccountId required for DEPOSIT_AUTO refund.");
    }
    // Seller refunds Bank by debiting seller's 2110 deposit account
    depositOp = await prepareDebitDepositTx(tx, ctx, {
      accountId: input.linkedDepositAccountId,
      amountMinor: remainingAdvance,
      expectedAssetCode: "USD",
      referenceId: contract.contractId,
      note: `Salam cancellation refund for ${contract.contractId}`,
      journalEntryId: preparedJournal.entryId,
    });
  }

  if (depositOp) depositOp.commit(tx);
  preparedJournal.commit(tx);
  const journalId = preparedJournal.entryId;

  const updated: SalamContractDoc = {
    ...contract,
    refundedAdvanceMinor: (BigInt(contract.refundedAdvanceMinor) + remainingAdvance).toString(),
    cancelledQtyMinor: (BigInt(contract.cancelledQtyMinor) + remainingQty).toString(),
    cancellationJournalId: journalId,
    cancelledDate: ctx.businessDate,
    status: "CANCELLED_REFUNDED",
    version: contract.version + 1,
    updatedAt: new Date().toISOString(),
  };

  tx.set(cRef, updated);
  return updated;
}
```

---

### 4. Exact Debit/Credit Posting Tables (Lifecycle Events & Mirror Reversals)

All GL accounts are resolved dynamically via `SLM-AGRI-01` product mappings. `MULTI_ASSET_BRIDGE (1910)` is **NEVER** debited or credited during standard Salam advance, delivery, resale, or refund flows (`GL(1910) === 0n` invariant).

#### 4.1 Primary Lifecycle Postings

| Lifecycle Event | Asset | Debit Role (GL Code) | Credit Role (GL Code) | Exact `BigInt` Amount | Sub-Ledger Side Effect |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Upfront Advance** (`EXECUTE_ADVANCE`) | `USD` | `SALAM_ADVANCE` (`1220`) | `FUND_SOURCE` (`1110` / `1140` / `2110`) | `P` | Creates `contracts/{id}` (`ACTIVE`); if `DEPOSIT_AUTO`, credits seller `2110` |
| **1. Upfront Advance** (Spec Memo) | `SPEC_UNIT` | `SALAM_SPEC_CONTROL` (`1225`) | `SALAM_SPEC_MEMO` (`9210`) | `Q` | Tracks undelivered physical obligation |
| **2. Partial / Final Delivery** (`FULFILL_DELIVERY`) | `USD` | `SALAM_INVENTORY` (`1420`) | `SALAM_ADVANCE` (`1220`) | `c` (exact residual on final) | `prepareReceiveSalamInventoryTx` adds lot to `inventory_items` (`sourceType: SALAM_DELIVERY`) |
| **2. Partial / Final Delivery** (Spec Extinguish) | `SPEC_UNIT` | `SALAM_SPEC_MEMO` (`9210`) | `SALAM_SPEC_CONTROL` (`1225`) | `q` | Increments `deliveredQtyMinor`; transitions to `FULFILLED` when `remainingQty === 0n` |
| **3a. Spot Resale — Gain** (`R > c`) | `USD` | `FUND_SOURCE` (`1110`/`1140`/`2110`) `R` | `SALAM_INVENTORY` (`1420`) `c` + `SALAM_TRADING_GAIN` (`4120`) `R - c` | `DR = R`, `CR = c + (R - c)` | `prepareConsumeOwnedInventoryTx` reduces `SALAM_DELIVERY` lot |
| **3b. Spot Resale — Break-Even** (`R === c`) | `USD` | `FUND_SOURCE` (`1110`/`1140`/`2110`) `R` | `SALAM_INVENTORY` (`1420`) `c` | `DR = R`, `CR = c` (`0n` leg omitted) | `prepareConsumeOwnedInventoryTx` reduces `SALAM_DELIVERY` lot |
| **3c. Spot Resale — Loss** (`R < c`) | `USD` | `FUND_SOURCE` (`1110`/`1140`/`2110`) `R` + `OPERATING_LOSS_EXPENSE` (`5230`) `c - R` | `SALAM_INVENTORY` (`1420`) `c` | `DR = R + (c - R)`, `CR = c` | `prepareConsumeOwnedInventoryTx` reduces `SALAM_DELIVERY` lot |
| **4. Maturity Extension** (`EXTEND_MATURITY`) | None | *(No GL Posting)* | *(No GL Posting)* | `0n` | Updates `maturityDate`, `status = EXTENDED`; fees strictly forbidden |
| **5. Delivery Default** (`DECLARE_DEFAULT`) | None | *(No GL Posting)* | *(No GL Posting)* | `0n` | Sets `status = DEFAULTED` when `businessDate > maturityDate` |
| **6. Cancellation Refund** (`CANCEL_REFUND`) | `USD` | `FUND_SOURCE` (`1110`/`1140`/`2110`) | `SALAM_ADVANCE` (`1220`) | `remainingAdvance` | Sets `status = CANCELLED_REFUNDED`; if `DEPOSIT_AUTO`, debits seller `2110` |
| **6. Cancellation Refund** (Spec Extinguish) | `SPEC_UNIT` | `SALAM_SPEC_MEMO` (`9210`) | `SALAM_SPEC_CONTROL` (`1225`) | `remainingQty` | Zeroes out `1225` and `9210` for the contract |

#### 4.2 Exact Mirror Reversal / Undo Table (`JOURNAL:REVERSE` or Compensating Reversal)

Every Salam journal entry is immutable; reversals emit exact opposite-side mirror entries with `reversalOfJournalId` pointing to the original entry, strictly guarded so a delivery cannot be reversed after its `1420` lot has already been consumed by a Spot Sale or Murabaha contract (`409 SALAM_LOT_ALREADY_CONSUMED`).

| Reversed Event | Asset | Mirror Debit Role (GL Code) | Mirror Credit Role (GL Code) | Exact `BigInt` Amount | Reversal Precondition |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Undo Upfront Advance** | `USD` | `FUND_SOURCE` (`1110`/`1140`/`2110`) | `SALAM_ADVANCE` (`1220`) | `P` | `deliveredQtyMinor === 0n` AND `status === ACTIVE` |
| **Undo Upfront Advance** | `SPEC_UNIT` | `SALAM_SPEC_MEMO` (`9210`) | `SALAM_SPEC_CONTROL` (`1225`) | `Q` | `deliveredQtyMinor === 0n` AND `status === ACTIVE`; extinguishes full `SPEC_UNIT` obligation (`1225` & `9210` return to `0n`) |
| **Undo Physical Delivery** | `USD` | `SALAM_ADVANCE` (`1220`) | `SALAM_INVENTORY` (`1420`) | `c` | Target `inventory_items` lot still has `availableQtyMinor >= q` |
| **Undo Physical Delivery** | `SPEC_UNIT` | `SALAM_SPEC_CONTROL` (`1225`) | `SALAM_SPEC_MEMO` (`9210`) | `q` | Re-opens contract to `ACTIVE` or `PARTIALLY_DELIVERED` |
| **Undo Spot Resale (`R > c`)** | `USD` | `SALAM_INVENTORY` (`1420`) `c` + `SALAM_TRADING_GAIN` (`4120`) `R - c` | `FUND_SOURCE` `R` | `DR = c + (R - c)`, `CR = R` | Restores `q` units at cost `c` back into `1420` |
| **Undo Spot Resale (`R < c`)** | `USD` | `SALAM_INVENTORY` (`1420`) `c` | `FUND_SOURCE` `R` + `OPERATING_LOSS_EXPENSE` (`5230`) `c - R` | `DR = c`, `CR = R + (c - R)` | Restores `q` units at cost `c` back into `1420` |
| **Undo Cancellation Refund** | `USD` | `SALAM_ADVANCE` (`1220`) | `FUND_SOURCE` | `remainingAdvance` | Restores contract to `DEFAULTED` |
| **Undo Cancellation Refund** | `SPEC_UNIT` | `SALAM_SPEC_CONTROL` (`1225`) | `SALAM_SPEC_MEMO` (`9210`) | `remainingQty` | Restores `SPEC_UNIT` obligation |

---

### 5. Concrete Numerical Golden Test Vectors

#### `GV-09-01`: Upfront Salam Capital Advance & Mirror Reversal
- **Pre-State:** `businessDate = "2026-01-10"`, `GL(1110, USD) = 20000000n` (`$200,000.00`), `GL(1220, USD) = 0n`, `GL(1225, SPEC_UNIT) = 0n`, `GL(9210, SPEC_UNIT) = 0n`. Seller `PT Agro Nusantara` is `ACTIVE`.
- **Input (`SALAM_CONTRACT:EXECUTE_ADVANCE`):** `totalAdvanceMinor = 1000000n` (`$10,000.00`), `contractedQtyMinor = 1000000n` (`1,000.000 SPEC_UNIT` of `SKU-RICE-PREM`), `maturityDate = "2026-04-10"`, `paymentType = "CASH"`.
- **Expected Journal Legs:**
  - `USD`: `DR 1220 = 1000000n`, `CR 1110 = 1000000n` (Delta = `0n`).
  - `SPEC_UNIT`: `DR 1225 = 1000000n`, `CR 9210 = 1000000n` (Delta = `0n`).
- **Expected Post-State:** `status = "ACTIVE"`, `GL(1110, USD) = 19000000n`, `GL(1220, USD) = 1000000n`, `GL(1225, SPEC_UNIT) = 1000000n`, `GL(9210, SPEC_UNIT) = 1000000n`, `GL(1910, *) = 0n`.
- **Mirror Reversal Assertion:** Executing `JOURNAL:REVERSE` emits `DR 1110 / CR 1220` (`1000000n` USD) and `DR 9210 / CR 1225` (`1000000n` SPEC_UNIT), restoring all 4 accounts to exact pre-state balances.

#### `GV-09-02`: Non-Divisible 3-Tranche Partial & Final Delivery into `1420` (Zero Rounding Leak Proof)
- **Pre-State:** Active Salam contract with `totalAdvanceMinor = 1000000n` (`$10,000.00`), `contractedQtyMinor = 3000n` (`3.000 SPEC_UNIT`), `deliveredQtyMinor = 0n`, `settledAdvanceMinor = 0n`.
- **Step 1 (Delivery #1 — `q1 = 1000n`):**
  - `remainingQty = 3000n`, `remainingAdvance = 1000000n`, `isFinalDelivery = false`.
  - `c1 = (1000000n * 1000n) / 3000n = 333333n` (`$3,333.33`).
  - Legs: `USD DR 1420 = 333333n / CR 1220 = 333333n`; `SPEC_UNIT DR 9210 = 1000n / CR 1225 = 1000n`.
  - Post-Step 1: `deliveredQtyMinor = 1000n`, `settledAdvanceMinor = 333333n`, `status = "PARTIALLY_DELIVERED"`.
- **Step 2 (Delivery #2 — `q2 = 1000n`):**
  - `remainingQty = 2000n`, `remainingAdvance = 666667n`, `isFinalDelivery = false`.
  - `c2 = (666667n * 1000n) / 2000n = 333333n` (`$3,333.33`).
  - Legs: `USD DR 1420 = 333333n / CR 1220 = 333333n`; `SPEC_UNIT DR 9210 = 1000n / CR 1225 = 1000n`.
  - Post-Step 2: `deliveredQtyMinor = 2000n`, `settledAdvanceMinor = 666666n`, `status = "PARTIALLY_DELIVERED"`.
- **Step 3 (Final Delivery #3 — `q3 = 1000n`):**
  - `remainingQty = 1000n === q3` -> `isFinalDelivery = true`.
  - `c3 = remainingAdvance = 1000000n - 666666n = 333334n` (`$3,333.34`).
  - Legs: `USD DR 1420 = 333334n / CR 1220 = 333334n`; `SPEC_UNIT DR 9210 = 1000n / CR 1225 = 1000n`.
- **Final Assertions:** `c1 + c2 + c3 = 333333n + 333333n + 333334n = 1000000n`; `status = "FULFILLED"`; `GL(1220, USD) = 0n`; `GL(1225, SPEC_UNIT) = 0n`; `GL(9210, SPEC_UNIT) = 0n`; `GL(1910, *) = 0n`; `GL(1420, USD) = 1000000n === SUM(inventory_items WHERE sourceType='SALAM_DELIVERY')`.

#### `GV-09-03`: Spot Resale of Delivered Salam Inventory (`R > c`, `R === c`, `R < c`)
- **Pre-State:** Three identical `SALAM_DELIVERY` lots in `1420`, each holding `500000n` (`500.000 SPEC_UNIT`) with cost basis `c = 500000n` (`$5,000.00`).
- **Case A — Profit (`R = 575000n` = `$5,750.00`, `CASH`):**
  - Legs: `DR 1110 = 575000n`, `CR 1420 = 500000n`, `CR 4120 = 75000n`.
  - Assertions: `realizedGainMinor = 75000n`, `realizedLossMinor = 0n`, `DR === CR === 575000n`.
- **Case B — Break-Even (`R = 500000n` = `$5,000.00`, `WIRE`):**
  - Legs: `DR 1140 = 500000n`, `CR 1420 = 500000n` (strictly 2 legs; zero `4120` or `5230` leg emitted).
  - Assertions: `realizedGainMinor = 0n`, `realizedLossMinor = 0n`, `legs.length === 2`.
- **Case C — Loss (`R = 460000n` = `$4,600.00`, `CASH`):**
  - Legs: `DR 1110 = 460000n`, `DR 5230 = 40000n`, `CR 1420 = 500000n`.
  - Assertions: `realizedGainMinor = 0n`, `realizedLossMinor = 40000n`, `DR === CR === 500000n`.

#### `GV-09-04`: Partial Delivery -> Maturity Extension -> Delivery Default -> Cancellation Refund
- **Pre-State:** Active Salam `SLM-DEF-01` (`P = 1000000n`, `Q = 1000000n`, `maturityDate = "2026-06-30"`).
- **Step 1 (Partial Delivery on `"2026-06-15"`):** `q1 = 400000n` -> `c1 = 400000n` moved `1220 -> 1420`; `remainingQty = 600000n`, `remainingAdvance = 600000n`, `status = "PARTIALLY_DELIVERED"`.
- **Step 2 (Extension on `"2026-06-29"`):** `SALAM_CONTRACT:EXTEND_MATURITY` with `newMaturityDate = "2026-07-31"` -> `status = "EXTENDED"`, `extensionCount = 1`, zero GL entries.
- **Step 3 (Premature Default Rejected on `"2026-07-31"`):** `DECLARE_DEFAULT` throws `422 SALAM_NOT_YET_MATURED`.
- **Step 4 (Valid Default on `"2026-08-01"`):** `DECLARE_DEFAULT` transitions `status = "DEFAULTED"`, `defaultDeclaredDate = "2026-08-01"`.
- **Step 5 (Cancellation Refund via `WIRE` on `"2026-08-02"`):** `SALAM_CONTRACT:CANCEL_REFUND` posts:
  - `USD`: `DR 1140 = 600000n`, `CR 1220 = 600000n`.
  - `SPEC_UNIT`: `DR 9210 = 600000n`, `CR 1225 = 600000n`.
- **Final Assertions:** `status = "CANCELLED_REFUNDED"`, `settledAdvanceMinor = 400000n`, `refundedAdvanceMinor = 600000n`, `deliveredQtyMinor = 400000n`, `cancelledQtyMinor = 600000n`, `GL(1220) = 0n`, `GL(1225) = 0n`, `GL(9210) = 0n`, `GL(1420) = 400000n`.

#### `GV-09-05`: Parallel Salam Decoupling Invariant
- **Pre-State:** Original Salam `SLM-ORIG-01` (Bank as Buyer from `Party_A`, `DEFAULTED` on `600000n` units) and Parallel Salam `SLM-PAR-01` (`salamRole = "BANK_AS_SELLER_PARALLEL"`, Bank as Seller to `Party_B`, `parallelSourceContractId = "SLM-ORIG-01"`, `status = "ACTIVE"`).
- **Test 1 (Same Counterparty Creation Blocked):** Attempting `EXECUTE_ADVANCE` with `salamRole = "BANK_AS_SELLER_PARALLEL"`, `parallelSourceContractId = "SLM-ORIG-01"`, and `buyerPartyId = "Party_A"` throws `422 PARALLEL_SALAM_SAME_COUNTERPARTY_FORBIDDEN`.
- **Test 2 (Cross-Contract Default Offset Blocked):** Attempting `CANCEL_REFUND` on `SLM-PAR-01` citing `reason = "ORIGINAL_SALAM_DEFAULT"` throws `422 PARALLEL_SALAM_DECOUPLING_VIOLATION`, leaving `SLM-PAR-01` in `ACTIVE` status with its full `SPEC_UNIT` obligation intact.

## Canonical Cross-Spec Contract Addendum (V3 Rev 2 Harmonized)
- **`prepareJournalEntryTx` Canonical Input:** Passes `{ idempotencyKey, sourceModule: "salam", sourceEntityId: contract.contractId, description, effectiveDate: ctx.businessDate, legs }` with `assetCode` on every leg (`"USD"` or `"SPEC_UNIT"`).
- **Canonical Inventory Hooks:** Calls `prepareReceiveSalamInventoryTx(tx, ctx, { batchId: `SLM-LOT-${input.contractId}-${deliverySeq}`, sku, itemName, warehouseId, qtyMinor, costMinor, sourceContractId })` and `prepareConsumeOwnedInventoryTx(tx, ctx, { lotId, qtyMinor })`.
- **Canonical Deposit Hooks:** Passes `{ accountId, amountMinor, expectedAssetCode: "USD", referenceId, note, journalEntryId }` to `prepareDebitDepositTx` / `prepareCreditDepositTx`.
