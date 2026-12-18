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
  batchResolveProductGlsTx,
  loadProductGlMappingTx,
} from "@/modules/accounting/product-gl.service";
import { prepareJournalEntryTx } from "@/modules/ledger/ledger-engine";
import { assertActivePartyTx } from "@/modules/parties/party-service";
import {
  generateDeterministicDepositId,
  parseBigIntInput,
  prepareTellerCashDeltaTx,
  readGlBalanceMinorTx,
} from "./teller-service";
import type {
  AccountHoldDoc,
  DepositAccountDoc,
  DepositAccountStatus,
  DepositAssetCode,
  DepositHoldStatus,
  DepositProductCode,
  DepositStatusAction,
  DepositTransactionDoc,
  DepositTxInput,
  OpenDepositAccountInput,
  PlaceHoldInput,
  PreparedSubLedgerMutation,
  ReleaseHoldInput,
  TransitionDepositStatusInput,
} from "./types";

const PRODUCT_TO_ASSET: Readonly<Record<DepositProductCode, DepositAssetCode>> =
  {
    "WAD-USD-01": "USD",
    "GLD-CUST-01": "GOLD_G",
  };

const ACCOUNT_ID_REGEX = /^[A-Z0-9_-]{3,40}$/;

function resolveDb(dbOverride?: Firestore): Firestore {
  return dbOverride ?? getFirebaseAdmin().db;
}

function buildAccountNumber(
  productCode: DepositProductCode,
  accountId: string
): string {
  const prefix = productCode === "WAD-USD-01" ? "WAD" : "GLD";
  const digits = BigInt("0x" + sha256Hex(accountId).slice(0, 8)) % 900000n + 100000n;
  return `${prefix}-${digits.toString(10)}`;
}

function resolveTargetStatus(
  current: DepositAccountStatus,
  input: TransitionDepositStatusInput
): { target: DepositAccountStatus; action: DepositStatusAction } {
  if (input.action) {
    switch (input.action) {
      case "ACTIVATE":
        return { target: "ACTIVE", action: "ACTIVATE" };
      case "MARK_DORMANT":
        return { target: "DORMANT", action: "MARK_DORMANT" };
      case "REACTIVATE":
        return { target: "ACTIVE", action: "REACTIVATE" };
      case "FREEZE":
        return { target: "FROZEN", action: "FREEZE" };
      case "UNFREEZE":
        return { target: "ACTIVE", action: "UNFREEZE" };
      case "CLOSE":
        return { target: "CLOSED", action: "CLOSE" };
    }
  }
  if (input.targetStatus) {
    const t = input.targetStatus;
    if (t === "ACTIVE") {
      if (current === "PENDING") return { target: "ACTIVE", action: "ACTIVATE" };
      if (current === "DORMANT")
        return { target: "ACTIVE", action: "REACTIVATE" };
      if (current === "FROZEN") return { target: "ACTIVE", action: "UNFREEZE" };
    }
    if (t === "DORMANT") return { target: "DORMANT", action: "MARK_DORMANT" };
    if (t === "FROZEN") return { target: "FROZEN", action: "FREEZE" };
    if (t === "CLOSED") return { target: "CLOSED", action: "CLOSE" };
  }
  throw new BankingError(
    "DEPOSIT_INVALID_TRANSITION",
    409,
    `Invalid status transition request from ${current}.`
  );
}

/**
 * Open a new USD Wadiah Deposit (WAD-USD-01) or Gold Custody (GLD-CUST-01) account.
 * Verifies party is ACTIVE and product mapping is ACTIVE.
 */
