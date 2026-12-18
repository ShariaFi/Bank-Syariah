# 06 — Procurement & Verified Bank-Owned Inventory (V3 Full-Depth Specification)

**Module Path:** `src/modules/procurement/` (`import "server-only"`)  
**Domain Provenance:** Islamic Banking Shariah Possession (`Qabd`) & Ownership Chain (Purchase Order -> Goods Receipt Note -> Verified Warehouse Inventory Lot -> Murabaha Sale / Salam Delivery Capitalization).  
**Canonical Command Keys:** `PROCUREMENT_PO:CREATE`, `PROCUREMENT_PO:APPROVE`, `PROCUREMENT_PO:RECEIVE_GOODS`, `PROCUREMENT_PO:SETTLE_SUPPLIER`, `PROCUREMENT_PO:CANCEL`  
**Unified Quantity Scale:** Every quantity (`orderedQtyMinor`, `receivedQtyMinor`, `rejectedQtyMinor`, `ownedQtyMinor`, `reservedQtyMinor`, `qtyMinor`) uses **`SPEC_UNIT` scale 3 (`1000n = 1.000 unit`)**. Monetary costs use **`USD` scale 2 (`100n = $1.00`)**.

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Core Enums & Primitive Types

```ts
// src/modules/procurement/types.ts
import "server-only";

export type PurchaseOrderStatus =
  | "DRAFT"
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "PARTIALLY_RECEIVED"
  | "RECEIVED"
  | "SETTLED"
  | "REJECTED"
  | "CANCELLED";

export type InventorySourceType = "PROCUREMENT" | "SALAM_DELIVERY";

export type InventorySourceGlRole = "INVENTORY_ASSET" | "SALAM_INVENTORY";

export type InventoryLotStatus = "AVAILABLE" | "DEPLETED" | "QUARANTINED";

export type SupplierSettlementChannel = "CASH_VAULT" | "WIRE";
```

### 1.2 Purchase Order, GRN, Settlement & Inventory Lot Schemas

```ts
export interface PurchaseOrderDoc {
  poId: string; // Document ID: e.g. "PO-2026-0001"
  officeId: string;
  productCode: "PROC-STD"; // Resolved dynamically via Spec 04
  supplierPartyId: string; // Must be VERIFIED SUPPLIER
  sku: string; // e.g. "LAPTOP-PRO-16"
  batchId: string; // Lot batch identifier assigned on receipt, e.g. "BATCH-2026-Q4-A"
  itemName: string;
  warehouseId: string; // e.g. "WH-MAIN-01"
  orderedQtyMinor: string; // SPEC_UNIT scale 3 (1000n = 1.000 unit)
  receivedQtyMinor: string; // Cumulative accepted qty (SPEC_UNIT scale 3)
  rejectedQtyMinor: string; // Cumulative rejected/damaged qty (non-ledger audit count)
  unitCostMinor: string; // USD scale 2 per 1.000 unit (1000n SPEC_UNIT)
  orderedTotalCostMinor: string; // USD scale 2: exact total contract value
  receivedTotalCostMinor: string; // USD scale 2: cumulative capitalized GRN cost
  settledAmountMinor: string; // USD scale 2: cumulative cash/wire paid to supplier
  status: PurchaseOrderStatus;
  grnIds: string[];
  settlementIds: string[];
  createdByUserId: string;
  approvedByUserId: string | null;
  approvedAtUtc: string | null;
  cancelOrRejectReason: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}

export interface GoodsReceiptNoteDoc {
  grnId: string; // Document ID: e.g. "GRN-2026-0001"
  poId: string;
  officeId: string;
  warehouseId: string;
  lotId: string; // Target inventory_lots/{lotId}
  sku: string;
  batchId: string;
  acceptedQtyMinor: string; // SPEC_UNIT scale 3 (>= 0n)
  rejectedQtyMinor: string; // SPEC_UNIT scale 3 (>= 0n); zero ledger impact
  rejectionReason: string | null; // Required when rejectedQtyMinor > 0n
  receiptCostMinor: string; // USD scale 2; "0" when acceptedQtyMinor === "0"
  journalId: string | null; // Null when acceptedQtyMinor === "0" (pure inspection rejection)
  reversed: boolean;
  reversalJournalId: string | null;
  receivedByUserId: string;
  receivedAtUtc: string;
}

export interface SupplierSettlementDoc {
  settlementId: string; // Document ID: e.g. "SET-2026-0001"
  poId: string;
  officeId: string;
  supplierPartyId: string;
  paymentType: SupplierSettlementChannel; // "CASH_VAULT" -> 1110, "WIRE" -> 1140
  amountMinor: string; // USD scale 2
  journalId: string;
  reversed: boolean;
  reversalJournalId: string | null;
  settledByUserId: string;
  settledAtUtc: string;
}

export interface InventoryLotDoc {
  /**
   * Deterministic lot key: `${officeId}__${warehouseId}__${sku}__${batchId}`
   * Isolates stock ownership by branch office, physical warehouse, SKU, and batch.
   */
  lotId: string;
  officeId: string;
  warehouseId: string;
  sku: string;
  batchId: string;
  itemName: string;
  sourceType: InventorySourceType; // "PROCUREMENT" | "SALAM_DELIVERY"
  sourceGlRole: InventorySourceGlRole; // "INVENTORY_ASSET" (1410) | "SALAM_INVENTORY" (1420)
  ownedQtyMinor: string; // SPEC_UNIT scale 3 (Bank-owned legal stock)
  reservedQtyMinor: string; // SPEC_UNIT scale 3 (Earmarked for pending contracts)
  totalCostMinor: string; // USD scale 2 (Exact remaining carrying cost)
  weightedAvgUnitCostMinor: string; // USD scale 2 per 1.000 unit: (totalCost * 1000n) / ownedQty
  status: InventoryLotStatus;
  createdAtUtc: string;
  updatedAtUtc: string;
  version: number;
}
```

### 1.3 Command Inputs & Pinned 2-Phase Composable Exports

