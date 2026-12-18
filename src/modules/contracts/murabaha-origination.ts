import "server-only";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { sha256Hex } from "@/lib/crypto";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import {
  loadProductGlMappingTx,
  resolveProductGl,
} from "@/modules/accounting/product-gl.service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import type { GlBalanceDoc, JournalLegInput } from "@/modules/ledger/types";
import { computeUnifiedClientExposure } from "@/modules/parties/exposure-service";
import { assertActivePartyTx } from "@/modules/parties/party-service";
import { prepareConsumeOwnedInventoryTx } from "@/modules/procurement/inventory-service";
import type { InventoryLotDoc } from "@/modules/procurement/types";
import {
  generateMurabahaSchedule,
  isValidIsoDate,
} from "./murabaha-schedule";
import {
  DEFAULT_ALLOCATION_WATERFALL,
  type ExecuteMurabahaContractInput,
  type ExecuteMurabahaContractResult,
  type MurabahaAllocationSlot,
  type MurabahaContractDoc,
  type MurabahaControlBalancesSnapshot,
  type MurabahaInstallmentDoc,
  type MurabahaProductCode,
  type MurabahaTransactionDoc,
} from "./murabaha-types";

const MURABAHA_PRODUCT_CODE: MurabahaProductCode = "MRB-RETAIL-01";
const SALAM_PRODUCT_CODE = "SLM-AGRI-01";

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function parseBigIntString(
  raw: string | bigint,
  errorCode: string,
  label: string
): bigint {
  if (typeof raw === "bigint") return raw;
  const trimmed = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new BankingError(
      errorCode,
      400,
      `${label} must be a valid base-10 integer string.`
    );
  }
  return BigInt(trimmed);
}

function makeDeterministicId(prefix: string, seed: string): string {
  return `${prefix}-${sha256Hex(seed).slice(0, 10).toUpperCase()}`;
}

/**
 * Composable 2-Phase Transaction Handler for MURABAHA_CONTRACT:EXECUTE (Step 08A).
 *
 * Non-negotiable server invariants enforced in Phase 1 / Phase 2 (ZERO writes until commit):
 *  1. Active Customer Party Gate (assertActivePartyTx).
 *  2. Shariah Accounting Rule Guard: rejects ACCRUAL_UPFRONT unless allowNeutralComparisonMode.
 *  3. Hard Bank-Owned Inventory (Qabd) Gate via prepareConsumeOwnedInventoryTx; rejects
 *     with 422 INSUFFICIENT_OWNED_INVENTORY before any ledger write.
 *  4. Unified Single-Obligor Exposure Limit check via computeUnifiedClientExposure.
 *  5. Zero Day-0 Income Recognition: 100% of marginMinor credits UNEARNED_MARGIN, never income.
 *  6. Zero Hardcoded GL Codes: all legs resolved dynamically via loadProductGlMappingTx / resolveProductGl.
 */