export async function openDepositAccountTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: OpenDepositAccountInput,
  dbOverride?: Firestore
): Promise<{
  account: DepositAccountDoc;
  accountId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const productCode = input.productCode;
  const assetCode = PRODUCT_TO_ASSET[productCode];
  if (!assetCode) {
    throw new BankingError(
      "INVALID_DEPOSIT_PRODUCT",
      400,
      `Unsupported deposit productCode "${String(productCode)}". Expected WAD-USD-01 or GLD-CUST-01.`
    );
  }
  const partyId = input.partyId?.trim() ?? "";
  if (!partyId) {
    throw new BankingError(
      "PARTY_NOT_FOUND",
      422,
      "partyId is required to open a deposit account."
    );
  }

  const officeId = input.officeId?.trim() || ctx.officeId;
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:open-deposit`;

  let accountId: string;
  if (input.accountId && input.accountId.trim().length > 0) {
    accountId = input.accountId.trim().toUpperCase();
    if (!ACCOUNT_ID_REGEX.test(accountId)) {
      throw new BankingError(
        "INVALID_ACCOUNT_ID",
        400,
        `Invalid accountId "${input.accountId}". Must match /^[A-Z0-9_-]{3,40}$/.`
      );
    }
  } else {
    const prefix = productCode === "WAD-USD-01" ? "ACC-USD" : "ACC-GLD";
    accountId = generateDeterministicDepositId(prefix, idemKey);
  }

  // === PHASE 1: ALL READS ===
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", accountId);
  const [existingSnap, party, productMap] = await Promise.all([
    tx.get(accRef),
    assertActivePartyTx(tx, ctx, partyId, undefined, db),
    loadProductGlMappingTx(tx, ctx, productCode, db),
  ]);

  // === PHASE 2: VALIDATION ===
  if (existingSnap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_DUPLICATE",
      409,
      `Deposit account ${accountId} already exists.`
    );
  }
  if (productMap.status !== "ACTIVE") {
    throw new BankingError(
      "PRODUCT_NOT_POSTABLE",
      422,
      `Product ${productCode} is in status ${productMap.status}; must be ACTIVE for new originations.`
    );
  }

  const nowIso = ctx.nowIso || new Date().toISOString();
  const initialStatus: DepositAccountStatus = input.initialApprovalRequired
    ? "PENDING"
    : "ACTIVE";

  const account: DepositAccountDoc = {
    accountId,
    accountNumber: buildAccountNumber(productCode, accountId),
    officeId,
    partyId: party.partyId,
    productCode,
    assetCode,
    status: initialStatus,
    ledgerBalanceMinor: "0",
    activeHoldsMinor: "0",
    availableBalanceMinor: "0",
    openedBusinessDate: ctx.businessDate,
    lastActivityBusinessDate: ctx.businessDate,
    closedBusinessDate: null,
    statusReason: input.note?.trim() || null,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    account,
    accountId,
    commit(writeTx: Transaction) {
      writeTx.set(accRef, account);
    },
  };
}

/**
 * State Machine Transition for deposit_accounts (Section 2.1):
 * PENDING -> ACTIVE | CLOSED
 * ACTIVE -> DORMANT | FROZEN | CLOSED
 * DORMANT -> ACTIVE | FROZEN | CLOSED
 * FROZEN -> ACTIVE | CLOSED
 * CLOSED -> (terminal)
 */
export async function transitionDepositStatusTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: TransitionDepositStatusInput,
  dbOverride?: Firestore
): Promise<{
  account: DepositAccountDoc;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const accountId = input.accountId?.trim() ?? "";
  if (!accountId) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      "accountId is required."
    );
  }

  // === PHASE 1: ALL READS ===
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", accountId);
  const accSnap = await tx.get(accRef);
  if (!accSnap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${accountId} not found.`
    );
  }
  const account = accSnap.data() as DepositAccountDoc;

  if (account.status === "CLOSED") {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_CLOSED",
      409,
      `Deposit account ${account.accountId} is permanently CLOSED.`
    );
  }
  if (
    input.expectedVersion !== undefined &&
    account.version !== input.expectedVersion
  ) {
    throw new BankingError(
      "CONCURRENCY_CONFLICT",
      409,
      `Expected version ${input.expectedVersion}, found ${account.version} for account ${account.accountId}.`
    );
  }

  const { target, action } = resolveTargetStatus(account.status, input);

  // If activating PENDING -> ACTIVE, verify parent party is still ACTIVE (Phase 1 read)
  if (account.status === "PENDING" && target === "ACTIVE") {
    await assertActivePartyTx(tx, ctx, account.partyId, undefined, db);
  }

  // === PHASE 2: GUARD MATRIX ===
  const allowedTargets: Readonly<
    Record<DepositAccountStatus, readonly DepositAccountStatus[]>
  > = {
    PENDING: ["ACTIVE", "CLOSED"],
    ACTIVE: ["DORMANT", "FROZEN", "CLOSED"],
    DORMANT: ["ACTIVE", "FROZEN", "CLOSED"],
    FROZEN: ["ACTIVE", "CLOSED"],
    CLOSED: [],
  };

  if (!allowedTargets[account.status].includes(target)) {
    throw new BankingError(
      "DEPOSIT_INVALID_TRANSITION",
      409,
      `Transition ${account.status} -> ${target} (${action}) is not permitted.`
    );
  }

  const reason = input.reason?.trim() || null;
  if ((action === "FREEZE" || action === "UNFREEZE") && !reason) {
    throw new BankingError(
      "VALIDATION_REASON_REQUIRED",
      400,
      `A non-empty reason is required for ${action} on account ${account.accountId}.`
    );
  }

  if (target === "CLOSED") {
    const ledger = BigInt(account.ledgerBalanceMinor);
    const holds = BigInt(account.activeHoldsMinor);
    if (ledger !== 0n) {
      throw new BankingError(
        "DEPOSIT_CLOSE_NONZERO_BALANCE",
        422,
        `Cannot close account ${account.accountId} with non-zero ledger balance (${ledger}).`
      );
    }
    if (holds !== 0n) {
      throw new BankingError(
        "DEPOSIT_CLOSE_ACTIVE_HOLDS",
        422,
        `Cannot close account ${account.accountId} with active holds (${holds}).`
      );
    }
  }

  const nowIso = ctx.nowIso || new Date().toISOString();
  const updated: DepositAccountDoc = {
    ...account,
    status: target,
    closedBusinessDate: target === "CLOSED" ? ctx.businessDate : null,
    statusReason: reason ?? account.statusReason,
    version: account.version + 1,
    updatedAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    account: updated,
    commit(writeTx: Transaction) {
      writeTx.update(accRef, {
        status: updated.status,
        closedBusinessDate: updated.closedBusinessDate,
        statusReason: updated.statusReason,
        version: updated.version,
        updatedAt: updated.updatedAt,
      });
    },
  };
}