```ts
export interface CreatePurchaseOrderInput {
  poId?: string;
  supplierPartyId: string;
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  orderedQtyMinor: string; // Positive SPEC_UNIT scale 3
  unitCostMinor?: string; // Optional if orderedTotalCostMinor provided
  orderedTotalCostMinor: string; // Positive USD scale 2 (authoritative total PO price)
  submitForApproval?: boolean; // true -> PENDING_APPROVAL, false -> DRAFT
}

export interface ApprovePurchaseOrderInput {
  poId: string;
  decision: "APPROVE" | "REJECT";
  reason?: string;
  expectedVersion?: number;
}

export interface ReceiveGoodsInput {
  grnId?: string;
  poId: string;
  acceptedQtyMinor: string; // SPEC_UNIT scale 3 (>= 0n)
  rejectedQtyMinor: string; // SPEC_UNIT scale 3 (>= 0n)
  rejectionReason?: string;
  expectedPoVersion?: number;
}

export interface SettleSupplierInput {
  settlementId?: string;
  poId: string;
  amountMinor: string; // Positive USD scale 2
  paymentType: SupplierSettlementChannel;
  expectedPoVersion?: number;
}

export interface ConsumeOwnedInventoryInput {
  lotId: string;
  qtyMinor: bigint; // Positive SPEC_UNIT scale 3
}

export interface PreparedConsumeInventory {
  lot: InventoryLotDoc;
  costMinor: bigint; // Exact BigInt carrying cost (final unit absorbs exact remaining totalCostMinor)
  sourceGlRole: InventorySourceGlRole; // "INVENTORY_ASSET" | "SALAM_INVENTORY"
  commit: (tx: FirebaseFirestore.Transaction) => void;
}

export interface ReceiveSalamInventoryInput {
  sku: string;
  batchId: string;
  itemName: string;
  warehouseId: string;
  qtyMinor: bigint; // Positive SPEC_UNIT scale 3
  costMinor: bigint; // Positive USD scale 2
}

export interface PreparedReceiveSalamInventory {
  lotId: string;
  lot: InventoryLotDoc;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}
```

### 1.4 Firestore Collections, Query Patterns & Serialization Rules

| Collection Path | Document ID | Purpose | Query Pattern (Zero Composite Indexes) |
| --- | --- | --- | --- |
| `purchase_orders` | `{poId}` | Procurement commitments & payable/receipt tracking | Single-field equality on `officeId` or `supplierPartyId` + in-memory `status` filter & `createdAtUtc` sort |
| `goods_receipt_notes` | `{grnId}` | Immutable inspection & receipt records (accepted + rejected) | Single-field equality on `poId` + in-memory `receivedAtUtc` desc sort |
| `supplier_settlements` | `{settlementId}` | Partial & full AP settlements | Single-field equality on `poId` + in-memory `settledAtUtc` desc sort |
| `inventory_lots` | `{officeId}__{warehouseId}__{sku}__{batchId}` | Verified Bank-owned warehouse stock (`Qabd`) | Direct deterministic document ID lookup or single-field `officeId` query + in-memory `status`/`sku`/`sourceType` filter |

- **BigInt Serialization:** All `bigint` fields are persisted as decimal strings in Firestore and serialized via `serializeBigInts<T>(data)` across Server Actions and API responses.
- **Maker-Checker Gate:** `PROCUREMENT_PO:SETTLE_SUPPLIER` enforces Maker-Checker approval whenever `amountMinor >= 1000000n` (`$10,000.00 USD`).

---

## 2. Complete State Transition Matrix

### 2.1 Purchase Order Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> DRAFT : PROCUREMENT_PO_CREATE (submit=false)
    [*] --> PENDING_APPROVAL : PROCUREMENT_PO_CREATE (submit=true)
    DRAFT --> PENDING_APPROVAL : PROCUREMENT_PO_APPROVE (submit)
    DRAFT --> CANCELLED : PROCUREMENT_PO_CANCEL
    PENDING_APPROVAL --> APPROVED : PROCUREMENT_PO_APPROVE (APPROVE)
    PENDING_APPROVAL --> REJECTED : PROCUREMENT_PO_APPROVE (REJECT)
    PENDING_APPROVAL --> CANCELLED : PROCUREMENT_PO_CANCEL
    APPROVED --> CANCELLED : PROCUREMENT_PO_CANCEL (receivedQty == 0)
    APPROVED --> PARTIALLY_RECEIVED : PROCUREMENT_PO_RECEIVE_GOODS (accepted < ordered)
    APPROVED --> RECEIVED : PROCUREMENT_PO_RECEIVE_GOODS (accepted == ordered)
    PARTIALLY_RECEIVED --> PARTIALLY_RECEIVED : PROCUREMENT_PO_RECEIVE_GOODS (cumulative < ordered)
    PARTIALLY_RECEIVED --> RECEIVED : PROCUREMENT_PO_RECEIVE_GOODS (cumulative == ordered)
    RECEIVED --> SETTLED : PROCUREMENT_PO_SETTLE_SUPPLIER (settled == receivedTotalCost)
    PARTIALLY_RECEIVED --> APPROVED : GRN_UNDO (cumulative returns to 0)
    RECEIVED --> PARTIALLY_RECEIVED : GRN_UNDO (cumulative < ordered)
    SETTLED --> RECEIVED : SETTLEMENT_REVERSAL (settled < receivedTotalCost)