export async function executeMurabahaContractTx(
  tx: Transaction,
  ctx: ExecutionContext,
  cmd: ExecuteMurabahaContractInput,
  dbOverride?: Firestore
): Promise<ExecuteMurabahaContractResult> {
  const db = resolveDb(dbOverride);

  // === PHASE 1A: PURE INPUT & STRUCTURAL VALIDATION ===
  const officeId = (cmd.officeId?.trim() || ctx.officeId).toUpperCase();
  if (officeId !== ctx.officeId) {
    throw new BankingError(
      "OFFICE_MISMATCH",
      422,
      `Origination officeId (${officeId}) must match active execution office (${ctx.officeId}).`
    );
  }

  const partyId = cmd.partyId?.trim() ?? "";
  if (!partyId) {
    throw new BankingError(
      "PARTY_ID_REQUIRED",
      400,
      "Murabaha origination requires a valid customer partyId."
    );
  }

  const lotId = cmd.lotId?.trim() ?? "";
  if (!lotId) {
    throw new BankingError(
      "INSUFFICIENT_OWNED_INVENTORY",
      422,
      "Bank-owned inventory lotId is mandatory for Murabaha origination (MURABAHA_INSUFFICIENT_OWNED_INVENTORY)."
    );
  }

  const qtyMinor = parseBigIntString(cmd.qtyMinor, "INVALID_QUANTITY", "qtyMinor");
  if (qtyMinor <= 0n) {
    throw new BankingError(
      "INVALID_QUANTITY",
      400,
      "qtyMinor must be strictly positive."
    );
  }

  const marginMinor = parseBigIntString(
    cmd.marginMinor,
    "INVALID_MARGIN",
    "marginMinor"
  );
  if (marginMinor < 0n) {
    throw new BankingError(
      "INVALID_MARGIN",
      400,
      "Murabaha marginMinor cannot be negative."
    );
  }

  if (
    !Number.isInteger(cmd.installmentCount) ||
    cmd.installmentCount < 1 ||
    cmd.installmentCount > 360
  ) {
    throw new BankingError(
      "INVALID_INSTALLMENT_COUNT",
      400,
      "installmentCount must be an integer between 1 and 360."
    );
  }

  const firstDueDate = cmd.firstDueDate?.trim() ?? "";
  if (!isValidIsoDate(firstDueDate) || firstDueDate <= ctx.businessDate) {
    throw new BankingError(
      "INVALID_FIRST_DUE_DATE",
      400,
      `firstDueDate (${firstDueDate}) must be a valid YYYY-MM-DD date strictly after businessDate (${ctx.businessDate}).`
    );
  }

  // Validate custom waterfall never injects non-canonical or Ta'zir-as-income slots
  const waterfall: MurabahaAllocationSlot[] =
    cmd.allocationWaterfall && cmd.allocationWaterfall.length > 0
      ? [...cmd.allocationWaterfall]
      : [...DEFAULT_ALLOCATION_WATERFALL];
  const allowedSlots = new Set<string>(DEFAULT_ALLOCATION_WATERFALL);
  for (const slot of waterfall) {
    if (!allowedSlots.has(slot)) {
      throw new BankingError(
        "INVALID_WATERFALL_SLOT",
        400,
        `Unsupported or forbidden allocation slot: ${slot}`
      );
    }
  }

  // === PHASE 1B: ALL TRANSACTIONAL READS (ZERO WRITES) ===
  // 1. Assert active CUSTOMER party
  const party = await assertActivePartyTx(tx, ctx, partyId, ["CUSTOMER"], db);

  // 2. Load Product GL mapping & enforce hard Shariah ACCRUAL_UPFRONT guard
  const productMap = await loadProductGlMappingTx(
    tx,
    ctx,
    MURABAHA_PRODUCT_CODE,
    db
  );
  if (
    productMap.accountingRegime === "ACCRUAL_UPFRONT" &&
    !ctx.allowNeutralComparisonMode
  ) {
    throw new BankingError(
      "SHARIAH_ACCRUAL_UPFRONT_FORBIDDEN",
      422,
      "ACCRUAL_UPFRONT day-0 profit recognition is prohibited on MRB-RETAIL-01 (MURABAHA_UPFRONT_ACCRUAL_FORBIDDEN)."
    );
  }

  // 3. Hard Bank-Owned Inventory (Qabd) Lock via Procurement module's 2-phase hook
  let invOp: Awaited<ReturnType<typeof prepareConsumeOwnedInventoryTx>>;
  try {
    invOp = await prepareConsumeOwnedInventoryTx(
      tx,
      ctx,
      { lotId, qtyMinor },
      db
    );
  } catch (err: unknown) {
    if (
      err instanceof BankingError &&
      (err.code === "INVENTORY_INSUFFICIENT_OWNED_QTY" ||
        err.code === "INVENTORY_LOT_NOT_FOUND" ||
        err.code === "INVENTORY_LOT_NOT_AVAILABLE")
    ) {
      throw new BankingError(
        "INSUFFICIENT_OWNED_INVENTORY",
        422,
        `Bank does not hold sufficient unreserved owned inventory on lot ${lotId}: ${err.message} (MURABAHA_INSUFFICIENT_OWNED_INVENTORY)`,
        { lotId, requestedQtyMinor: qtyMinor.toString(10) }
      );
    }
    throw err;
  }

  const resolvedSkuId = invOp.lot.sku;
  if (
    cmd.skuId &&
    cmd.skuId.trim().length > 0 &&
    cmd.skuId.trim().toUpperCase() !== resolvedSkuId
  ) {
    throw new BankingError(
      "INVENTORY_SKU_MISMATCH",
      422,
      `Requested skuId ${cmd.skuId} does not match lot ${lotId} SKU ${resolvedSkuId}.`
    );
  }

  const costPriceMinor = invOp.costMinor;
  const totalSalePriceMinor = costPriceMinor + marginMinor;

  // 4. Unified Single-Obligor Credit Exposure Limit Check (Institution-Wide)
  await computeUnifiedClientExposure(
    tx,
    ctx,
    party.partyId,
    { mode: "INSTITUTION_WIDE" },
    totalSalePriceMinor,
    true,
    db
  );

  // 5. Dynamically resolve all required GL codes via Product-to-GL Studio
  const inventoryProductCode =
    invOp.sourceGlRole === "SALAM_INVENTORY" &&
    !productMap.roleBindings.SALAM_INVENTORY
      ? SALAM_PRODUCT_CODE
      : MURABAHA_PRODUCT_CODE;

  const [receivableGl, inventoryGl, deferredMarginGl, unearnedMarginGl] =
    await Promise.all([
      resolveProductGl(
        tx,
        ctx,
        MURABAHA_PRODUCT_CODE,
        "RECEIVABLE_CONTROL",
        { allowDeprecatedProduct: false, assetCode: "USD" },
        db
      ),
      resolveProductGl(
        tx,
        ctx,
        inventoryProductCode,
        invOp.sourceGlRole,
        { allowDeprecatedProduct: false, assetCode: "USD" },
        db
      ),
      marginMinor > 0n
        ? resolveProductGl(
            tx,
            ctx,
            MURABAHA_PRODUCT_CODE,
            "DEFERRED_MARGIN_RECV",
            { allowDeprecatedProduct: false, assetCode: "USD" },
            db
          )
        : Promise.resolve(null),
      marginMinor > 0n
        ? resolveProductGl(
            tx,
            ctx,
            MURABAHA_PRODUCT_CODE,
            "UNEARNED_MARGIN",
            { allowDeprecatedProduct: false, assetCode: "USD" },
            db
          )
        : Promise.resolve(null),
    ]);

  // === PHASE 2: DETERMINISTIC SCHEDULE & BALANCED MULTI-LEG JOURNAL PREPARE ===
  const idemKey =
    cmd.idempotencyKey?.trim() ||
    ctx.idempotencyKey?.trim() ||
    `mrb-exec:${officeId}:${party.partyId}:${lotId}:${qtyMinor.toString(10)}:${ctx.nowIso}`;

  const contractId = makeDeterministicId(
    "MRB",
    `contract::${ctx.tenantId}::${ctx.epochId}::${idemKey}`
  );
  const contractNumber = `MRB-${ctx.businessDate.slice(0, 4)}-${contractId.slice(-6)}`;
  const origTxId = makeDeterministicId("MTX", `${contractId}::ORIG`);

  const installments = generateMurabahaSchedule({
    contractId,
    officeId,
    costPriceMinor,
    marginMinor,
    installmentCount: cmd.installmentCount,
    firstDueDate,
    startSeq: 1,
    scheduleVersion: 1,
  });
  const maturityDate = installments[installments.length - 1].dueDate;

  const legs: JournalLegInput[] = [
    {
      glCode: receivableGl.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: costPriceMinor,
      memo: `Murabaha cost principal receivable (${contractNumber})`,
    },
    {
      glCode: inventoryGl.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: costPriceMinor,
      memo: `Transfer of bank-owned inventory lot ${lotId} (${resolvedSkuId})`,
    },
  ];
  if (marginMinor > 0n && deferredMarginGl && unearnedMarginGl) {
    legs.push({
      glCode: deferredMarginGl.glCode,
      assetCode: "USD",
      side: "DEBIT",
      amountMinor: marginMinor,
      memo: `Murabaha deferred margin receivable (${contractNumber})`,
    });
    legs.push({
      glCode: unearnedMarginGl.glCode,
      assetCode: "USD",
      side: "CREDIT",
      amountMinor: marginMinor,
      memo: `Unearned Murabaha margin liability — zero Day-0 income (${contractNumber})`,
    });
  }

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Murabaha origination ${contractNumber} (SKU=${resolvedSkuId}, qty=${qtyMinor.toString(10)}, C=${costPriceMinor.toString(10)}, M=${marginMinor.toString(10)})`,
      sourceModule: "murabaha",
      sourceEntityId: contractId,
      legs,
    },
    db
  );

  const contractDoc: MurabahaContractDoc = {
    contractId,
    contractNumber,
    officeId,
    officeHierarchy: party.officeHierarchy,
    partyId: party.partyId,
    productCode: MURABAHA_PRODUCT_CODE,
    assetCode: "USD",
    status: "ACTIVE",
    lotId,
    skuId: resolvedSkuId,
    qtyMinor: qtyMinor.toString(10),
    inventorySourceGlRole: invOp.sourceGlRole,
    costPriceMinor: costPriceMinor.toString(10),
    marginMinor: marginMinor.toString(10),
    totalSalePriceMinor: totalSalePriceMinor.toString(10),
    installmentCount: cmd.installmentCount,
    originationBusinessDate: ctx.businessDate,
    firstDueDate,
    maturityDate,
    paidPrincipalMinor: "0",
    paidMarginMinor: "0",
    outstandingPrincipalMinor: costPriceMinor.toString(10),
    accruedMarginMinor: "0",
    unaccruedMarginMinor: marginMinor.toString(10),
    ibraRebateMinor: "0",
    outstandingDeferredMarginMinor: marginMinor.toString(10),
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

  const originationTx: MurabahaTransactionDoc = {
    txId: origTxId,
    contractId,
    officeId,
    seqNo: 1,
    txType: "ORIGINATION",
    businessDate: ctx.businessDate,
    paymentType: null,
    sourceAccountId: null,
    tellerSessionId: null,
    totalAmountMinor: totalSalePriceMinor.toString(10),
    principalPortionMinor: costPriceMinor.toString(10),
    marginPortionMinor: marginMinor.toString(10),
    tawidhPortionMinor: "0",
    overpaymentSuspenseDeltaMinor: "0",
    ibraRebateMinor: "0",
    installmentDeltas: [],
    journalEntryId: preparedJe.entryId,
    reversed: false,
    reversedByTxId: null,
    reversesTxId: null,
    note: cmd.note?.trim() || `Murabaha origination for SKU ${resolvedSkuId}`,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  };

  const contractRef = epochColFromCtx(db, ctx, "murabaha_contracts").doc(
    contractId
  );
  const instCol = epochColFromCtx(db, ctx, "murabaha_installments");
  const origTxRef = epochColFromCtx(db, ctx, "murabaha_transactions").doc(
    origTxId
  );

  // === PHASE 3: RETURN ATOMIC COMMIT CLOSURE (WRITES ONLY) ===
  return {
    contract: contractDoc,
    installments,
    originationTx,
    contractId,
    costPriceMinor,
    marginMinor,
    totalSalePriceMinor,
    journalEntryId: preparedJe.entryId,
    installmentCount: cmd.installmentCount,
    commit: (writeTx: Transaction) => {
      invOp.commit(writeTx);
      preparedJe.commit(writeTx);
      writeTx.set(contractRef, contractDoc);
      for (const inst of installments) {
        writeTx.set(instCol.doc(inst.installmentId), inst);
      }
      writeTx.set(origTxRef, originationTx);
    },
  };
}

/**
 * Read-only cost estimator for Server Actions so dispatchCommand receives an accurate
 * totalSalePriceMinor for Maker-Checker threshold evaluation ($25,000.00).
 * Returns null if the lot is missing or insufficient so the transactional handler
 * runs and rejects authoritatively with INSUFFICIENT_OWNED_INVENTORY.
 */
export async function previewMurabahaOriginationTotal(
  ctx: ExecutionContext,
  lotId: string,
  qtyMinor: bigint,
  marginMinor: bigint,
  dbOverride?: Firestore
): Promise<{ costPriceMinor: bigint; totalSalePriceMinor: bigint } | null> {
  if (qtyMinor <= 0n || marginMinor < 0n || !lotId.trim()) return null;
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "inventory_lots")
    .doc(lotId.trim())
    .get();
  if (!snap.exists) return null;
  const lot = snap.data() as InventoryLotDoc;
  if (lot.status !== "AVAILABLE" || lot.officeId !== ctx.officeId) return null;
  const ownedQty = BigInt(lot.ownedQtyMinor);
  const reservedQty = BigInt(lot.reservedQtyMinor);
  if (qtyMinor > ownedQty - reservedQty || ownedQty <= 0n) return null;
  const totalCost = BigInt(lot.totalCostMinor);
  const costPriceMinor =
    qtyMinor === ownedQty ? totalCost : (totalCost * qtyMinor) / ownedQty;
  return {
    costPriceMinor,
    totalSalePriceMinor: costPriceMinor + marginMinor,
  };
}

// === ZERO-COMPOSITE-INDEX READ HELPERS FOR CONTRACTS WORKBENCH ===

export async function listMurabahaContracts(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<MurabahaContractDoc[]> {
  const db = resolveDb(dbOverride);
  const snap = await epochColFromCtx(db, ctx, "murabaha_contracts")
    .where("officeId", "==", ctx.officeId)
    .get();
  return snap.docs
    .map((d) => d.data() as MurabahaContractDoc)
    .sort((a, b) => {
      const t = b.createdAt.localeCompare(a.createdAt);
      if (t !== 0) return t;
      return a.contractId.localeCompare(b.contractId);
    });
}

export async function listMurabahaInstallments(
  ctx: ExecutionContext,
  contractId?: string,
  dbOverride?: Firestore
): Promise<MurabahaInstallmentDoc[]> {
  const db = resolveDb(dbOverride);
  const col = epochColFromCtx(db, ctx, "murabaha_installments");
  const snap = contractId
    ? await col.where("contractId", "==", contractId).get()
    : await col.where("officeId", "==", ctx.officeId).get();
  return snap.docs
    .map((d) => d.data() as MurabahaInstallmentDoc)
    .sort((a, b) => {
      if (a.contractId !== b.contractId) {
        return a.contractId.localeCompare(b.contractId);
      }
      return a.seq - b.seq;
    });
}

export async function listMurabahaTransactions(
  ctx: ExecutionContext,
  contractId?: string,
  dbOverride?: Firestore
): Promise<MurabahaTransactionDoc[]> {
  const db = resolveDb(dbOverride);
  const col = epochColFromCtx(db, ctx, "murabaha_transactions");
  const snap = contractId
    ? await col.where("contractId", "==", contractId).get()
    : await col.where("officeId", "==", ctx.officeId).get();
  return snap.docs
    .map((d) => d.data() as MurabahaTransactionDoc)
    .sort((a, b) => {
      if (a.contractId !== b.contractId) {
        return a.contractId.localeCompare(b.contractId);
      }
      return b.seqNo - a.seqNo;
    });
}

/**
 * Loads live Murabaha control GL balances for the active office using strictly
 * dynamic role resolution from MRB-RETAIL-01 (zero hardcoded GL codes).
 */
export async function getMurabahaControlBalances(
  ctx: ExecutionContext,
  dbOverride?: Firestore
): Promise<MurabahaControlBalancesSnapshot> {
  const db = resolveDb(dbOverride);
  const productMap = await loadProductGlMappingTx(
    null,
    ctx,
    MURABAHA_PRODUCT_CODE,
    db
  );
  const roles = productMap.roleBindings;

  const inventoryGlCode = roles.INVENTORY_ASSET ?? "";
  const receivableControlGlCode = roles.RECEIVABLE_CONTROL ?? "";
  const deferredMarginRecvGlCode = roles.DEFERRED_MARGIN_RECV ?? "";
  const unearnedMarginGlCode = roles.UNEARNED_MARGIN ?? "";
  const recognizedMarginGlCode = roles.RECOGNIZED_MARGIN_INCOME ?? "";
  const lossAllowanceGlCode = roles.LOSS_ALLOWANCE ?? "";
  const charityTazirGlCode = roles.CHARITY_TAZIR_POOL ?? "";

  const codes = [
    inventoryGlCode,
    receivableControlGlCode,
    deferredMarginRecvGlCode,
    unearnedMarginGlCode,
    recognizedMarginGlCode,
    lossAllowanceGlCode,
    charityTazirGlCode,
  ];

  const snaps = await Promise.all(
    codes.map((code) =>
      code
        ? epochDocFromCtx(
            db,
            ctx,
            "gl_balances",
            `${ctx.officeId}__${code}__USD`
          ).get()
        : Promise.resolve(null)
    )
  );

  const readNet = (idx: number): bigint => {
    const snap = snaps[idx];
    if (!snap || !snap.exists) return 0n;
    const bal = snap.data() as GlBalanceDoc;
    return BigInt(bal.netBalanceMinor);
  };

  return {
    inventoryGlCode,
    inventoryMinor: readNet(0),
    receivableControlGlCode,
    receivableControlMinor: readNet(1),
    deferredMarginRecvGlCode,
    deferredMarginRecvMinor: readNet(2),
    unearnedMarginGlCode,
    unearnedMarginMinor: readNet(3),
    recognizedMarginGlCode,
    recognizedMarginMinor: readNet(4),
    lossAllowanceGlCode,
    lossAllowanceMinor: readNet(5),
    charityTazirGlCode,
    charityTazirMinor: readNet(6),
  };
}