/**
 * Algorithm 7.4: Deposit & Gold Custody Transaction Engine (DEPOSIT:TX).
 * Supports USD CASH_DEPOSIT / CASH_WITHDRAWAL (via open teller drawer),
 * GOLD_G VAULT_BULLION_DEPOSIT / VAULT_BULLION_WITHDRAWAL (with Gold Reserve guard),
 * and USD CUSTODY_FEE. Zero hardcoded GL codes.
 */
export async function executeDepositTxTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: DepositTxInput,
  dbOverride?: Firestore
): Promise<{
  account: DepositAccountDoc;
  transaction: DepositTransactionDoc;
  txId: string;
  journalEntryId: string;
  ledgerBalanceMinor: bigint;
  availableBalanceMinor: bigint;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const amountMinor = parseBigIntInput(input.amountMinor, "amountMinor");
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Transaction amount must be strictly positive."
    );
  }
  const accountId = input.accountId?.trim() ?? "";
  if (!accountId) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      "accountId is required."
    );
  }
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:deposit-tx`;
  const note = input.note?.trim() || input.txType;

  // === PHASE 1: READ ACCOUNT ===
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", accountId);
  const accSnap = await tx.get(accRef);
  if (!accSnap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${accountId} not found.`
    );
  }
  const account = accSnap.data() as DepositAccountDoc;

  const isCredit =
    input.txType === "CASH_DEPOSIT" || input.txType === "VAULT_BULLION_DEPOSIT";
  const isDebit = !isCredit;

  // Enforce asset-to-txType binding
  if (
    account.assetCode === "USD" &&
    (input.txType === "VAULT_BULLION_DEPOSIT" ||
      input.txType === "VAULT_BULLION_WITHDRAWAL")
  ) {
    throw new BankingError(
      "ASSET_TX_TYPE_MISMATCH",
      400,
      "USD deposit accounts cannot process bullion vault transactions."
    );
  }
  if (
    account.assetCode === "GOLD_G" &&
    (input.txType === "CASH_DEPOSIT" ||
      input.txType === "CASH_WITHDRAWAL" ||
      input.txType === "CUSTODY_FEE")
  ) {
    throw new BankingError(
      "ASSET_TX_TYPE_MISMATCH",
      400,
      "GOLD_G custody accounts must use VAULT_BULLION_DEPOSIT or VAULT_BULLION_WITHDRAWAL."
    );
  }

  // Enforce lifecycle status gates
  if (account.status === "CLOSED") {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_CLOSED",
      409,
      "Account is permanently closed."
    );
  }
  if (account.status === "PENDING") {
    throw new BankingError(
      "DEPOSIT_NOT_ACTIVE",
      409,
      "Account must be activated before transacting."
    );
  }
  if (account.status === "FROZEN") {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_FROZEN",
      422,
      "Account is frozen; deposits and withdrawals are blocked."
    );
  }
  if (account.status === "DORMANT" && isDebit) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_DORMANT",
      422,
      "Dormant account requires reactivation before debiting."
    );
  }

  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;

  if (isDebit && curAvailable < amountMinor) {
    throw new BankingError(
      "DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE",
      422,
      `INSUFFICIENT_AVAILABLE_BALANCE: Available balance (${curAvailable}) is below debit amount (${amountMinor}); held funds (${curHolds}) cannot be withdrawn.`
    );
  }

  // Dynamic GL resolution via product mapping
  let debitGl: string;
  let creditGl: string;

  if (input.txType === "CASH_DEPOSIT" || input.txType === "CASH_WITHDRAWAL") {
    if (!input.tellerSessionId || !input.tellerSessionId.trim()) {
      throw new BankingError(
        "TELLER_SESSION_REQUIRED",
        400,
        `USD ${input.txType} requires an open tellerSessionId.`
      );
    }
    const resolved = await batchResolveProductGlsTx(
      tx,
      ctx,
      account.productCode,
      [
        { key: "teller", role: "TELLER_CASH", options: { assetCode: "USD" } },
        {
          key: "deposit",
          role: "DEPOSIT_CONTROL",
          options: { assetCode: "USD" },
        },
      ],
      db
    );
    if (input.txType === "CASH_DEPOSIT") {
      debitGl = resolved.teller.glCode;
      creditGl = resolved.deposit.glCode;
    } else {
      debitGl = resolved.deposit.glCode;
      creditGl = resolved.teller.glCode;
    }
  } else if (
    input.txType === "VAULT_BULLION_DEPOSIT" ||
    input.txType === "VAULT_BULLION_WITHDRAWAL"
  ) {
    const resolved = await batchResolveProductGlsTx(
      tx,
      ctx,
      account.productCode,
      [
        {
          key: "vault",
          role: "VAULT_BULLION",
          options: { assetCode: "GOLD_G" },
        },
        {
          key: "custody",
          role: "CUSTODY_LIABILITY",
          options: { assetCode: "GOLD_G" },
        },
      ],
      db
    );
    if (input.txType === "VAULT_BULLION_WITHDRAWAL") {
      const vaultGold = await readGlBalanceMinorTx(
        tx,
        ctx,
        account.officeId,
        resolved.vault.glCode,
        "GOLD_G",
        db
      );
      if (vaultGold < amountMinor) {
        throw new BankingError(
          "GOLD_RESERVE_DEFICIT",
          422,
          `Vault gold reserve (${vaultGold}) is insufficient for bullion withdrawal (${amountMinor}).`
        );
      }
      debitGl = resolved.custody.glCode;
      creditGl = resolved.vault.glCode;
    } else {
      debitGl = resolved.vault.glCode;
      creditGl = resolved.custody.glCode;
    }
  } else {
    // CUSTODY_FEE (USD only)
    const resolved = await batchResolveProductGlsTx(
      tx,
      ctx,
      account.productCode,
      [
        {
          key: "deposit",
          role: "DEPOSIT_CONTROL",
          options: { assetCode: "USD" },
        },
        { key: "fee", role: "FEE_INCOME", options: { assetCode: "USD" } },
      ],
      db
    );
    debitGl = resolved.deposit.glCode;
    creditGl = resolved.fee.glCode;
  }

  const nextLedger = isCredit
    ? curLedger + amountMinor
    : curLedger - amountMinor;
  const nextAvailable = nextLedger - curHolds;
  const nextStatus: DepositAccountStatus =
    account.status === "DORMANT" && isCredit ? "ACTIVE" : account.status;
  const txId = generateDeterministicDepositId("dtx", idemKey);

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: account.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `${input.txType} on ${account.accountNumber}: ${note}`,
      sourceModule: "deposits",
      sourceEntityId: account.accountId,
      legs: [
        {
          glCode: debitGl,
          assetCode: account.assetCode,
          side: "DEBIT",
          amountMinor,
          memo: `${input.txType} ${account.accountNumber}`,
        },
        {
          glCode: creditGl,
          assetCode: account.assetCode,
          side: "CREDIT",
          amountMinor,
          memo: `${input.txType} ${account.accountNumber}`,
        },
      ],
    },
    db
  );

  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null =
    null;
  const sessionIdClean = input.tellerSessionId?.trim() || null;

  if (input.txType === "CASH_DEPOSIT" || input.txType === "CASH_WITHDRAWAL") {
    const delta =
      input.txType === "CASH_DEPOSIT" ? amountMinor : -amountMinor;
    tellerOp = await prepareTellerCashDeltaTx(
      tx,
      ctx,
      {
        sessionId: sessionIdClean!,
        deltaMinor: delta,
        referenceId: txId,
        note: `${input.txType} ${account.accountNumber}`,
        journalEntryId: preparedJe.entryId,
      },
      db
    );
    if (tellerOp.session.officeId !== account.officeId) {
      throw new BankingError(
        "TELLER_OFFICE_MISMATCH",
        422,
        `Teller shift ${tellerOp.session.sessionId} belongs to office ${tellerOp.session.officeId}, cannot post against account in ${account.officeId}.`
      );
    }
  }

  const nowIso = ctx.nowIso || new Date().toISOString();
  const updatedAccount: DepositAccountDoc = {
    ...account,
    status: nextStatus,
    ledgerBalanceMinor: nextLedger.toString(10),
    availableBalanceMinor: nextAvailable.toString(10),
    lastActivityBusinessDate: ctx.businessDate,
    version: account.version + 1,
    updatedAt: nowIso,
  };

  const txDoc: DepositTransactionDoc = {
    txId,
    accountId: account.accountId,
    officeId: account.officeId,
    partyId: account.partyId,
    productCode: account.productCode,
    assetCode: account.assetCode,
    txType: input.txType,
    direction: isCredit ? "CREDIT" : "DEBIT",
    amountMinor: amountMinor.toString(10),
    runningLedgerMinor: nextLedger.toString(10),
    runningAvailableMinor: nextAvailable.toString(10),
    businessDate: ctx.businessDate,
    tellerSessionId: sessionIdClean,
    journalEntryId: preparedJe.entryId,
    referenceId: idemKey,
    note,
    reversed: false,
    reversedByTxId: null,
    createdByUserId: ctx.actorId,
    createdAt: nowIso,
  };

  const txRef = epochDocFromCtx(db, ctx, "deposit_transactions", txId);

  // === PHASE 3: WRITES ONLY ===
  return {
    account: updatedAccount,
    transaction: txDoc,
    txId,
    journalEntryId: preparedJe.entryId,
    ledgerBalanceMinor: nextLedger,
    availableBalanceMinor: nextAvailable,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      if (tellerOp) {
        tellerOp.commit(writeTx);
      }
      writeTx.update(accRef, {
        status: updatedAccount.status,
        ledgerBalanceMinor: updatedAccount.ledgerBalanceMinor,
        availableBalanceMinor: updatedAccount.availableBalanceMinor,
        lastActivityBusinessDate: updatedAccount.lastActivityBusinessDate,
        version: updatedAccount.version,
        updatedAt: updatedAccount.updatedAt,
      });
      writeTx.set(txRef, txDoc);
    },
  };
}