```

### 2.2 Purchase Order Transition Matrix

| From State | To State | Command Key | Guard Conditions | Error Code on Failure |
| --- | --- | --- | --- | --- |
| `(none)` | `DRAFT` / `PENDING_APPROVAL` | `PROCUREMENT_PO:CREATE` | `assertVerifiedSupplierTx` passes; `orderedQtyMinor > 0n`; `orderedTotalCostMinor > 0n` | `SUPPLIER_NOT_VERIFIED`, `PO_INVALID_QUANTITY_OR_COST` |
| `PENDING_APPROVAL` | `APPROVED` | `PROCUREMENT_PO:APPROVE` | Supplier still `VERIFIED`; approver `!== createdByUserId` when maker-checker enabled | `SUPPLIER_NOT_VERIFIED`, `SELF_APPROVAL_FORBIDDEN` |
| `PENDING_APPROVAL` | `REJECTED` | `PROCUREMENT_PO:APPROVE` | Non-empty rejection reason | `PO_REASON_REQUIRED` |
| `DRAFT` / `PENDING_APPROVAL` / `APPROVED` | `CANCELLED` | `PROCUREMENT_PO:CANCEL` | `receivedQtyMinor === 0n` AND `settledAmountMinor === 0n` | `PO_ALREADY_HAS_RECEIPTS`, `PO_ALREADY_HAS_SETTLEMENTS` |
| `APPROVED` / `PARTIALLY_RECEIVED` | `PARTIALLY_RECEIVED` | `PROCUREMENT_PO:RECEIVE_GOODS` | `acceptedQtyMinor >= 0n`, `rejectedQtyMinor >= 0n`, `accepted + rejected > 0n`, `received + accepted < ordered` | `GRN_ZERO_QTY`, `GRN_EXCEEDS_ORDERED_QTY`, `GRN_REJECTION_REASON_REQUIRED` |
| `APPROVED` / `PARTIALLY_RECEIVED` | `RECEIVED` | `PROCUREMENT_PO:RECEIVE_GOODS` | `received + accepted === ordered` | `GRN_EXCEEDS_ORDERED_QTY` |
| `PARTIALLY_RECEIVED` / `RECEIVED` | `PARTIALLY_RECEIVED` / `RECEIVED` | `PROCUREMENT_PO:SETTLE_SUPPLIER` | `0n < amountMinor <= (receivedTotalCostMinor - settledAmountMinor)` (partial settlement) | `SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE`, `SETTLEMENT_INVALID_AMOUNT` |
| `RECEIVED` | `SETTLED` | `PROCUREMENT_PO:SETTLE_SUPPLIER` | `settledAmountMinor + amountMinor === receivedTotalCostMinor` AND `receivedQtyMinor === orderedQtyMinor` | `SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE` |
| `SETTLED` | `RECEIVED` | `JOURNAL:REVERSE` (Settlement Undo) | Reverses unreversed settlement; `newSettled < receivedTotalCostMinor` | `SETTLEMENT_ALREADY_REVERSED` |
| `RECEIVED` / `PARTIALLY_RECEIVED` | `PARTIALLY_RECEIVED` / `APPROVED` | `JOURNAL:REVERSE` (GRN Undo) | Unconsumed lot qty `>= grn.acceptedQtyMinor` AND unsettled payable `>= grn.receiptCostMinor` | `GRN_REVERSAL_INVENTORY_ALREADY_CONSUMED`, `GRN_REVERSAL_EXCEEDS_UNSETTLED_PAYABLE` |

### 2.3 Inventory Lot Lifecycle Matrix

| From State | To State | Trigger | Guard Conditions | Error Code |
| --- | --- | --- | --- | --- |
| `(none)` | `AVAILABLE` | `PROCUREMENT_PO:RECEIVE_GOODS` or `prepareReceiveSalamInventoryTx` | `qtyMinor > 0n`, `costMinor > 0n` | `INVENTORY_INVALID_DELTA` |
| `AVAILABLE` | `AVAILABLE` | `prepareConsumeOwnedInventoryTx` (partial) | `0n < qtyMinor < (ownedQtyMinor - reservedQtyMinor)` | `INVENTORY_INSUFFICIENT_OWNED_QTY` |
| `AVAILABLE` | `DEPLETED` | `prepareConsumeOwnedInventoryTx` (full) | `qtyMinor === ownedQtyMinor` AND `reservedQtyMinor === 0n` | `INVENTORY_INSUFFICIENT_OWNED_QTY` |
| `DEPLETED` | `AVAILABLE` | Reversal / Restock into same lot | `qtyMinor > 0n` | `INVENTORY_INVALID_DELTA` |

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### 3.1 Goods Receipt Note (`PROCUREMENT_PO:RECEIVE_GOODS`)

Supports **Full Receipt**, **Partial Receipt**, and **Rejected / Damaged Inspection** (zero-ledger logging for damaged units; damaged units do NOT consume remaining deliverable quantity so the supplier can redeliver replacements).

```ts
// src/modules/procurement/procurement-service.ts
import "server-only";