/**
 * Algorithm 7.5a: Place Earmarked Hold (DEPOSIT:PLACE_HOLD).
 * Posts DR DEPOSIT_CONTROL (USD) / CUSTODY_LIABILITY (GOLD_G) -> CR HOLD_ESCROW.
 */
export async function placeHoldTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: PlaceHoldInput,
  dbOverride?: Firestore
): Promise<{
  hold: AccountHoldDoc;
  holdId: string;
  journalEntryId: string;
  availableBalanceMinor: bigint;
  activeHoldsMinor: bigint;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const amountMinor = parseBigIntInput(input.amountMinor, "amountMinor");
  if (amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Hold amount must be strictly positive."
    );
  }
  const accountId = input.accountId?.trim() ?? "";
  const reason = input.reason?.trim() ?? "";
  if (!reason) {
    throw new BankingError(
      "VALIDATION_REASON_REQUIRED",
      400,
      "A non-empty reason is required to place an earmarked hold."
    );
  }
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:place-hold`;

  const holdId =
    input.holdId?.trim().toUpperCase() ||
    generateDeterministicDepositId("hld", idemKey);

  // === PHASE 1: ALL READS ===
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", accountId);
  const holdRef = epochDocFromCtx(db, ctx, "account_holds", holdId);
  const [accSnap, existingHoldSnap] = await Promise.all([
    tx.get(accRef),
    tx.get(holdRef),
  ]);

  if (!accSnap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${accountId} not found.`
    );
  }
  if (existingHoldSnap.exists) {
    throw new BankingError(
      "HOLD_DUPLICATE",
      409,
      `Hold ${holdId} already exists.`
    );
  }

  const account = accSnap.data() as DepositAccountDoc;
  if (account.status !== "ACTIVE") {
    throw new BankingError(
      "DEPOSIT_NOT_ACTIVE",
      422,
      `Cannot place hold on account ${account.accountId} in status ${account.status}.`
    );
  }

  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;
  if (curAvailable < amountMinor) {
    throw new BankingError(
      "DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE",
      422,
      `INSUFFICIENT_AVAILABLE_BALANCE: Available balance (${curAvailable}) is less than hold amount (${amountMinor}).`
    );
  }

  const sourceRole =
    account.assetCode === "USD" ? "DEPOSIT_CONTROL" : "CUSTODY_LIABILITY";
  const resolved = await batchResolveProductGlsTx(
    tx,
    ctx,
    account.productCode,
    [
      {
        key: "source",
        role: sourceRole,
        options: { assetCode: account.assetCode },
      },
      {
        key: "escrow",
        role: "HOLD_ESCROW",
        options: { assetCode: account.assetCode },
      },
    ],
    db
  );

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: account.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Place hold ${holdId} on ${account.accountNumber}: ${reason}`,
      sourceModule: "deposits",
      sourceEntityId: holdId,
      legs: [
        {
          glCode: resolved.source.glCode,
          assetCode: account.assetCode,
          side: "DEBIT",
          amountMinor,
          memo: `Earmark funds ${holdId}`,
        },
        {
          glCode: resolved.escrow.glCode,
          assetCode: account.assetCode,
          side: "CREDIT",
          amountMinor,
          memo: `Escrow hold ${holdId}`,
        },
      ],
    },
    db
  );

  const nextHolds = curHolds + amountMinor;
  const nextAvailable = curLedger - nextHolds;
  const nowIso = ctx.nowIso || new Date().toISOString();

  const holdDoc: AccountHoldDoc = {
    holdId,
    accountId: account.accountId,
    officeId: account.officeId,
    productCode: account.productCode,
    assetCode: account.assetCode,
    originalAmountMinor: amountMinor.toString(10),
    releasedAmountMinor: "0",
    capturedAmountMinor: "0",
    remainingAmountMinor: amountMinor.toString(10),
    status: "ACTIVE",
    reason,
    referenceId: input.referenceId?.trim() || null,
    placedBusinessDate: ctx.businessDate,
    lastModifiedBusinessDate: ctx.businessDate,
    placeJournalEntryId: preparedJe.entryId,
    releaseJournalEntryIds: [],
    version: 1,
    createdByUserId: ctx.actorId,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    hold: holdDoc,
    holdId,
    journalEntryId: preparedJe.entryId,
    availableBalanceMinor: nextAvailable,
    activeHoldsMinor: nextHolds,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      writeTx.update(accRef, {
        activeHoldsMinor: nextHolds.toString(10),
        availableBalanceMinor: nextAvailable.toString(10),
        version: account.version + 1,
        updatedAt: nowIso,
      });
      writeTx.set(holdRef, holdDoc);
    },
  };
}

/**
 * Algorithm 7.5b: Partial or Full Hold Release (DEPOSIT:RELEASE_HOLD).
 * Posts DR HOLD_ESCROW -> CR DEPOSIT_CONTROL (USD) / CUSTODY_LIABILITY (GOLD_G).
 */
export async function releaseHoldTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: ReleaseHoldInput,
  dbOverride?: Firestore
): Promise<{
  hold: AccountHoldDoc;
  holdId: string;
  status: DepositHoldStatus;
  remainingAmountMinor: bigint;
  journalEntryId: string;
  commit: (writeTx: Transaction) => void;
}> {
  const db = resolveDb(dbOverride);
  const holdId = input.holdId?.trim() ?? "";
  if (!holdId) {
    throw new BankingError("HOLD_NOT_FOUND", 404, "holdId is required.");
  }
  const idemKey =
    input.idempotencyKey?.trim() ||
    ctx.idempotencyKey ||
    `${ctx.requestId}:release-hold`;
  const reason = input.reason?.trim() || "Hold release";

  // === PHASE 1: READ HOLD ===
  const holdRef = epochDocFromCtx(db, ctx, "account_holds", holdId);
  const holdSnap = await tx.get(holdRef);
  if (!holdSnap.exists) {
    throw new BankingError("HOLD_NOT_FOUND", 404, `Hold ${holdId} not found.`);
  }
  const hold = holdSnap.data() as AccountHoldDoc;

  if (hold.status === "RELEASED" || hold.status === "CAPTURED") {
    throw new BankingError(
      "HOLD_ALREADY_TERMINAL",
      409,
      `Hold ${hold.holdId} is already ${hold.status}.`
    );
  }

  const remaining = BigInt(hold.remainingAmountMinor);
  const releaseAmt =
    input.releaseAmountMinor !== undefined && input.releaseAmountMinor !== null
      ? parseBigIntInput(input.releaseAmountMinor, "releaseAmountMinor")
      : remaining;

  if (releaseAmt <= 0n || releaseAmt > remaining) {
    throw new BankingError(
      "HOLD_RELEASE_EXCEEDS_REMAINING",
      422,
      `Release amount (${releaseAmt}) must be within (0, ${remaining}].`
    );
  }

  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", hold.accountId);
  const targetRole =
    hold.assetCode === "USD" ? "DEPOSIT_CONTROL" : "CUSTODY_LIABILITY";

  const [accSnap, resolved] = await Promise.all([
    tx.get(accRef),
    batchResolveProductGlsTx(
      tx,
      ctx,
      hold.productCode,
      [
        {
          key: "escrow",
          role: "HOLD_ESCROW",
          options: { assetCode: hold.assetCode },
        },
        {
          key: "target",
          role: targetRole,
          options: { assetCode: hold.assetCode },
        },
      ],
      db
    ),
  ]);

  if (!accSnap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${hold.accountId} not found.`
    );
  }
  const account = accSnap.data() as DepositAccountDoc;
  if (account.status === "CLOSED") {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_CLOSED",
      409,
      "Cannot release hold on a closed account."
    );
  }

  const preparedJe = await prepareJournalEntryTx(
    tx,
    ctx,
    {
      officeId: hold.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: idemKey,
      description: `Release hold ${hold.holdId} (${releaseAmt} of ${remaining}): ${reason}`,
      sourceModule: "deposits",
      sourceEntityId: hold.holdId,
      legs: [
        {
          glCode: resolved.escrow.glCode,
          assetCode: hold.assetCode,
          side: "DEBIT",
          amountMinor: releaseAmt,
          memo: `Release hold escrow ${hold.holdId}`,
        },
        {
          glCode: resolved.target.glCode,
          assetCode: hold.assetCode,
          side: "CREDIT",
          amountMinor: releaseAmt,
          memo: `Restore available balance ${account.accountNumber}`,
        },
      ],
    },
    db
  );

  const nextRemaining = remaining - releaseAmt;
  const nextReleased = BigInt(hold.releasedAmountMinor) + releaseAmt;
  const nextHoldStatus: DepositHoldStatus =
    nextRemaining === 0n ? "RELEASED" : "PARTIALLY_RELEASED";

  const nextAccHolds = BigInt(account.activeHoldsMinor) - releaseAmt;
  const nextAccAvailable = BigInt(account.ledgerBalanceMinor) - nextAccHolds;
  const nowIso = ctx.nowIso || new Date().toISOString();

  const updatedHold: AccountHoldDoc = {
    ...hold,
    releasedAmountMinor: nextReleased.toString(10),
    remainingAmountMinor: nextRemaining.toString(10),
    status: nextHoldStatus,
    lastModifiedBusinessDate: ctx.businessDate,
    releaseJournalEntryIds: [...hold.releaseJournalEntryIds, preparedJe.entryId],
    version: hold.version + 1,
    updatedAt: nowIso,
  };

  // === PHASE 3: WRITES ONLY ===
  return {
    hold: updatedHold,
    holdId: hold.holdId,
    status: nextHoldStatus,
    remainingAmountMinor: nextRemaining,
    journalEntryId: preparedJe.entryId,
    commit(writeTx: Transaction) {
      preparedJe.commit(writeTx);
      writeTx.update(holdRef, {
        releasedAmountMinor: updatedHold.releasedAmountMinor,
        remainingAmountMinor: updatedHold.remainingAmountMinor,
        status: updatedHold.status,
        lastModifiedBusinessDate: updatedHold.lastModifiedBusinessDate,
        releaseJournalEntryIds: updatedHold.releaseJournalEntryIds,
        version: updatedHold.version,
        updatedAt: updatedHold.updatedAt,
      });
      writeTx.update(accRef, {
        activeHoldsMinor: nextAccHolds.toString(10),
        availableBalanceMinor: nextAccAvailable.toString(10),
        version: account.version + 1,
        updatedAt: nowIso,
      });
    },
  };
}

/**
 * Algorithm 7.6a (LOCKED Cross-Module Hook for Steps 08–10):
 * Composable 2-phase customer deposit debit.
 */
export async function prepareDebitDepositTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode;
    referenceId: string;
    note: string;
    journalEntryId: string;
  },
  dbOverride?: Firestore
): Promise<
  PreparedSubLedgerMutation & {
    account: DepositAccountDoc;
    nextLedgerMinor: bigint;
    nextAvailableMinor: bigint;
  }
> {
  if (input.amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Debit amount must be strictly positive."
    );
  }
  const db = resolveDb(dbOverride);
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", input.accountId);
  const snap = await tx.get(accRef);
  if (!snap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${input.accountId} not found.`
    );
  }
  const account = snap.data() as DepositAccountDoc;
  const expectedAsset = input.expectedAssetCode ?? "USD";
  if (account.assetCode !== expectedAsset) {
    throw new BankingError(
      "DEPOSIT_ASSET_MISMATCH",
      422,
      `Expected ${expectedAsset} account, got ${account.assetCode}.`
    );
  }
  if (account.status !== "ACTIVE") {
    throw new BankingError(
      "DEPOSIT_NOT_ACTIVE",
      422,
      `Account ${account.accountId} is ${account.status}.`
    );
  }
  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;
  if (curAvailable < input.amountMinor) {
    throw new BankingError(
      "DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE",
      422,
      `INSUFFICIENT_AVAILABLE_BALANCE: Available ${curAvailable} < debit ${input.amountMinor}.`
    );
  }

  const nextLedgerMinor = curLedger - input.amountMinor;
  const nextAvailableMinor = nextLedgerMinor - curHolds;
  const txId = generateDeterministicDepositId(
    "dtx",
    `${input.journalEntryId}:${account.accountId}:DR`
  );
  const txRef = epochDocFromCtx(db, ctx, "deposit_transactions", txId);
  const nowIso = ctx.nowIso || new Date().toISOString();

  return {
    account,
    nextLedgerMinor,
    nextAvailableMinor,
    summary: {
      accountId: account.accountId,
      nextAvailableMinor: nextAvailableMinor.toString(10),
    },
    commit(writeTx: Transaction) {
      writeTx.update(accRef, {
        ledgerBalanceMinor: nextLedgerMinor.toString(10),
        availableBalanceMinor: nextAvailableMinor.toString(10),
        lastActivityBusinessDate: ctx.businessDate,
        version: account.version + 1,
        updatedAt: nowIso,
      });
      writeTx.set(txRef, {
        txId,
        accountId: account.accountId,
        officeId: account.officeId,
        partyId: account.partyId,
        productCode: account.productCode,
        assetCode: account.assetCode,
        txType: "INTERNAL_DEBIT",
        direction: "DEBIT",
        amountMinor: input.amountMinor.toString(10),
        runningLedgerMinor: nextLedgerMinor.toString(10),
        runningAvailableMinor: nextAvailableMinor.toString(10),
        businessDate: ctx.businessDate,
        tellerSessionId: null,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        reversed: false,
        reversedByTxId: null,
        createdByUserId: ctx.actorId,
        createdAt: nowIso,
      } satisfies DepositTransactionDoc);
    },
  };
}

/**
 * Algorithm 7.6b (LOCKED Cross-Module Hook for Steps 08–10):
 * Composable 2-phase customer deposit credit.
 */
export async function prepareCreditDepositTx(
  tx: Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode;
    referenceId: string;
    note: string;
    journalEntryId: string;
  },
  dbOverride?: Firestore
): Promise<
  PreparedSubLedgerMutation & {
    account: DepositAccountDoc;
    nextLedgerMinor: bigint;
    nextAvailableMinor: bigint;
  }
> {
  if (input.amountMinor <= 0n) {
    throw new BankingError(
      "INVALID_AMOUNT",
      400,
      "Credit amount must be strictly positive."
    );
  }
  const db = resolveDb(dbOverride);
  const accRef = epochDocFromCtx(db, ctx, "deposit_accounts", input.accountId);
  const snap = await tx.get(accRef);
  if (!snap.exists) {
    throw new BankingError(
      "DEPOSIT_ACCOUNT_NOT_FOUND",
      404,
      `Deposit account ${input.accountId} not found.`
    );
  }
  const account = snap.data() as DepositAccountDoc;
  const expectedAsset = input.expectedAssetCode ?? "USD";
  if (account.assetCode !== expectedAsset) {
    throw new BankingError(
      "DEPOSIT_ASSET_MISMATCH",
      422,
      `Expected ${expectedAsset} account, got ${account.assetCode}.`
    );
  }
  if (
    account.status === "CLOSED" ||
    account.status === "PENDING" ||
    account.status === "FROZEN"
  ) {
    throw new BankingError(
      "DEPOSIT_CANNOT_CREDIT_STATUS",
      422,
      `Cannot credit account in status ${account.status}.`
    );
  }

  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const nextLedgerMinor = curLedger + input.amountMinor;
  const nextAvailableMinor = nextLedgerMinor - curHolds;
  const nextStatus: DepositAccountStatus =
    account.status === "DORMANT" ? "ACTIVE" : account.status;
  const txId = generateDeterministicDepositId(
    "dtx",
    `${input.journalEntryId}:${account.accountId}:CR`
  );
  const txRef = epochDocFromCtx(db, ctx, "deposit_transactions", txId);
  const nowIso = ctx.nowIso || new Date().toISOString();

  return {
    account,
    nextLedgerMinor,
    nextAvailableMinor,
    summary: {
      accountId: account.accountId,
      nextAvailableMinor: nextAvailableMinor.toString(10),
    },
    commit(writeTx: Transaction) {
      writeTx.update(accRef, {
        status: nextStatus,
        ledgerBalanceMinor: nextLedgerMinor.toString(10),
        availableBalanceMinor: nextAvailableMinor.toString(10),
        lastActivityBusinessDate: ctx.businessDate,
        version: account.version + 1,
        updatedAt: nowIso,
      });
      writeTx.set(txRef, {
        txId,
        accountId: account.accountId,
        officeId: account.officeId,
        partyId: account.partyId,
        productCode: account.productCode,
        assetCode: account.assetCode,
        txType: "INTERNAL_CREDIT",
        direction: "CREDIT",
        amountMinor: input.amountMinor.toString(10),
        runningLedgerMinor: nextLedgerMinor.toString(10),
        runningAvailableMinor: nextAvailableMinor.toString(10),
        businessDate: ctx.businessDate,
        tellerSessionId: null,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        reversed: false,
        reversedByTxId: null,
        createdByUserId: ctx.actorId,
        createdAt: nowIso,
      } satisfies DepositTransactionDoc);
    },
  };
}

// === Query Helpers (Zero Composite Indexes) ===

export async function listDepositAccounts(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<DepositAccountDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "deposit_accounts")
    .where("officeId", "==", targetOffice)
    .get();
  return snap.docs
    .map((d) => d.data() as DepositAccountDoc)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listDepositTransactions(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<DepositTransactionDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "deposit_transactions")
    .where("officeId", "==", targetOffice)
    .get();
  return snap.docs
    .map((d) => d.data() as DepositTransactionDoc)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listAccountHolds(
  ctx: ExecutionContext,
  officeId?: string,
  dbOverride?: Firestore
): Promise<AccountHoldDoc[]> {
  const db = resolveDb(dbOverride);
  const targetOffice = officeId?.trim() || ctx.officeId;
  const snap = await epochColFromCtx(db, ctx, "account_holds")
    .where("officeId", "==", targetOffice)
    .get();
  return snap.docs
    .map((d) => d.data() as AccountHoldDoc)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