export async function receiveGoodsTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ReceiveGoodsInput
): Promise<{
  po: PurchaseOrderDoc;
  grn: GoodsReceiptNoteDoc;
  lot: InventoryLotDoc | null;
  journalId: string | null;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}> {
  // === PHASE 1: ALL READS FIRST ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(input.poId);
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError("PO_NOT_FOUND", 404, `Purchase Order ${input.poId} not found.`);
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  const lotId = `${po.officeId}__${po.warehouseId}__${po.sku}__${po.batchId}`;
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(lotId);
  const lotSnap = await tx.get(lotRef);
  const existingLot = lotSnap.exists ? (lotSnap.data() as InventoryLotDoc) : null;

  const acceptedQty = BigInt(input.acceptedQtyMinor);
  const rejectedQty = BigInt(input.rejectedQtyMinor);

  // === PHASE 2: VALIDATION & EXACT BIGINT COSTING ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError("PO_OFFICE_MISMATCH", 422, `PO ${po.poId} belongs to ${po.officeId}, active office is ${ctx.officeId}.`);
  }
  if (input.expectedPoVersion !== undefined && po.version !== input.expectedPoVersion) {
    throw new BankingError("CONCURRENCY_CONFLICT", 409, `Expected PO version ${input.expectedPoVersion}, found ${po.version}.`);
  }
  if (po.status !== "APPROVED" && po.status !== "PARTIALLY_RECEIVED") {
    throw new BankingError("PO_INVALID_STATE_TRANSITION", 422, `Cannot receive goods when PO status is ${po.status}.`);
  }
  if (acceptedQty < 0n || rejectedQty < 0n || acceptedQty + rejectedQty === 0n) {
    throw new BankingError("GRN_ZERO_QTY", 400, "acceptedQtyMinor and rejectedQtyMinor must be non-negative and sum > 0.");
  }
  if (rejectedQty > 0n && (!input.rejectionReason || input.rejectionReason.trim().length < 3)) {
    throw new BankingError("GRN_REJECTION_REASON_REQUIRED", 400, "rejectionReason is required when rejectedQtyMinor > 0.");
  }

  const orderedQty = BigInt(po.orderedQtyMinor);
  const prevReceivedQty = BigInt(po.receivedQtyMinor);
  const prevRejectedQty = BigInt(po.rejectedQtyMinor);
  const orderedTotalCost = BigInt(po.orderedTotalCostMinor);
  const prevReceivedCost = BigInt(po.receivedTotalCostMinor);

  const nextReceivedQty = prevReceivedQty + acceptedQty;
  if (nextReceivedQty > orderedQty) {
    throw new BankingError("GRN_EXCEEDS_ORDERED_QTY", 422, `Cumulative accepted qty ${nextReceivedQty} exceeds ordered qty ${orderedQty}.`
    );
  }

  // Exact BigInt cost allocation with final-receipt remainder absorption (ZERO ghost cents!)
  let receiptCostMinor = 0n;
  if (acceptedQty > 0n) {
    if (nextReceivedQty === orderedQty) {
      receiptCostMinor = orderedTotalCost - prevReceivedCost;
    } else {
      receiptCostMinor = (orderedTotalCost * acceptedQty) / orderedQty;
    }
  }

  // Resolve GLs and prepare 4-leg atomic journal ONLY when acceptedQty > 0n
  let preparedJournal: PreparedJournalEntry | null = null;
  let nextLot: InventoryLotDoc | null = existingLot;
  const grnId = input.grnId ?? generateDeterministicId("GRN", ctx.idempotencyKey);

  if (acceptedQty > 0n) {
    if (existingLot && existingLot.sourceType !== "PROCUREMENT") {
      throw new BankingError("INVENTORY_LOT_SOURCE_MISMATCH", 422, `Lot ${lotId} has sourceType ${existingLot.sourceType}; cannot merge PROCUREMENT stock.`
      );
    }

    const resolvedGls = await batchResolveProductGlsTx(tx, ctx, po.productCode, [
      { key: "GIT", role: "GOODS_IN_TRANSIT" },
      { key: "AP", role: "SUPPLIER_PAYABLE" },
      { key: "INV", role: "INVENTORY_ASSET" },
    ]);

    preparedJournal = await prepareJournalEntryTx(tx, ctx, {
      idempotencyKey: ctx.idempotencyKey ?? `je:grn:${grnId}`,
      officeId: po.officeId,
      effectiveDate: ctx.businessDate,
      sourceModule: "procurement",
      sourceEntityId: grnId,
      description: `GRN ${grnId} for PO ${po.poId} (${po.sku}, accepted=${acceptedQty} minor units)`,
      legs: [
        // Leg Pair 1: Record supplier liability & Goods-in-Transit clearing
        { glCode: resolvedGls.GIT.glCode, assetCode: "USD", side: "DEBIT", amountMinor: receiptCostMinor },
        { glCode: resolvedGls.AP.glCode, assetCode: "USD", side: "CREDIT", amountMinor: receiptCostMinor },
        // Leg Pair 2: Clear Goods-in-Transit into Bank-Owned Warehouse Inventory
        { glCode: resolvedGls.INV.glCode, assetCode: "USD", side: "DEBIT", amountMinor: receiptCostMinor },
        { glCode: resolvedGls.GIT.glCode, assetCode: "USD", side: "CREDIT", amountMinor: receiptCostMinor },
      ],
    });

    const nextOwnedQty = (existingLot ? BigInt(existingLot.ownedQtyMinor) : 0n) + acceptedQty;
    const nextLotTotalCost = (existingLot ? BigInt(existingLot.totalCostMinor) : 0n) + receiptCostMinor;
    const nextWeightedAvg = (nextLotTotalCost * 1000n) / nextOwnedQty;

    nextLot = {
      lotId,
      officeId: po.officeId,
      warehouseId: po.warehouseId,
      sku: po.sku,
      batchId: po.batchId,
      itemName: po.itemName,
      sourceType: "PROCUREMENT",
      sourceGlRole: "INVENTORY_ASSET",
      ownedQtyMinor: nextOwnedQty.toString(),
      reservedQtyMinor: existingLot ? existingLot.reservedQtyMinor : "0",
      totalCostMinor: nextLotTotalCost.toString(),
      weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
      status: "AVAILABLE",
      createdAtUtc: existingLot ? existingLot.createdAtUtc : ctx.nowIso,
      updatedAtUtc: ctx.nowIso,
      version: existingLot ? existingLot.version + 1 : 1,
    };
  }

  const nextStatus: PurchaseOrderStatus =
    nextReceivedQty === orderedQty
      ? "RECEIVED"
      : nextReceivedQty > 0n
        ? "PARTIALLY_RECEIVED"
        : po.status;

  const nextPo: PurchaseOrderDoc = {
    ...po,
    receivedQtyMinor: nextReceivedQty.toString(),
    rejectedQtyMinor: (prevRejectedQty + rejectedQty).toString(),
    receivedTotalCostMinor: (prevReceivedCost + receiptCostMinor).toString(),
    status: nextStatus,
    grnIds: [...po.grnIds, grnId],
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const grnDoc: GoodsReceiptNoteDoc = {
    grnId,
    poId: po.poId,
    officeId: po.officeId,
    warehouseId: po.warehouseId,
    lotId,
    sku: po.sku,
    batchId: po.batchId,
    acceptedQtyMinor: acceptedQty.toString(),
    rejectedQtyMinor: rejectedQty.toString(),
    rejectionReason: rejectedQty > 0n ? input.rejectionReason!.trim() : null,
    receiptCostMinor: receiptCostMinor.toString(),
    journalId: preparedJournal ? preparedJournal.entryId : null,
    reversed: false,
    reversalJournalId: null,
    receivedByUserId: ctx.actorId,
    receivedAtUtc: ctx.nowIso,
  };

  const grnRef = epochColFromCtx(db, ctx, "goods_receipt_notes").doc(grnId);

  // === PHASE 3: COMMIT CLOSURE (WRITES ONLY) ===
  return {
    po: nextPo,
    grn: grnDoc,
    lot: nextLot,
    journalId: preparedJournal ? preparedJournal.entryId : null,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      if (preparedJournal) {
        preparedJournal.commit(writeTx);
      }
      if (nextLot && acceptedQty > 0n) {
        writeTx.set(lotRef, nextLot);
      }
      writeTx.set(grnRef, grnDoc);
      writeTx.set(poRef, nextPo);
    },
  };
}
```

### 3.2 Supplier Settlement (`PROCUREMENT_PO:SETTLE_SUPPLIER`)

```ts
export async function settleSupplierTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: SettleSupplierInput
): Promise<{
  po: PurchaseOrderDoc;
  settlement: SupplierSettlementDoc;
  journalId: string;
  commit: (tx: FirebaseFirestore.Transaction) => void;
}> {
  // === PHASE 1: READS ===
  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(input.poId);
  const poSnap = await tx.get(poRef);
  if (!poSnap.exists) {
    throw new BankingError("PO_NOT_FOUND", 404, `Purchase Order ${input.poId} not found.`);
  }
  const po = poSnap.data() as PurchaseOrderDoc;

  const amountMinor = BigInt(input.amountMinor);

  // === PHASE 2: VALIDATION ===
  if (po.officeId !== ctx.officeId) {
    throw new BankingError("PO_OFFICE_MISMATCH", 422, `PO ${po.poId} belongs to ${po.officeId}.`);
  }
  if (input.expectedPoVersion !== undefined && po.version !== input.expectedPoVersion) {
    throw new BankingError("CONCURRENCY_CONFLICT", 409, `Expected PO version ${input.expectedPoVersion}, found ${po.version}.`);
  }
  if (po.status !== "PARTIALLY_RECEIVED" && po.status !== "RECEIVED") {
    throw new BankingError("PO_INVALID_STATE_TRANSITION", 422, `Cannot settle PO in status ${po.status}.`);
  }
  if (amountMinor <= 0n) {
    throw new BankingError("SETTLEMENT_INVALID_AMOUNT", 400, "Settlement amount must be strictly positive.");
  }

  const receivedTotalCost = BigInt(po.receivedTotalCostMinor);
  const prevSettled = BigInt(po.settledAmountMinor);
  const outstandingPayable = receivedTotalCost - prevSettled;

  if (amountMinor > outstandingPayable) {
    throw new BankingError("SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE", 422, `Requested settlement ${amountMinor} exceeds unsettled received payable ${outstandingPayable}.`
    );
  }

  const resolvedGls = await batchResolveProductGlsTx(tx, ctx, po.productCode, [
    { key: "AP", role: "SUPPLIER_PAYABLE" },
    {
      key: "FUND",
      role: "FUND_SOURCE",
      options: input.paymentType === "WIRE" ? { paymentType: "WIRE" } : {},
    },
  ]);

  const settlementId = input.settlementId ?? generateDeterministicId("SET", ctx.idempotencyKey);

  const preparedJournal = await prepareJournalEntryTx(tx, ctx, {
    idempotencyKey: ctx.idempotencyKey ?? `je:settle:${settlementId}`,
    officeId: po.officeId,
    effectiveDate: ctx.businessDate,
    sourceModule: "procurement",
    sourceEntityId: settlementId,
    description: `Supplier settlement ${settlementId} for PO ${po.poId} via ${input.paymentType}`,
    legs: [
      { glCode: resolvedGls.AP.glCode, assetCode: "USD", side: "DEBIT", amountMinor },
      { glCode: resolvedGls.FUND.glCode, assetCode: "USD", side: "CREDIT", amountMinor },
    ],
  });

  const nextSettled = prevSettled + amountMinor;
  const nextStatus: PurchaseOrderStatus =
    po.status === "RECEIVED" && nextSettled === receivedTotalCost ? "SETTLED" : po.status;

  const nextPo: PurchaseOrderDoc = {
    ...po,
    settledAmountMinor: nextSettled.toString(),
    status: nextStatus,
    settlementIds: [...po.settlementIds, settlementId],
    updatedAtUtc: ctx.nowIso,
    version: po.version + 1,
  };

  const settlementDoc: SupplierSettlementDoc = {
    settlementId,
    poId: po.poId,
    officeId: po.officeId,
    supplierPartyId: po.supplierPartyId,
    paymentType: input.paymentType,
    amountMinor: amountMinor.toString(),
    journalId: preparedJournal.entryId,
    reversed: false,
    reversalJournalId: null,
    settledByUserId: ctx.actorId,
    settledAtUtc: ctx.nowIso,
  };

  const settlementRef = epochColFromCtx(db, ctx, "supplier_settlements").doc(settlementId);

  // === PHASE 3: COMMIT ===
  return {
    po: nextPo,
    settlement: settlementDoc,
    journalId: preparedJournal.entryId,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      preparedJournal.commit(writeTx);
      writeTx.set(settlementRef, settlementDoc);
      writeTx.set(poRef, nextPo);
    },
  };
}
```

### 3.3 Composable 2-Phase Inventory Hooks (`inventory-service.ts`)

```ts
// src/modules/procurement/inventory-service.ts
import "server-only";

/**
 * Composable Phase-1/Phase-2 inventory consumption hook for Murabaha & Salam Spot Sales.
 * ZERO writes in prepare phase; caller invokes returned commit(tx) in Phase 3.
 * Exact BigInt costing invariant: when consuming the final remaining ownedQtyMinor,
 * costMinor equals the exact remaining totalCostMinor (ZERO ghost cents!).
 */
export async function prepareConsumeOwnedInventoryTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ConsumeOwnedInventoryInput
): Promise<PreparedConsumeInventory> {
  if (input.qtyMinor <= 0n) {
    throw new BankingError("INVENTORY_INVALID_DELTA", 400, "Consumption qtyMinor must be > 0.");
  }

  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(input.lotId);
  const lotSnap = await tx.get(lotRef);
  if (!lotSnap.exists) {
    throw new BankingError("INVENTORY_LOT_NOT_FOUND", 422, `Inventory lot ${input.lotId} does not exist.`);
  }
  const lot = lotSnap.data() as InventoryLotDoc;

  if (lot.officeId !== ctx.officeId) {
    throw new BankingError("INVENTORY_LOT_OFFICE_MISMATCH", 422, `Lot ${lot.lotId} belongs to office ${lot.officeId}, active office is ${ctx.officeId}.`
    );
  }
  if (lot.status !== "AVAILABLE") {
    throw new BankingError("INVENTORY_LOT_NOT_AVAILABLE", 422, `Lot ${lot.lotId} status is ${lot.status}.`);
  }

  const ownedQty = BigInt(lot.ownedQtyMinor);
  const reservedQty = BigInt(lot.reservedQtyMinor);
  const availableQty = ownedQty - reservedQty;
  const totalCost = BigInt(lot.totalCostMinor);

  if (input.qtyMinor > availableQty) {
    throw new BankingError("INVENTORY_INSUFFICIENT_OWNED_QTY", 422, `Requested qty ${input.qtyMinor} exceeds available unreserved bank-owned qty ${availableQty} on lot ${lot.lotId}.`
    );
  }

  // Exact BigInt carrying-cost calculation with final-unit remainder absorption
  const costMinor: bigint =
    input.qtyMinor === ownedQty
      ? totalCost
      : (totalCost * input.qtyMinor) / ownedQty;

  const nextOwnedQty = ownedQty - input.qtyMinor;
  const nextTotalCost = totalCost - costMinor;
  const nextWeightedAvg = nextOwnedQty > 0n ? (nextTotalCost * 1000n) / nextOwnedQty : 0n;
  const nextStatus: InventoryLotStatus = nextOwnedQty === 0n ? "DEPLETED" : "AVAILABLE";

  const nextLot: InventoryLotDoc = {
    ...lot,
    ownedQtyMinor: nextOwnedQty.toString(),
    totalCostMinor: nextTotalCost.toString(),
    weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
    status: nextStatus,
    updatedAtUtc: ctx.nowIso,
    version: lot.version + 1,
  };

  return {
    lot: nextLot,
    costMinor,
    sourceGlRole: lot.sourceGlRole,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(lotRef, nextLot);
    },
  };
}

/**
 * Composable Phase-1/Phase-2 inventory capitalization hook for Salam commodity delivery.
 * Capitalizes delivered physical commodity into GL 1420 (SALAM_INVENTORY).
 */
export async function prepareReceiveSalamInventoryTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: ReceiveSalamInventoryInput
): Promise<PreparedReceiveSalamInventory> {
  if (input.qtyMinor <= 0n || input.costMinor <= 0n) {
    throw new BankingError("INVENTORY_INVALID_DELTA", 400, "Salam delivery qtyMinor and costMinor must both be > 0.");
  }

  const lotId = `${ctx.officeId}__${input.warehouseId}__${input.sku}__${input.batchId}`;
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(lotId);
  const lotSnap = await tx.get(lotRef);
  const existing = lotSnap.exists ? (lotSnap.data() as InventoryLotDoc) : null;

  if (existing && existing.sourceType !== "SALAM_DELIVERY") {
    throw new BankingError("INVENTORY_LOT_SOURCE_MISMATCH", 422, `Lot ${lotId} is ${existing.sourceType}; cannot capitalize SALAM_DELIVERY into a procurement lot.`
    );
  }

  const nextOwnedQty = (existing ? BigInt(existing.ownedQtyMinor) : 0n) + input.qtyMinor;
  const nextTotalCost = (existing ? BigInt(existing.totalCostMinor) : 0n) + input.costMinor;
  const nextWeightedAvg = (nextTotalCost * 1000n) / nextOwnedQty;

  const nextLot: InventoryLotDoc = {
    lotId,
    officeId: ctx.officeId,
    warehouseId: input.warehouseId,
    sku: input.sku,
    batchId: input.batchId,
    itemName: input.itemName,
    sourceType: "SALAM_DELIVERY",
    sourceGlRole: "SALAM_INVENTORY",
    ownedQtyMinor: nextOwnedQty.toString(),
    reservedQtyMinor: existing ? existing.reservedQtyMinor : "0",
    totalCostMinor: nextTotalCost.toString(),
    weightedAvgUnitCostMinor: nextWeightedAvg.toString(),
    status: "AVAILABLE",
    createdAtUtc: existing ? existing.createdAtUtc : ctx.nowIso,
    updatedAtUtc: ctx.nowIso,
    version: existing ? existing.version + 1 : 1,
  };

  return {
    lotId,
    lot: nextLot,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      writeTx.set(lotRef, nextLot);
    },
  };
}
```

### 3.4 GRN Undo & Supplier Settlement Mirror Reversal Guards

```ts
export async function reverseGrnTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  grnId: string,
  reason: string
): Promise<{ reversalJournalId: string | null; commit: (tx: FirebaseFirestore.Transaction) => void }> {
  const grnRef = epochColFromCtx(db, ctx, "goods_receipt_notes").doc(grnId);
  const grnSnap = await tx.get(grnRef);
  if (!grnSnap.exists) throw new BankingError("GRN_NOT_FOUND", 404, `GRN ${grnId} not found.`);
  const grn = grnSnap.data() as GoodsReceiptNoteDoc;
  if (grn.reversed) throw new BankingError("GRN_ALREADY_REVERSED", 422, `GRN ${grnId} is already reversed.`);

  const poRef = epochColFromCtx(db, ctx, "purchase_orders").doc(grn.poId);
  const lotRef = epochColFromCtx(db, ctx, "inventory_lots").doc(grn.lotId);
  const [poSnap, lotSnap] = await tx.getAll(poRef, lotRef);
  const po = poSnap.data() as PurchaseOrderDoc;
  const lot = lotSnap.exists ? (lotSnap.data() as InventoryLotDoc) : null;

  const acceptedQty = BigInt(grn.acceptedQtyMinor);
  const receiptCost = BigInt(grn.receiptCostMinor);

  // Guard 1: Verify received stock has NOT already been consumed or reserved
  if (acceptedQty > 0n) {
    const availableQty = lot ? BigInt(lot.ownedQtyMinor) - BigInt(lot.reservedQtyMinor) : 0n;
    if (availableQty < acceptedQty) {
      throw new BankingError("GRN_REVERSAL_INVENTORY_ALREADY_CONSUMED", 422, `Cannot reverse GRN ${grnId}: available lot qty ${availableQty} < accepted qty ${acceptedQty}.`
      );
    }
  }

  // Guard 2: Verify reversing receiptCost does not leave settledAmount > remaining receivedTotalCost
  const remainingReceivedCost = BigInt(po.receivedTotalCostMinor) - receiptCost;
  if (BigInt(po.settledAmountMinor) > remainingReceivedCost) {
    throw new BankingError("GRN_REVERSAL_EXCEEDS_UNSETTLED_PAYABLE", 422, `Cannot reverse GRN ${grnId}: settled amount ${po.settledAmountMinor} exceeds remaining received payable ${remainingReceivedCost}. Reverse settlement first.`
    );
  }

  // Prepare mirror reversal of original 4-leg GRN journal (if acceptedQty > 0)
  const preparedReversal = grn.journalId
    ? await prepareReverseJournalEntryTx(tx, ctx, {
        originalEntryId: grn.journalId,
        idempotencyKey: ctx.idempotencyKey ?? `je:grn-rev:${grnId}`,
        reason,
      })
    : null;

  const nextReceivedQty = BigInt(po.receivedQtyMinor) - acceptedQty;
  const nextRejectedQty = BigInt(po.rejectedQtyMinor) - BigInt(grn.rejectedQtyMinor);
  const nextPoStatus: PurchaseOrderStatus = nextReceivedQty === 0n ? "APPROVED" : "PARTIALLY_RECEIVED";

  let nextLot: InventoryLotDoc | null = null;
  if (lot && acceptedQty > 0n) {
    const nextOwned = BigInt(lot.ownedQtyMinor) - acceptedQty;
    const nextCost = BigInt(lot.totalCostMinor) - receiptCost;
    nextLot = {
      ...lot,
      ownedQtyMinor: nextOwned.toString(),
      totalCostMinor: nextCost.toString(),
      weightedAvgUnitCostMinor: nextOwned > 0n ? ((nextCost * 1000n) / nextOwned).toString() : "0",
      status: nextOwned === 0n ? "DEPLETED" : "AVAILABLE",
      updatedAtUtc: ctx.nowIso,
      version: lot.version + 1,
    };
  }

  return {
    reversalJournalId: preparedReversal ? preparedReversal.reversalEntryId : null,
    commit: (writeTx: FirebaseFirestore.Transaction) => {
      if (preparedReversal) preparedReversal.commit(writeTx);
      if (nextLot) writeTx.set(lotRef, nextLot);
      writeTx.set(grnRef, {
        ...grn,
        reversed: true,
        reversalJournalId: preparedReversal ? preparedReversal.reversalEntryId : null,
      });
      writeTx.set(poRef, {
        ...po,
        receivedQtyMinor: nextReceivedQty.toString(),
        rejectedQtyMinor: nextRejectedQty.toString(),
        receivedTotalCostMinor: remainingReceivedCost.toString(),
        status: nextPoStatus,
        updatedAtUtc: ctx.nowIso,
        version: po.version + 1,
      });
    },
  };
}
```

---

## 4. Exact Debit/Credit Posting Tables (Forward & Mirror Reversals)

All GL codes are resolved dynamically from `PROC-STD` (or `SLM-AGRI-01` for Salam capitalization). Amounts are in `USD` scale 2 (`C = receiptCostMinor`, `S = settlementAmountMinor`, `K = consumedCostMinor`).

### 4.1 Forward Lifecycle Postings

| Event | Command Key | Asset | Debit Logical Role (Seeded GL) | Credit Logical Role (Seeded GL) | Net Balance Sheet Effect |
| --- | --- | --- | --- | --- | --- |
| Create / Approve / Cancel PO | `PROCUREMENT_PO:CREATE` / `APPROVE` / `CANCEL` | N/A | None (Non-financial commitment) | None | Zero ledger impact |
| GRN Inspection Rejection Only (`accepted = 0`, `rejected > 0`) | `PROCUREMENT_PO:RECEIVE_GOODS` | N/A | None (Zero-ledger audit log) | None | `po.rejectedQtyMinor += rejected` |
| GRN Acceptance (Full or Partial, `accepted > 0`) | `PROCUREMENT_PO:RECEIVE_GOODS` | `USD` | 1. `GOODS_IN_TRANSIT` (`1430`) `C`<br>2. `INVENTORY_ASSET` (`1410`) `C` | 1. `SUPPLIER_PAYABLE` (`2210`) `C`<br>2. `GOODS_IN_TRANSIT` (`1430`) `C` | `1430` nets to `0`; `1410` `+C`; `2210` `+C` |
| Supplier Settlement (Main Vault Cash) | `PROCUREMENT_PO:SETTLE_SUPPLIER` (`CASH_VAULT`) | `USD` | `SUPPLIER_PAYABLE` (`2210`) `S` | `FUND_SOURCE` (`1110`) `S` | `2210` `-S`; `1110` `-S` |
| Supplier Settlement (Correspondent Wire) | `PROCUREMENT_PO:SETTLE_SUPPLIER` (`WIRE`) | `USD` | `SUPPLIER_PAYABLE` (`2210`) `S` | `FUND_SOURCE` via `WIRE` (`1140`) `S` | `2210` `-S`; `1140` `-S` |
| Inventory Consumption (Murabaha Sale) | `MURABAHA_CONTRACT:EXECUTE` | `USD` | `RECEIVABLE_CONTROL` (`1210`) `K` | `sourceGlRole` (`1410` or `1420`) `K` | Derecognizes bank-owned stock; recognizes cost receivable |
| Salam Delivery Capitalization | `SALAM_CONTRACT:FULFILL_DELIVERY` | `USD` | `SALAM_INVENTORY` (`1420`) `C` | `SALAM_ADVANCE` (`1220`) `C` | Converts Salam advance into bank-owned stock |

### 4.2 Exact Mirror Reversals (Undo)

| Reversal Event | Trigger | Asset | Debit Historical GL | Credit Historical GL | Sub-Ledger Rollback |
| --- | --- | --- | --- | --- | --- |
| GRN Undo (Mirror Reversal) | `JOURNAL:REVERSE` (GRN Undo) | `USD` | 1. `SUPPLIER_PAYABLE` (`2210`) `C`<br>2. `GOODS_IN_TRANSIT` (`1430`) `C` | 1. `GOODS_IN_TRANSIT` (`1430`) `C`<br>2. `INVENTORY_ASSET` (`1410`) `C` | Decrements `inventory_lots.ownedQtyMinor` & `totalCostMinor`; reverts PO to `PARTIALLY_RECEIVED` or `APPROVED` |
| Supplier Settlement Reversal (Vault) | `JOURNAL:REVERSE` (Settlement Undo) | `USD` | `FUND_SOURCE` (`1110`) `S` | `SUPPLIER_PAYABLE` (`2210`) `S` | Decrements `po.settledAmountMinor`; reverts PO `SETTLED -> RECEIVED` |
| Supplier Settlement Reversal (Wire) | `JOURNAL:REVERSE` (Settlement Undo) | `USD` | `FUND_SOURCE` (`1140`) `S` | `SUPPLIER_PAYABLE` (`2210`) `S` | Decrements `po.settledAmountMinor`; reverts PO `SETTLED -> RECEIVED` |

---

## 5. Concrete Numerical Golden Test Vectors

### `GV-06-01`: Partial GRN + Damaged Inspection Rejection + Final-Receipt Remainder Absorption

- **Pre-State:** Approved PO `PO-001` (`officeId: "HO-001"`, `sku: "SOLAR-INV-5KW"`, `batchId: "B01"`, `warehouseId: "WH-01"`):
  - `orderedQtyMinor = "3000"` (`3.000 units`, `SPEC_UNIT` scale 3)
  - `orderedTotalCostMinor = "10000"` (`$100.00 USD`, scale 2)
- **Step 1 (GRN-1: Partial Accept + Damaged Reject):**
  - Input: `acceptedQtyMinor = "1000"`, `rejectedQtyMinor = "500"`, `rejectionReason = "Cracked housing on 0.500 unit"`.
  - Cost Math: `(10000n * 1000n) / 3000n = 3333n` (`$33.33`). Rejected `500n` has `0n` ledger impact.
  - Balanced Journal (`USD`): `DR 1430 3333n`, `CR 2210 3333n`, `DR 1410 3333n`, `CR 1430 3333n`.
  - Post-State: `po.status = "PARTIALLY_RECEIVED"`, `po.receivedQtyMinor = "1000"`, `po.rejectedQtyMinor = "500"`, `po.receivedTotalCostMinor = "3333"`.
- **Step 2 (GRN-2: Second Partial Accept):**
  - Input: `acceptedQtyMinor = "1000"`, `rejectedQtyMinor = "0"`.
  - Cost Math: `(10000n * 1000n) / 3000n = 3333n`.
  - Post-State: `po.receivedQtyMinor = "2000"`, `po.receivedTotalCostMinor = "6666"`.
- **Step 3 (GRN-3: Final Accept — Exact Remainder Absorption):**
  - Input: `acceptedQtyMinor = "1000"`, `rejectedQtyMinor = "0"`.
  - Condition `nextReceivedQty (3000n) === orderedQty (3000n)` triggers remainder formula: `10000n - 6666n = 3334n` (`$33.34`).
  - **Assertions:**
    - `po.status === "RECEIVED"`, `po.receivedTotalCostMinor === "10000"`.
    - `lot.ownedQtyMinor === "3000"`, `lot.totalCostMinor === "10000"`.
    - GL `1410` net balance `+10000n`, GL `2210` net balance `+10000n`, GL `1430` net balance `0n` (**zero ghost cents**).

### `GV-06-02`: Partial & Final Wire Settlement (`1140`) + Over-Settlement Guard

- **Pre-State:** `PO-001` from `GV-06-01` (`status: "RECEIVED"`, `receivedTotalCostMinor: "10000"`, `settledAmountMinor: "0"`).
- **Step 1 (Partial Wire Settlement):**
  - Input: `PROCUREMENT_PO:SETTLE_SUPPLIER`, `amountMinor = "4000"`, `paymentType = "WIRE"`.
  - Balanced Journal (`USD`): `DR 2210 4000n` / `CR 1140 4000n`.
  - Post-State: `po.settledAmountMinor = "4000"`, `po.status = "RECEIVED"` (not yet fully settled).
- **Step 2 (Over-Settlement Guard):**
  - Input: `amountMinor = "7000"` (`> remaining payable 6000n`).
  - Expected Result: Throws `422 SETTLEMENT_EXCEEDS_RECEIVED_PAYABLE`.
- **Step 3 (Final Wire Settlement):**
  - Input: `amountMinor = "6000"`, `paymentType = "WIRE"`.
  - Balanced Journal (`USD`): `DR 2210 6000n` / `CR 1140 6000n`.
  - **Assertions:** `po.settledAmountMinor === "10000"`, `po.status === "SETTLED"`, GL `2210` net balance `0n`, GL `1140` net delta `-10000n`.

### `GV-06-03`: Zero-Ghost-Cent `prepareConsumeOwnedInventoryTx` Across 3 Murabaha Sales

- **Pre-State:** Lot `HO-001__WH-01__SOLAR-INV-5KW__B01` (`ownedQtyMinor: "3000"`, `reservedQtyMinor: "0"`, `totalCostMinor: "10000"`, `sourceGlRole: "INVENTORY_ASSET"`).
- **Consumption 1 (`qtyMinor = 1000n`):**
  - `costMinor = (10000n * 1000n) / 3000n = 3333n`.
  - Post-State: `ownedQtyMinor = "2000"`, `totalCostMinor = "6667"`, `weightedAvgUnitCostMinor = "3333"`, `status = "AVAILABLE"`.
- **Consumption 2 (`qtyMinor = 1000n`):**
  - `costMinor = (6667n * 1000n) / 2000n = 3333n`.
  - Post-State: `ownedQtyMinor = "1000"`, `totalCostMinor = "3334"`, `weightedAvgUnitCostMinor = "3334"`, `status = "AVAILABLE"`.
- **Consumption 3 (`qtyMinor = 1000n` — Final Unit Absorption):**
  - Condition `qtyMinor (1000n) === ownedQty (1000n)` -> `costMinor = totalCost = 3334n`.
  - Post-State: `ownedQtyMinor = "0"`, `totalCostMinor = "0"`, `weightedAvgUnitCostMinor = "0"`, `status = "DEPLETED"`.
- **Assertion:** `3333n + 3333n + 3334n === 10000n` (100% of capitalized cost derecognized from `1410` with zero residual penny drift).

### `GV-06-04`: `prepareReceiveSalamInventoryTx` Capitalization into `1420` (`SALAM_INVENTORY`)

- **Pre-State:** Active Salam contract `SLM-2026-01` delivering `5000n` (`5.000 metric tons`, `SPEC_UNIT` scale 3) of `"WHEAT-GRADE-A"` (`batchId: "HARVEST-26"`, `warehouseId: "WH-AGRI-01"`) against capitalized advance `costMinor = 1250000n` (`$12,500.00 USD`).
- **Execution:** `prepareReceiveSalamInventoryTx(tx, ctx, { sku: "WHEAT-GRADE-A", batchId: "HARVEST-26", itemName: "Wheat Grade A", warehouseId: "WH-AGRI-01", qtyMinor: 5000n, costMinor: 1250000n })`.
- **Expected Post-State (`inventory_lots/HO-001__WH-AGRI-01__WHEAT-GRADE-A__HARVEST-26`):**
  - `sourceType === "SALAM_DELIVERY"`
  - `sourceGlRole === "SALAM_INVENTORY"` (`1420`)
  - `ownedQtyMinor === "5000"`
  - `totalCostMinor === "1250000"`
  - `weightedAvgUnitCostMinor === "250000"` (`$2,500.00` per `1.000` metric ton)
  - `status === "AVAILABLE"`
- **Paired Salam Delivery Journal (`USD`):** `DR 1420 1250000n` / `CR 1220 1250000n`.

### `GV-06-05`: Settlement Reversal & GRN Undo Mirror Reversal (with Consumption Guard)

- **Pre-State:** `PO-001` from `GV-06-02` (`status: "SETTLED"`, `receivedTotalCostMinor: "10000"`, `settledAmountMinor: "10000"`), with `GRN-3` (`acceptedQty: "1000"`, `receiptCost: "3334"`) and `SET-2` (`amountMinor: "6000"`, `WIRE` `1140`).
- **Step 1 (Blocked GRN Undo While Settled):**
  - Attempt `reverseGrnTx` on `GRN-3` before reversing settlement: `settledAmount (10000n) > remainingReceivedCost (6666n)` -> throws `422 GRN_REVERSAL_EXCEEDS_UNSETTLED_PAYABLE`.
- **Step 2 (Reverse Wire Settlement `SET-2`):**
  - Mirror Reversal Journal (`USD`): `DR 1140 6000n` / `CR 2210 6000n`.
  - Post-State: `po.settledAmountMinor = "4000"`, `po.status = "RECEIVED"`, `SET-2.reversed = true`.
- **Step 3 (Reverse Unconsumed `GRN-3`):**
  - Available lot qty `3000n >= 1000n`, and `settledAmount (4000n) <= remainingReceivedCost (6666n)` -> allowed.
  - 4-Leg Mirror Reversal Journal (`USD`): `DR 2210 3334n`, `CR 1430 3334n`, `DR 1430 3334n`, `CR 1410 3334n`.
  - **Assertions:**
    - `po.status === "PARTIALLY_RECEIVED"`, `po.receivedQtyMinor === "2000"`, `po.receivedTotalCostMinor === "6666"`.
    - `lot.ownedQtyMinor === "2000"`, `lot.totalCostMinor === "6666"`.
    - GL `1410` net balance `+6666n`, GL `2210` net balance `+2666n` (`6666n - 4000n`), GL `1140` net delta `-4000n`, GL `1430` net balance `0n`.

## Canonical 2-Phase Cross-Module Contract Addendum (V3 Rev 2 Harmonized)
- **`prepareJournalEntryTx` Input Alignment:** Every call passes Spec 02's canonical `PostJournalInput`: `{ idempotencyKey, sourceModule: "procurement", sourceEntityId, description, effectiveDate: ctx.businessDate, legs: [{ glCode, assetCode, side, amountMinor }] }` (with `assetCode` on EVERY leg).
- **Canonical Inventory Hook Signatures:**
  - `prepareConsumeOwnedInventoryTx(tx, ctx, { lotId, qtyMinor })` — exact FIFO/lot lookup by `lotId` in `epochColFromCtx(db, ctx, "inventory_lots")`; callers that specify `{ sku, warehouseId }` resolve the active `lotId` in Phase 1 prior to invoking the hook.
  - `prepareReceiveSalamInventoryTx(tx, ctx, { sku, batchId, itemName, warehouseId, qtyMinor, costMinor, sourceContractId })` — capitalizes delivered Salam stock directly into `SALAM_INVENTORY (1420)` inside `epochColFromCtx(db, ctx, "inventory_lots")`.
