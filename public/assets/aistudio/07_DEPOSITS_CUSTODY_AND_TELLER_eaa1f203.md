# 07 — Multi-Asset Deposits, Custody, Holds & Teller/Vault Operations (V3 Full-Depth Spec)

**Module Scope:** Physical Vault & Teller Cash Operations, Multi-Asset Wadiah Demand Deposits (`USD`) and Precious Metals Custody (`GOLD_G`), Partial/Full Earmarked Holds, and Composable 2-Phase Sub-Ledger Mutation Hooks.
**Domain Provenance:** Apache Fineract Module 04 (Teller & Cash Management) and Module 05 (Savings, Holds & Custody).
**Runtime Locks:** Next.js 15+ App Router (`import "server-only"` under `src/modules/deposits/**`), Firebase Admin SDK Firestore Transactions (no nested `runTransaction`), Zero-Float `bigint` minor units (`USD` scale 2: `100n = $1.00`; `GOLD_G` scale 3: `1000n = 1.000 g`), Dynamic Product-to-GL Resolution via `WAD-USD-01`, `GLD-CUST-01`, and `TELLER-OPS-01`.

---

## 1. Complete TypeScript Interfaces, Enums & Firestore Document Schemas

### 1.1 Canonical Enums & Type Definitions

```ts
// src/modules/deposits/types.ts
import "server-only";

export type DepositAssetCode = "USD" | "GOLD_G";
export type DepositProductCode = "WAD-USD-01" | "GLD-CUST-01";
export type TellerProductCode = "TELLER-OPS-01";

export type DepositAccountStatus =
  | "PENDING"
  | "ACTIVE"
  | "DORMANT"
  | "FROZEN"
  | "CLOSED";

export type DepositHoldStatus =
  | "ACTIVE"
  | "PARTIALLY_RELEASED"
  | "RELEASED"
  | "CAPTURED";

export type DepositTxDirection = "CREDIT" | "DEBIT";

export type DepositTxType =
  | "CASH_DEPOSIT"
  | "CASH_WITHDRAWAL"
  | "VAULT_BULLION_DEPOSIT"
  | "VAULT_BULLION_WITHDRAWAL"
  | "INTERNAL_DEBIT"
  | "INTERNAL_CREDIT"
  | "CUSTODY_FEE";

export type TellerShiftStatus = "OPEN" | "CLOSED";

export type TellerCashEventType =
  | "FUND_VAULT"
  | "ALLOCATE_TO_TELLER"
  | "CASH_IN"
  | "CASH_OUT"
  | "SHIFT_CLOSE_SETTLEMENT";
```

### 1.2 Firestore Document Schemas & Serialization Rules

All `bigint` monetary and commodity fields are persisted in Firestore as canonical base-10 integer strings (e.g., `"100000"` for `$1,000.00` USD or `"250000"` for `250.000 g` `GOLD_G`) and parsed via `BigInt(doc.field)` inside server services. Every API response and Server Action payload MUST pass through `serializeBigInts<T>(data)`.

```ts
// Collection: deposit_accounts/{accountId}
export interface DepositAccountDoc {
  accountId: string;
  accountNumber: string;           // Deterministic human-readable code, e.g. "WAD-000101" or "GLD-000201"
  officeId: string;
  partyId: string;                 // Must reference an ACTIVE party in parties/{partyId}
  productCode: DepositProductCode; // "WAD-USD-01" (USD) | "GLD-CUST-01" (GOLD_G)
  assetCode: DepositAssetCode;     // Strictly bound to productCode ("USD" | "GOLD_G")
  status: DepositAccountStatus;
  ledgerBalanceMinor: string;      // bigint string: total customer balance (available + held)
  activeHoldsMinor: string;        // bigint string: exact sum of remainingAmountMinor of ACTIVE/PARTIALLY_RELEASED holds
  availableBalanceMinor: string;   // bigint string: invariant === ledgerBalanceMinor - activeHoldsMinor >= 0n
  openedBusinessDate: string;      // YYYY-MM-DD
  lastActivityBusinessDate: string;// YYYY-MM-DD
  closedBusinessDate: string | null;
  statusReason: string | null;
  version: number;                 // Monotonically incremented on every mutation
  createdAt: string;               // ISO-8601 UTC timestamp
  updatedAt: string;               // ISO-8601 UTC timestamp
}

// Collection: deposit_transactions/{txId}
export interface DepositTransactionDoc {
  txId: string;
  accountId: string;
  officeId: string;
  partyId: string;
  productCode: DepositProductCode;
  assetCode: DepositAssetCode;
  txType: DepositTxType;
  direction: DepositTxDirection;
  amountMinor: string;             // bigint string, strictly > 0n
  runningLedgerMinor: string;      // bigint string after this tx
  runningAvailableMinor: string;   // bigint string after this tx
  businessDate: string;            // YYYY-MM-DD
  tellerSessionId: string | null;  // Populated for teller-mediated USD cash operations
  journalEntryId: string;          // 1-to-1 link to journal_entries/{journalEntryId}
  referenceId: string | null;      // External or cross-module contract/batch ID
  note: string;
  reversed: boolean;
  reversedByTxId: string | null;
  createdByUserId: string;
  createdAt: string;
}

// Collection: account_holds/{holdId}
export interface AccountHoldDoc {
  holdId: string;
  accountId: string;
  officeId: string;
  productCode: DepositProductCode;
  assetCode: DepositAssetCode;
  originalAmountMinor: string;     // bigint string, strictly > 0n
  releasedAmountMinor: string;     // bigint string, cumulative released
  capturedAmountMinor: string;     // bigint string, cumulative captured
  remainingAmountMinor: string;    // bigint string, invariant === original - released - captured
  status: DepositHoldStatus;
  reason: string;
  referenceId: string | null;      // Optional contract/order reference
  placedBusinessDate: string;
  lastModifiedBusinessDate: string;
  placeJournalEntryId: string;
  releaseJournalEntryIds: string[];
  version: number;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

// Collection: teller_sessions/{sessionId}
export interface TellerSessionDoc {
  sessionId: string;
  officeId: string;
  tellerUserId: string;
  assetCode: "USD";                // Teller drawers handle USD physical cash; GOLD_G stays in Main Vault (1110)
  businessDate: string;            // YYYY-MM-DD
  isFullDay: boolean;
  shiftStartTime: string | null;   // "HH:MM" (24h) when isFullDay === false; null when isFullDay === true
  shiftEndTime: string | null;     // "HH:MM" (24h) when isFullDay === false; null when isFullDay === true
  status: TellerShiftStatus;
  allocatedMinor: string;          // Cumulative vault -> teller allocations (Fineract txn_type 101)
  cashInMinor: string;             // Cumulative customer cash deposits & repayments (Fineract txn_type 103)
  cashOutMinor: string;            // Cumulative customer cash withdrawals & disbursements (Fineract txn_type 104)
  settledMinor: string;            // Amount physically returned to vault at shift close (Fineract txn_type 102)
  expectedCashMinor: string;       // Invariant while OPEN: allocated + cashIn - cashOut >= 0n
  declaredCashMinor: string | null;// Physical cash counted at shift close
  varianceMinor: string | null;    // declaredCashMinor - expectedCashMinor (negative = short, positive = over)
  closeJournalEntryId: string | null;
  openedAt: string;
  closedAt: string | null;
  version: number;
}

// Collection: teller_cash_events/{eventId}
export interface TellerCashEventDoc {
  eventId: string;
  sessionId: string | null;        // null for FUND_VAULT
  officeId: string;
  actorUserId: string;
  eventType: TellerCashEventType;
  assetCode: DepositAssetCode;
  amountMinor: string;             // bigint string, strictly > 0n (or 0n only for SHIFT_CLOSE_SETTLEMENT total shortage)
  businessDate: string;
  journalEntryId: string;
  referenceId: string | null;
  note: string;
  createdAt: string;
}
```

### 1.3 Query Patterns (Zero Composite Indexes)

| Collection | Single-Field Query + In-Memory Filter/Sort | Purpose |
| :--- | :--- | :--- |
| `deposit_accounts` | `.where("partyId", "==", ...)` + in-memory `status` / `productCode` filter | Unified party account lookup and closure checks |
| `deposit_accounts` | `.where("officeId", "==", ...)` + in-memory `assetCode` / `status` filter | Branch deposit and custody balance reconciliation |
| `deposit_transactions` | `.where("accountId", "==", ...)` + in-memory `businessDate` / `createdAt` desc sort | Account statement and chronological transaction history |
| `account_holds` | `.where("accountId", "==", ...)` + in-memory `status` filter & `createdAt` asc sort | Active holds verification and escrow reconciliation |
| `teller_sessions` | `.where("tellerUserId", "==", ...)` + in-memory `businessDate` & `status` filter | Active shift resolution and Fineract M04 overlap validation |
| `teller_sessions` | `.where("officeId", "==", ...)` + in-memory `businessDate` desc sort & `status` filter | Branch EOD teller reconciliation and open-shift guard |

### 1.4 Composable 2-Phase Cross-Module Hook Contracts (LOCKED)

Other domain modules (Murabaha `Step 08`, Salam `Step 09`, Investment Pool & Equity `Step 10`) MUST invoke these exact exported 2-phase hooks inside their outer `db.runTransaction(async (tx) => ...)` so sub-ledger mutations and GL postings commit atomically with zero nested transactions.

```ts
export interface PreparedSubLedgerMutation {
  readonly summary: Record<string, string>;
  commit(tx: FirebaseFirestore.Transaction): void;
}

// src/modules/deposits/deposit-service.ts
export async function prepareDebitDepositTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode; // Defaults to "USD"
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
): Promise<PreparedSubLedgerMutation & {
  account: DepositAccountDoc;
  nextLedgerMinor: bigint;
  nextAvailableMinor: bigint;
}>;

export async function prepareCreditDepositTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode; // Defaults to "USD"
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
): Promise<PreparedSubLedgerMutation & {
  account: DepositAccountDoc;
  nextLedgerMinor: bigint;
  nextAvailableMinor: bigint;
}>;

// src/modules/deposits/teller-service.ts
export async function prepareTellerCashDeltaTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    sessionId: string;
    deltaMinor: bigint; // Positive = CASH_IN (customer pays teller), Negative = CASH_OUT (teller pays customer)
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
): Promise<PreparedSubLedgerMutation & {
  session: TellerSessionDoc;
  nextExpectedCashMinor: bigint;
}>;
```

---

## 2. Complete State Transition Matrix

### 2.1 Deposit / Custody Account Lifecycle (`DEPOSIT:TRANSITION_STATUS`)

```mermaid
stateDiagram-v2
    [*] --> PENDING : DEPOSIT:OPEN (initialApprovalRequired=true)
    [*] --> ACTIVE : DEPOSIT:OPEN (immediate activation)
    PENDING --> ACTIVE : ACTIVATE
    PENDING --> CLOSED : CLOSE (zero balance, zero holds)
    ACTIVE --> DORMANT : MARK_DORMANT
    ACTIVE --> FROZEN : FREEZE
    ACTIVE --> CLOSED : CLOSE (ledger=0n && holds=0n)
    DORMANT --> ACTIVE : REACTIVATE
    DORMANT --> FROZEN : FREEZE
    DORMANT --> CLOSED : CLOSE (ledger=0n && holds=0n)
    FROZEN --> ACTIVE : UNFREEZE
    FROZEN --> CLOSED : CLOSE (ledger=0n && holds=0n)
    CLOSED --> [*]
```

| Current Status | Action / Target | Guard Conditions | Allowed Operations After Transition | Error Code on Violation |
| :--- | :--- | :--- | :--- | :--- |
| `PENDING` | `ACTIVE` | Parent `party.status === "ACTIVE"` | Deposits, withdrawals, holds, releases, internal debits/credits | `422 PARTY_NOT_ACTIVE` |
| `PENDING` | `CLOSED` | `ledgerBalanceMinor === 0n && activeHoldsMinor === 0n` | Terminal; read-only | `422 DEPOSIT_CLOSE_NONZERO_BALANCE` |
| `ACTIVE` | `DORMANT` | Explicit operator or dormancy sweep trigger | Credits allowed; customer debits/withdrawals blocked until reactivated | `409 DEPOSIT_INVALID_TRANSITION` |
| `ACTIVE` | `FROZEN` | Non-empty `reason` required | All debits, withdrawals, and new holds blocked; hold releases allowed | `400 VALIDATION_REASON_REQUIRED` |
| `ACTIVE` | `CLOSED` | `ledgerBalanceMinor === 0n && activeHoldsMinor === 0n` | Terminal; read-only | `422 DEPOSIT_CLOSE_NONZERO_BALANCE` or `422 DEPOSIT_CLOSE_ACTIVE_HOLDS` |
| `DORMANT` | `ACTIVE` | Explicit reactivation or verified customer deposit | Full operations restored | `409 DEPOSIT_INVALID_TRANSITION` |
| `DORMANT` | `FROZEN` | Non-empty `reason` required | Debits/holds blocked | `400 VALIDATION_REASON_REQUIRED` |
| `DORMANT` | `CLOSED` | `ledgerBalanceMinor === 0n && activeHoldsMinor === 0n` | Terminal; read-only | `422 DEPOSIT_CLOSE_NONZERO_BALANCE` or `422 DEPOSIT_CLOSE_ACTIVE_HOLDS` |
| `FROZEN` | `ACTIVE` | Non-empty `reason` required | Full operations restored | `400 VALIDATION_REASON_REQUIRED` |
| `FROZEN` | `CLOSED` | `ledgerBalanceMinor === 0n && activeHoldsMinor === 0n` | Terminal; read-only | `422 DEPOSIT_CLOSE_NONZERO_BALANCE` or `422 DEPOSIT_CLOSE_ACTIVE_HOLDS` |
| `CLOSED` | Any target | FORBIDDEN (terminal state) | None | `409 DEPOSIT_ACCOUNT_CLOSED` |

**Operational Status Guards:**
- `DEPOSIT:TX` (`CREDIT`): Allowed in `ACTIVE` (and `DORMANT`, which automatically restores status to `ACTIVE` on customer-initiated credit). Rejected in `PENDING` (`409 DEPOSIT_NOT_ACTIVE`), `FROZEN` (`422 DEPOSIT_ACCOUNT_FROZEN`), and `CLOSED` (`409 DEPOSIT_ACCOUNT_CLOSED`).
- `DEPOSIT:TX` (`DEBIT` / withdrawal) and `prepareDebitDepositTx`: Strictly requires `status === "ACTIVE"`. Rejected in `PENDING`, `DORMANT` (`422 DEPOSIT_ACCOUNT_DORMANT`), `FROZEN` (`422 DEPOSIT_ACCOUNT_FROZEN`), and `CLOSED` (`409 DEPOSIT_ACCOUNT_CLOSED`).
- `DEPOSIT:PLACE_HOLD`: Strictly requires `status === "ACTIVE"` and `availableBalanceMinor >= amountMinor`.
- `DEPOSIT:RELEASE_HOLD`: Allowed in `ACTIVE`, `DORMANT`, and `FROZEN` (releasing a hold frees earmarked funds without moving cash out of the bank). Rejected in `CLOSED`.

### 2.2 Account Hold Lifecycle (`DEPOSIT:PLACE_HOLD`, `DEPOSIT:RELEASE_HOLD`)

| Current Status | Action | Guard Conditions | Next Status | Error Code on Violation |
| :--- | :--- | :--- | :--- | :--- |
| `(none)` | `DEPOSIT:PLACE_HOLD` | `amountMinor > 0n && account.availableBalanceMinor >= amountMinor` | `ACTIVE` | `422 DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE` |
| `ACTIVE` | `DEPOSIT:RELEASE_HOLD` (partial) | `0n < releaseAmountMinor < remainingAmountMinor` | `PARTIALLY_RELEASED` | `422 HOLD_RELEASE_EXCEEDS_REMAINING` |
| `ACTIVE` | `DEPOSIT:RELEASE_HOLD` (full) | `releaseAmountMinor === remainingAmountMinor` | `RELEASED` | `422 HOLD_RELEASE_EXCEEDS_REMAINING` |
| `PARTIALLY_RELEASED` | `DEPOSIT:RELEASE_HOLD` (partial) | `0n < releaseAmountMinor < remainingAmountMinor` | `PARTIALLY_RELEASED` | `422 HOLD_RELEASE_EXCEEDS_REMAINING` |
| `PARTIALLY_RELEASED` | `DEPOSIT:RELEASE_HOLD` (full) | `releaseAmountMinor === remainingAmountMinor` | `RELEASED` | `422 HOLD_RELEASE_EXCEEDS_REMAINING` |
| `RELEASED` / `CAPTURED` | `DEPOSIT:RELEASE_HOLD` | FORBIDDEN (terminal hold state) | N/A | `409 HOLD_ALREADY_TERMINAL` |

### 2.3 Teller Shift Lifecycle (`TELLER_SHIFT:OPEN`, `TELLER_VAULT:ALLOCATE`, `TELLER_SHIFT:CLOSE`)

| Current Status | Command | Guard Conditions | Next Status | Error Code on Violation |
| :--- | :--- | :--- | :--- | :--- |
| `(none)` | `TELLER_SHIFT:OPEN` | No overlapping shift for `tellerUserId` on `businessDate`; if `!isFullDay`, `shiftStartTime < shiftEndTime` (rejects overnight shifts like `22:00-02:00`) | `OPEN` | `409 TELLER_SHIFT_OVERLAP` / `400 TELLER_INVALID_SHIFT_HOURS` |
| `OPEN` | `TELLER_VAULT:ALLOCATE` | `amountMinor > 0n`; `GL(1110, USD) >= amountMinor` | `OPEN` (`allocatedMinor += amountMinor`, `expectedCashMinor += amountMinor`) | `422 VAULT_INSUFFICIENT_CASH` |
| `OPEN` | `TELLER_SHIFT:CLOSE` | `declaredCashMinor >= 0n`; Maker-Checker gate enforced if `abs(declaredCashMinor - expectedCashMinor) >= 5000n` ($50.00) | `CLOSED` (`settledMinor = declaredCashMinor`, `varianceMinor = declared - expected`) | `400 INVALID_DECLARED_CASH` / `202 MAKER_CHECKER_PENDING` |
| `CLOSED` | Any write command | FORBIDDEN (terminal shift state) | N/A | `409 TELLER_SHIFT_ALREADY_CLOSED` |

**Idempotency Contract:** Every command carries `idempotencyKey`. If a completed command log with the same `idempotencyKey` exists, the command dispatcher returns the stored result without re-mutating balances or re-posting journal entries.

---

## 3. Complete Implementation-Grade Algorithmic Pseudocode

### Algorithm 7.1: Vault Funding (`TELLER_VAULT:FUND_VAULT`)

Funds Main Vault (`1110`) with either `USD` (credited against Statutory Capital Reserves `3220` so Total Assets reflects funded liquidity without netting to `$0`) or proprietary `GOLD_G` bullion (credited against Opening Balance Transfer Contra `1930`).

```ts
// File: src/modules/deposits/teller-service.ts
async function executeFundVault(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    officeId: string;
    assetCode: "USD" | "GOLD_G";
    amountMinor: bigint;
    note: string;
    idempotencyKey: string;
  }
): Promise<{ eventId: string; journalEntryId: string }> {
  // Phase 1 & 2: Validation
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Vault funding amount must be strictly positive.");
  }

  // Resolve GL roles dynamically from seeded product mappings
  let debitGlCode: string;
  let creditGlCode: string;
  if (cmd.assetCode === "USD") {
    const map = await loadProductGlMappingTx(tx, ctx, "TELLER-OPS-01");
    debitGlCode = map.roleBindings.VAULT_CASH;              // 1110
    creditGlCode = map.roleBindings.CAPITAL_FUNDING_CONTRA; // 3220
  } else {
    const map = await loadProductGlMappingTx(tx, ctx, "GLD-CUST-01");
    debitGlCode = map.roleBindings.VAULT_BULLION;           // 1110 (GOLD_G)
    creditGlCode = map.roleBindings.OPENING_CONTRA;         // 1930 (GOLD_G)
  }

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: cmd.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Vault funding (${cmd.assetCode}): ${cmd.note}`,
    sourceModule: "deposits_teller",
    sourceEntityId: cmd.idempotencyKey,
    legs: [
      { glCode: debitGlCode, assetCode: cmd.assetCode, side: "DEBIT", amountMinor: cmd.amountMinor },
      { glCode: creditGlCode, assetCode: cmd.assetCode, side: "CREDIT", amountMinor: cmd.amountMinor },
    ],
  });

  // Phase 3: Atomic writes
  const eventId = generateDeterministicId("tce", cmd.idempotencyKey);
  const eventRef = epochColFromCtx(db, ctx, "teller_cash_events").doc(eventId);
  preparedJe.commit(tx);
  tx.set(eventRef, {
    eventId,
    sessionId: null,
    officeId: cmd.officeId,
    actorUserId: ctx.actorId,
    eventType: "FUND_VAULT",
    assetCode: cmd.assetCode,
    amountMinor: cmd.amountMinor.toString(),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe.entryId,
    referenceId: cmd.idempotencyKey,
    note: cmd.note,
    createdAt: ctx.nowIso,
  } satisfies TellerCashEventDoc);

  return { eventId, journalEntryId: preparedJe.entryId };
}
```

### Algorithm 7.2: Open Teller Shift (`TELLER_SHIFT:OPEN`) & Allocate Vault Cash (`TELLER_VAULT:ALLOCATE`)

Restores Fineract Module 04's exact part-day time ordering and inclusive boundary overlap detection (`startA <= endB && startB <= endA` rejects shared boundary such as `09:00-13:00` vs `13:00-17:00`, while permitting a 1-minute gap `13:01-17:00`).

```ts
function parseClockMinutes(hhmm: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) {
    throw new BankingError("TELLER_INVALID_SHIFT_HOURS", 400, `Unparseable shift clock time: ${hhmm}`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

async function executeOpenTellerShift(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    officeId: string;
    tellerUserId: string;
    isFullDay: boolean;
    shiftStartTime: string | null;
    shiftEndTime: string | null;
    idempotencyKey: string;
  }
): Promise<{ sessionId: string }> {
  // Phase 1: Validate shift hours before querying existing shifts (Fineract M04 parity)
  let candStartMin = 0;
  let candEndMin = 1439;
  if (!cmd.isFullDay) {
    if (!cmd.shiftStartTime || !cmd.shiftEndTime) {
      throw new BankingError("TELLER_INVALID_SHIFT_HOURS", 400, "Part-day shifts require shiftStartTime and shiftEndTime.");
    }
    candStartMin = parseClockMinutes(cmd.shiftStartTime);
    candEndMin = parseClockMinutes(cmd.shiftEndTime);
    if (candEndMin <= candStartMin) {
      // Explicitly rejects overnight shifts (e.g. 22:00 to 02:00) and zero-length shifts
      throw new BankingError("TELLER_INVALID_SHIFT_HOURS", 400, "shiftEndTime must be strictly after shiftStartTime on the same business date.");
    }
  }

  // Query all shifts for this tellerUserId and filter in memory (zero composite indexes)
  const existingSnap = await tx.get(
    epochColFromCtx(db, ctx, "teller_sessions")
      .where("tellerUserId", "==", cmd.tellerUserId)
  );

  const relevantShifts = existingSnap.docs
    .map((doc) => doc.data() as TellerSessionDoc)
    .filter((s) => s.status === "OPEN" || s.businessDate === ctx.businessDate);

  for (const existing of relevantShifts) {
    if (existing.status === "OPEN") {
      throw new BankingError("TELLER_SHIFT_OVERLAP", 409, `Teller ${cmd.tellerUserId} already has an OPEN shift (${existing.sessionId}).`);
    }
    if (existing.businessDate !== ctx.businessDate) continue;
    if (cmd.isFullDay || existing.isFullDay) {
      throw new BankingError("TELLER_SHIFT_OVERLAP", 409, "Full-day shift overlaps with existing shift on the same business date.");
    }
    if (!existing.shiftStartTime || !existing.shiftEndTime) {
      throw new BankingError("TELLER_SHIFT_OVERLAP", 409, "Existing part-day shift has missing clock bounds; blocking conservatively.");
    }
    const existStartMin = parseClockMinutes(existing.shiftStartTime);
    const existEndMin = parseClockMinutes(existing.shiftEndTime);
    // Inclusive boundary overlap check (Fineract M04 parity: 09:00-13:00 overlaps 13:00-17:00)
    if (candStartMin <= existEndMin && existStartMin <= candEndMin) {
      throw new BankingError("TELLER_SHIFT_OVERLAP", 409, "Part-day shift overlaps an existing shift boundary.");
    }
  }

  // Phase 3: Persist OPEN shift
  const sessionId = generateDeterministicId("tsh", cmd.idempotencyKey);
  tx.set(epochColFromCtx(db, ctx, "teller_sessions").doc(sessionId), {
    sessionId,
    officeId: cmd.officeId,
    tellerUserId: cmd.tellerUserId,
    assetCode: "USD",
    businessDate: ctx.businessDate,
    isFullDay: cmd.isFullDay,
    shiftStartTime: cmd.isFullDay ? null : cmd.shiftStartTime,
    shiftEndTime: cmd.isFullDay ? null : cmd.shiftEndTime,
    status: "OPEN",
    allocatedMinor: "0",
    cashInMinor: "0",
    cashOutMinor: "0",
    settledMinor: "0",
    expectedCashMinor: "0",
    declaredCashMinor: null,
    varianceMinor: null,
    closeJournalEntryId: null,
    openedAt: ctx.nowIso,
    closedAt: null,
    version: 1,
  } satisfies TellerSessionDoc);

  return { sessionId };
}

async function executeAllocateVaultToTeller(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    sessionId: string;
    amountMinor: bigint;
    note: string;
    idempotencyKey: string;
  }
): Promise<{ journalEntryId: string; expectedCashMinor: bigint }> {
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Allocation amount must be strictly positive.");
  }

  // Phase 1: Read teller session, product mapping, and Main Vault (1110 USD) balance
  const sessionRef = epochColFromCtx(db, ctx, "teller_sessions").doc(cmd.sessionId);
  const [sessionSnap, map] = await Promise.all([
    tx.get(sessionRef),
    loadProductGlMappingTx(tx, ctx, "TELLER-OPS-01"),
  ]);
  if (!sessionSnap.exists) {
    throw new BankingError("TELLER_SESSION_NOT_FOUND", 404, `Teller session ${cmd.sessionId} not found.`);
  }
  const session = sessionSnap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError("TELLER_SHIFT_ALREADY_CLOSED", 409, "Cannot allocate cash to a closed teller shift.");
  }

  const vaultBalanceMinor = await readGlBalanceMinorTx(tx, session.officeId, map.roleBindings.VAULT_CASH, "USD");
  if (vaultBalanceMinor < cmd.amountMinor) {
    throw new BankingError("VAULT_INSUFFICIENT_CASH", 422, `Main vault USD balance (${vaultBalanceMinor}) is below allocation (${cmd.amountMinor}).`);
  }

  // Phase 2: Prepare balanced GL entry (DR 1120 / CR 1110)
  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: session.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Vault-to-Teller allocation for shift ${session.sessionId}: ${cmd.note}`,
    sourceModule: "deposits_teller",
    sourceEntityId: session.sessionId,
    legs: [
      { glCode: map.roleBindings.TELLER_CASH, assetCode: "USD", side: "DEBIT", amountMinor: cmd.amountMinor },
      { glCode: map.roleBindings.VAULT_CASH, assetCode: "USD", side: "CREDIT", amountMinor: cmd.amountMinor },
    ],
  });

  const nextAllocated = BigInt(session.allocatedMinor) + cmd.amountMinor;
  const nextExpected = BigInt(session.expectedCashMinor) + cmd.amountMinor;

  // Phase 3: Atomic writes
  preparedJe.commit(tx);
  tx.update(sessionRef, {
    allocatedMinor: nextAllocated.toString(),
    expectedCashMinor: nextExpected.toString(),
    version: session.version + 1,
  });
  const eventId = generateDeterministicId("tce", cmd.idempotencyKey);
  tx.set(epochColFromCtx(db, ctx, "teller_cash_events").doc(eventId), {
    eventId,
    sessionId: session.sessionId,
    officeId: session.officeId,
    actorUserId: ctx.actorId,
    eventType: "ALLOCATE_TO_TELLER",
    assetCode: "USD",
    amountMinor: cmd.amountMinor.toString(),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe.entryId,
    referenceId: session.sessionId,
    note: cmd.note,
    createdAt: ctx.nowIso,
  } satisfies TellerCashEventDoc);

  return { journalEntryId: preparedJe.entryId, expectedCashMinor: nextExpected };
}
```

### Algorithm 7.3: Close Teller Shift with Cash Over/Short Variance & Zero-Leg Omission (`TELLER_SHIFT:CLOSE`)

Enforces exact `BigInt` reconciliation and strictly omits the `DR VAULT_CASH` leg whenever `declaredCashMinor === 0n` (zero-leg safety). When `expectedCashMinor === 0n && declaredCashMinor === 0n`, closes cleanly with no journal entry required.

```ts
async function executeCloseTellerShift(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    sessionId: string;
    declaredCashMinor: bigint;
    note: string;
    idempotencyKey: string;
  }
): Promise<{
  sessionId: string;
  expectedCashMinor: bigint;
  declaredCashMinor: bigint;
  varianceMinor: bigint;
  journalEntryId: string | null;
}> {
  if (cmd.declaredCashMinor < 0n) {
    throw new BankingError("INVALID_DECLARED_CASH", 400, "Declared physical cash cannot be negative.");
  }

  // Phase 1: Read session and GL mapping
  const sessionRef = epochColFromCtx(db, ctx, "teller_sessions").doc(cmd.sessionId);
  const [sessionSnap, map] = await Promise.all([
    tx.get(sessionRef),
    loadProductGlMappingTx(tx, ctx, "TELLER-OPS-01"),
  ]);
  if (!sessionSnap.exists) {
    throw new BankingError("TELLER_SESSION_NOT_FOUND", 404, `Teller session ${cmd.sessionId} not found.`);
  }
  const session = sessionSnap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError("TELLER_SHIFT_ALREADY_CLOSED", 409, `Shift ${session.sessionId} is already CLOSED.`);
  }

  // Recompute expected cash from canonical Fineract M04 identity
  const expected =
    BigInt(session.allocatedMinor) +
    BigInt(session.cashInMinor) -
    BigInt(session.cashOutMinor);
  if (expected !== BigInt(session.expectedCashMinor)) {
    throw new BankingError("TELLER_INVARIANT_CORRUPTION", 500, "Stored expectedCashMinor diverged from drawer identity.");
  }

  const actual = cmd.declaredCashMinor;
  const variance = actual - expected; // negative = shortage, positive = overage

  // Build balanced legs with strict zero-leg omission
  const legs: JournalLegInput[] = [];
  if (expected === 0n && actual === 0n) {
    // Drawer never held cash or fully disbursed; zero GL movement needed
  } else if (actual === expected) {
    // Exact balance: DR 1110 actual / CR 1120 actual
    legs.push({ glCode: map.roleBindings.VAULT_CASH, assetCode: "USD", side: "DEBIT", amountMinor: actual });
    legs.push({ glCode: map.roleBindings.TELLER_CASH, assetCode: "USD", side: "CREDIT", amountMinor: expected });
  } else if (actual < expected) {
    // Cash Shortage: shortage = expected - actual > 0n
    const shortage = expected - actual;
    if (actual > 0n) {
      // Zero-leg safety: ONLY emit DR VAULT_CASH when actual > 0n
      legs.push({ glCode: map.roleBindings.VAULT_CASH, assetCode: "USD", side: "DEBIT", amountMinor: actual });
    }
    legs.push({ glCode: map.roleBindings.CASH_VARIANCE, assetCode: "USD", side: "DEBIT", amountMinor: shortage });
    legs.push({ glCode: map.roleBindings.TELLER_CASH, assetCode: "USD", side: "CREDIT", amountMinor: expected });
  } else {
    // Cash Overage: overage = actual - expected > 0n
    const overage = actual - expected;
    legs.push({ glCode: map.roleBindings.VAULT_CASH, assetCode: "USD", side: "DEBIT", amountMinor: actual });
    if (expected > 0n) {
      legs.push({ glCode: map.roleBindings.TELLER_CASH, assetCode: "USD", side: "CREDIT", amountMinor: expected });
    }
    legs.push({ glCode: map.roleBindings.CASH_VARIANCE, assetCode: "USD", side: "CREDIT", amountMinor: overage });
  }

  let preparedJe: PreparedJournalEntry | null = null;
  if (legs.length > 0) {
    preparedJe = await prepareJournalEntryTx(tx, ctx, {
      officeId: session.officeId,
      effectiveDate: ctx.businessDate,
      idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
      description: `Teller shift close ${session.sessionId} (expected=${expected}, actual=${actual}, variance=${variance}): ${cmd.note}`,
      sourceModule: "deposits_teller",
      sourceEntityId: session.sessionId,
      legs,
    });
  }

  // Phase 3: Atomic writes
  if (preparedJe) {
    preparedJe.commit(tx);
  }
  tx.update(sessionRef, {
    status: "CLOSED",
    settledMinor: actual.toString(),
    expectedCashMinor: "0",
    declaredCashMinor: actual.toString(),
    varianceMinor: variance.toString(),
    closeJournalEntryId: preparedJe ? preparedJe.entryId : null,
    closedAt: ctx.nowIso,
    version: session.version + 1,
  });

  const eventId = generateDeterministicId("tce", cmd.idempotencyKey);
  tx.set(epochColFromCtx(db, ctx, "teller_cash_events").doc(eventId), {
    eventId,
    sessionId: session.sessionId,
    officeId: session.officeId,
    actorUserId: ctx.actorId,
    eventType: "SHIFT_CLOSE_SETTLEMENT",
    assetCode: "USD",
    amountMinor: actual.toString(),
    businessDate: ctx.businessDate,
    journalEntryId: preparedJe ? preparedJe.entryId : "NONE_ZERO_BALANCE",
    referenceId: session.sessionId,
    note: cmd.note,
    createdAt: ctx.nowIso,
  } satisfies TellerCashEventDoc);

  return {
    sessionId: session.sessionId,
    expectedCashMinor: expected,
    declaredCashMinor: actual,
    varianceMinor: variance,
    journalEntryId: preparedJe ? preparedJe.entryId : null,
  };
}
```

### Algorithm 7.4: Deposit & Gold Custody Transactions (`DEPOSIT:TX`) & Gold Reserve Coverage Guard

Handles USD Wadiah cash deposits/withdrawals via an open teller drawer (`1120 <-> 2110`) and physical Gold Custody deposits/withdrawals via Main Vault bullion (`1110 <-> 2120`), enforcing `availableBalanceMinor >= 0n`, drawer `expectedCashMinor >= 0n`, and the Gold Reserve Coverage Identity.

```ts
// File: src/modules/deposits/deposit-service.ts
async function executeDepositTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    accountId: string;
    txType: "CASH_DEPOSIT" | "CASH_WITHDRAWAL" | "VAULT_BULLION_DEPOSIT" | "VAULT_BULLION_WITHDRAWAL" | "CUSTODY_FEE";
    amountMinor: bigint;
    tellerSessionId?: string;
    note: string;
    idempotencyKey: string;
  }
): Promise<{ txId: string; journalEntryId: string; ledgerBalanceMinor: bigint; availableBalanceMinor: bigint }> {
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Transaction amount must be strictly positive.");
  }

  // Phase 1: Read account and product GL mapping
  const accRef = epochColFromCtx(db, ctx, "deposit_accounts").doc(cmd.accountId);
  const accSnap = await tx.get(accRef);
  if (!accSnap.exists) {
    throw new BankingError("DEPOSIT_ACCOUNT_NOT_FOUND", 404, `Deposit account ${cmd.accountId} not found.`);
  }
  const account = accSnap.data() as DepositAccountDoc;
  const map = await loadProductGlMappingTx(tx, ctx, account.productCode);

  const isCredit = cmd.txType === "CASH_DEPOSIT" || cmd.txType === "VAULT_BULLION_DEPOSIT";
  const isDebit = !isCredit;

  // Enforce asset-to-txType binding
  if (account.assetCode === "USD" && (cmd.txType === "VAULT_BULLION_DEPOSIT" || cmd.txType === "VAULT_BULLION_WITHDRAWAL")) {
    throw new BankingError("ASSET_TX_TYPE_MISMATCH", 400, "USD deposit accounts cannot process bullion vault transactions.");
  }
  if (account.assetCode === "GOLD_G" && (cmd.txType === "CASH_DEPOSIT" || cmd.txType === "CASH_WITHDRAWAL")) {
    throw new BankingError("ASSET_TX_TYPE_MISMATCH", 400, "GOLD_G custody accounts must use VAULT_BULLION_DEPOSIT or VAULT_BULLION_WITHDRAWAL.");
  }

  // Enforce lifecycle status gates
  if (account.status === "CLOSED") {
    throw new BankingError("DEPOSIT_ACCOUNT_CLOSED", 409, "Account is permanently closed.");
  }
  if (account.status === "PENDING") {
    throw new BankingError("DEPOSIT_NOT_ACTIVE", 409, "Account must be activated before transacting.");
  }
  if (account.status === "FROZEN") {
    throw new BankingError("DEPOSIT_ACCOUNT_FROZEN", 422, "Account is frozen; deposits and withdrawals are blocked.");
  }
  if (account.status === "DORMANT" && isDebit) {
    throw new BankingError("DEPOSIT_ACCOUNT_DORMANT", 422, "Dormant account requires reactivation before debiting.");
  }

  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;

  if (isDebit && curAvailable < cmd.amountMinor) {
    throw new BankingError("DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE", 422, `Available balance (${curAvailable}) is below debit amount (${cmd.amountMinor}); held funds (${curHolds}) cannot be withdrawn.`
    );
  }

  const nextLedger = isCredit ? curLedger + cmd.amountMinor : curLedger - cmd.amountMinor;
  const nextAvailable = nextLedger - curHolds; // Guaranteed >= 0n
  const nextStatus: DepositAccountStatus = account.status === "DORMANT" && isCredit ? "ACTIVE" : account.status;

  // Resolve GL legs and optional teller drawer hook
  let debitGl: string;
  let creditGl: string;
  let tellerOp: Awaited<ReturnType<typeof prepareTellerCashDeltaTx>> | null = null;
  const txId = generateDeterministicId("dtx", cmd.idempotencyKey);

  if (cmd.txType === "CASH_DEPOSIT") {
    if (!cmd.tellerSessionId) {
      throw new BankingError("TELLER_SESSION_REQUIRED", 400, "USD CASH_DEPOSIT requires an open tellerSessionId.");
    }
    debitGl = map.roleBindings.TELLER_CASH;       // 1120
    creditGl = map.roleBindings.DEPOSIT_CONTROL;  // 2110
  } else if (cmd.txType === "CASH_WITHDRAWAL") {
    if (!cmd.tellerSessionId) {
      throw new BankingError("TELLER_SESSION_REQUIRED", 400, "USD CASH_WITHDRAWAL requires an open tellerSessionId.");
    }
    debitGl = map.roleBindings.DEPOSIT_CONTROL;   // 2110
    creditGl = map.roleBindings.TELLER_CASH;      // 1120
  } else if (cmd.txType === "VAULT_BULLION_DEPOSIT") {
    debitGl = map.roleBindings.VAULT_BULLION;     // 1110 (GOLD_G)
    creditGl = map.roleBindings.CUSTODY_LIABILITY;// 2120 (GOLD_G)
  } else if (cmd.txType === "VAULT_BULLION_WITHDRAWAL") {
    // Verify Main Vault GOLD_G physical inventory suffices before releasing bullion
    const vaultGold = await readGlBalanceMinorTx(tx, account.officeId, map.roleBindings.VAULT_BULLION, "GOLD_G");
    if (vaultGold < cmd.amountMinor) {
      throw new BankingError("GOLD_RESERVE_DEFICIT", 422, `Vault gold reserve (${vaultGold}) is insufficient for withdrawal (${cmd.amountMinor}).`);
    }
    debitGl = map.roleBindings.CUSTODY_LIABILITY; // 2120 (GOLD_G)
    creditGl = map.roleBindings.VAULT_BULLION;    // 1110 (GOLD_G)
  } else {
    // CUSTODY_FEE (USD only)
    debitGl = map.roleBindings.DEPOSIT_CONTROL;   // 2110
    creditGl = map.roleBindings.FEE_INCOME;       // 4210
  }

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: account.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `${cmd.txType} on ${account.accountNumber}: ${cmd.note}`,
    sourceModule: "deposits_teller",
    sourceEntityId: account.accountId,
    legs: [
      { glCode: debitGl, assetCode: account.assetCode, side: "DEBIT", amountMinor: cmd.amountMinor },
      { glCode: creditGl, assetCode: account.assetCode, side: "CREDIT", amountMinor: cmd.amountMinor },
    ],
  });

  if (cmd.txType === "CASH_DEPOSIT" || cmd.txType === "CASH_WITHDRAWAL") {
    const delta = cmd.txType === "CASH_DEPOSIT" ? cmd.amountMinor : -cmd.amountMinor;
    tellerOp = await prepareTellerCashDeltaTx(tx, ctx, {
      sessionId: cmd.tellerSessionId!,
      deltaMinor: delta,
      referenceId: txId,
      note: `${cmd.txType} ${account.accountNumber}`,
      journalEntryId: preparedJe.entryId,
    });
  }

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  if (tellerOp) {
    tellerOp.commit(tx);
  }
  tx.update(accRef, {
    status: nextStatus,
    ledgerBalanceMinor: nextLedger.toString(),
    availableBalanceMinor: nextAvailable.toString(),
    lastActivityBusinessDate: ctx.businessDate,
    version: account.version + 1,
    updatedAt: ctx.nowIso,
  });
  tx.set(epochColFromCtx(db, ctx, "deposit_transactions").doc(txId), {
    txId,
    accountId: account.accountId,
    officeId: account.officeId,
    partyId: account.partyId,
    productCode: account.productCode,
    assetCode: account.assetCode,
    txType: cmd.txType,
    direction: isCredit ? "CREDIT" : "DEBIT",
    amountMinor: cmd.amountMinor.toString(),
    runningLedgerMinor: nextLedger.toString(),
    runningAvailableMinor: nextAvailable.toString(),
    businessDate: ctx.businessDate,
    tellerSessionId: cmd.tellerSessionId ?? null,
    journalEntryId: preparedJe.entryId,
    referenceId: cmd.idempotencyKey,
    note: cmd.note,
    reversed: false,
    reversedByTxId: null,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
  } satisfies DepositTransactionDoc);

  return {
    txId,
    journalEntryId: preparedJe.entryId,
    ledgerBalanceMinor: nextLedger,
    availableBalanceMinor: nextAvailable,
  };
}
```

**Gold Reserve Coverage Identity (Enforced on Every `GOLD_G` Reconciliation & Health Audit):**
For every branch `officeId` and system-wide aggregate:
1. **Reserve Coverage Inequality:** `GL(1110, GOLD_G) >= GL(2120, GOLD_G) + GL(2130, GOLD_G)` (Main Vault physical bullion MUST at all times equal or exceed total unencumbered customer custody liabilities plus earmarked gold holds).
2. **Exact Trial-Balance Identity:** `GL(1110, GOLD_G) === GL(2120, GOLD_G) + GL(2130, GOLD_G) + CR_Balance(1930, GOLD_G)` where `CR_Balance(1930, GOLD_G)` represents bank-owned proprietary bullion funded via `TELLER_VAULT:FUND_VAULT`.

### Algorithm 7.5: Partial & Full Earmarked Holds (`DEPOSIT:PLACE_HOLD`, `DEPOSIT:RELEASE_HOLD`)

```ts
async function executePlaceHold(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    accountId: string;
    amountMinor: bigint;
    reason: string;
    referenceId?: string;
    idempotencyKey: string;
  }
): Promise<{ holdId: string; journalEntryId: string; availableBalanceMinor: bigint; activeHoldsMinor: bigint }> {
  if (cmd.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Hold amount must be strictly positive.");
  }

  const accRef = epochColFromCtx(db, ctx, "deposit_accounts").doc(cmd.accountId);
  const accSnap = await tx.get(accRef);
  if (!accSnap.exists) {
    throw new BankingError("DEPOSIT_ACCOUNT_NOT_FOUND", 404, `Deposit account ${cmd.accountId} not found.`);
  }
  const account = accSnap.data() as DepositAccountDoc;
  if (account.status !== "ACTIVE") {
    throw new BankingError("DEPOSIT_NOT_ACTIVE", 422, `Cannot place hold on account in status ${account.status}.`);
  }

  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;
  if (curAvailable < cmd.amountMinor) {
    throw new BankingError("DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE", 422, `Available balance (${curAvailable}) is less than hold amount (${cmd.amountMinor}).`);
  }

  const map = await loadProductGlMappingTx(tx, ctx, account.productCode);
  const sourceLiabGl = account.assetCode === "USD" ? map.roleBindings.DEPOSIT_CONTROL : map.roleBindings.CUSTODY_LIABILITY; // 2110 or 2120
  const escrowGl = map.roleBindings.HOLD_ESCROW; // 2130

  const holdId = generateDeterministicId("hld", cmd.idempotencyKey);
  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: account.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Place hold ${holdId} on ${account.accountNumber}: ${cmd.reason}`,
    sourceModule: "deposits_teller",
    sourceEntityId: holdId,
    legs: [
      { glCode: sourceLiabGl, assetCode: account.assetCode, side: "DEBIT", amountMinor: cmd.amountMinor },
      { glCode: escrowGl, assetCode: account.assetCode, side: "CREDIT", amountMinor: cmd.amountMinor },
    ],
  });

  const nextHolds = curHolds + cmd.amountMinor;
  const nextAvailable = curLedger - nextHolds; // Invariant >= 0n

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  tx.update(accRef, {
    activeHoldsMinor: nextHolds.toString(),
    availableBalanceMinor: nextAvailable.toString(),
    version: account.version + 1,
    updatedAt: ctx.nowIso,
  });
  tx.set(epochColFromCtx(db, ctx, "account_holds").doc(holdId), {
    holdId,
    accountId: account.accountId,
    officeId: account.officeId,
    productCode: account.productCode,
    assetCode: account.assetCode,
    originalAmountMinor: cmd.amountMinor.toString(),
    releasedAmountMinor: "0",
    capturedAmountMinor: "0",
    remainingAmountMinor: cmd.amountMinor.toString(),
    status: "ACTIVE",
    reason: cmd.reason,
    referenceId: cmd.referenceId ?? null,
    placedBusinessDate: ctx.businessDate,
    lastModifiedBusinessDate: ctx.businessDate,
    placeJournalEntryId: preparedJe.entryId,
    releaseJournalEntryIds: [],
    version: 1,
    createdByUserId: ctx.actorId,
    createdAt: ctx.nowIso,
    updatedAt: ctx.nowIso,
  } satisfies AccountHoldDoc);

  return { holdId, journalEntryId: preparedJe.entryId, availableBalanceMinor: nextAvailable, activeHoldsMinor: nextHolds };
}

async function executeReleaseHold(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  cmd: {
    holdId: string;
    releaseAmountMinor?: bigint; // Optional: omit to release full remainingAmountMinor
    reason: string;
    idempotencyKey: string;
  }
): Promise<{ holdId: string; status: DepositHoldStatus; remainingAmountMinor: bigint; journalEntryId: string }> {
  const holdRef = epochColFromCtx(db, ctx, "account_holds").doc(cmd.holdId);
  const holdSnap = await tx.get(holdRef);
  if (!holdSnap.exists) {
    throw new BankingError("HOLD_NOT_FOUND", 404, `Hold ${cmd.holdId} not found.`);
  }
  const hold = holdSnap.data() as AccountHoldDoc;
  if (hold.status === "RELEASED" || hold.status === "CAPTURED") {
    throw new BankingError("HOLD_ALREADY_TERMINAL", 409, `Hold ${hold.holdId} is already ${hold.status}.`);
  }

  const remaining = BigInt(hold.remainingAmountMinor);
  const releaseAmt = cmd.releaseAmountMinor ?? remaining;
  if (releaseAmt <= 0n || releaseAmt > remaining) {
    throw new BankingError("HOLD_RELEASE_EXCEEDS_REMAINING", 422, `Release amount (${releaseAmt}) must be within (0, ${remaining}].`);
  }

  const accRef = epochColFromCtx(db, ctx, "deposit_accounts").doc(hold.accountId);
  const [accSnap, map] = await Promise.all([
    tx.get(accRef),
    loadProductGlMappingTx(tx, ctx, hold.productCode),
  ]);
  if (!accSnap.exists) {
    throw new BankingError("DEPOSIT_ACCOUNT_NOT_FOUND", 404, `Deposit account ${hold.accountId} not found.`);
  }
  const account = accSnap.data() as DepositAccountDoc;
  if (account.status === "CLOSED") {
    throw new BankingError("DEPOSIT_ACCOUNT_CLOSED", 409, "Cannot release hold on a closed account.");
  }

  const targetLiabGl = hold.assetCode === "USD" ? map.roleBindings.DEPOSIT_CONTROL : map.roleBindings.CUSTODY_LIABILITY;
  const escrowGl = map.roleBindings.HOLD_ESCROW; // 2130

  const preparedJe = await prepareJournalEntryTx(tx, ctx, {
    officeId: hold.officeId,
    effectiveDate: ctx.businessDate,
    idempotencyKey: ctx.idempotencyKey ?? cmd.idempotencyKey,
    description: `Release hold ${hold.holdId} (${releaseAmt} of ${remaining}): ${cmd.reason}`,
    sourceModule: "deposits_teller",
    sourceEntityId: hold.holdId,
    legs: [
      { glCode: escrowGl, assetCode: hold.assetCode, side: "DEBIT", amountMinor: releaseAmt },
      { glCode: targetLiabGl, assetCode: hold.assetCode, side: "CREDIT", amountMinor: releaseAmt },
    ],
  });

  const nextRemaining = remaining - releaseAmt;
  const nextReleased = BigInt(hold.releasedAmountMinor) + releaseAmt;
  const nextHoldStatus: DepositHoldStatus = nextRemaining === 0n ? "RELEASED" : "PARTIALLY_RELEASED";

  const nextAccHolds = BigInt(account.activeHoldsMinor) - releaseAmt;
  const nextAccAvailable = BigInt(account.ledgerBalanceMinor) - nextAccHolds;

  // Phase 3: Atomic commit
  preparedJe.commit(tx);
  tx.update(holdRef, {
    releasedAmountMinor: nextReleased.toString(),
    remainingAmountMinor: nextRemaining.toString(),
    status: nextHoldStatus,
    lastModifiedBusinessDate: ctx.businessDate,
    releaseJournalEntryIds: [...hold.releaseJournalEntryIds, preparedJe.entryId],
    version: hold.version + 1,
    updatedAt: ctx.nowIso,
  });
  tx.update(accRef, {
    activeHoldsMinor: nextAccHolds.toString(),
    availableBalanceMinor: nextAccAvailable.toString(),
    version: account.version + 1,
    updatedAt: ctx.nowIso,
  });

  return {
    holdId: hold.holdId,
    status: nextHoldStatus,
    remainingAmountMinor: nextRemaining,
    journalEntryId: preparedJe.entryId,
  };
}
```

### Algorithm 7.6: Composable 2-Phase Cross-Module Hooks (`prepareDebitDepositTx`, `prepareCreditDepositTx`, `prepareTellerCashDeltaTx`)

These helpers execute strictly in Phase 1 (Firestore reads) and Phase 2 (domain validation), returning a synchronous `commit(tx)` closure for Phase 3 so caller transactions never nest `runTransaction` or interleave reads after writes.

```ts
export async function prepareDebitDepositTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode;
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
) {
  if (input.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Debit amount must be strictly positive.");
  }
  const accRef = epochColFromCtx(db, ctx, "deposit_accounts").doc(input.accountId);
  const snap = await tx.get(accRef);
  if (!snap.exists) {
    throw new BankingError("DEPOSIT_ACCOUNT_NOT_FOUND", 404, `Deposit account ${input.accountId} not found.`);
  }
  const account = snap.data() as DepositAccountDoc;
  const expectedAsset = input.expectedAssetCode ?? "USD";
  if (account.assetCode !== expectedAsset) {
    throw new BankingError("DEPOSIT_ASSET_MISMATCH", 422, `Expected ${expectedAsset} account, got ${account.assetCode}.`);
  }
  if (account.status !== "ACTIVE") {
    throw new BankingError("DEPOSIT_NOT_ACTIVE", 422, `Account ${account.accountId} is ${account.status}.`);
  }
  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const curAvailable = curLedger - curHolds;
  if (curAvailable < input.amountMinor) {
    throw new BankingError("DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE", 422, `Available ${curAvailable} < debit ${input.amountMinor}.`);
  }
  const nextLedgerMinor = curLedger - input.amountMinor;
  const nextAvailableMinor = nextLedgerMinor - curHolds;
  const txId = generateDeterministicId("dtx", `${input.journalEntryId}:${account.accountId}:DR`);

  return {
    account,
    nextLedgerMinor,
    nextAvailableMinor,
    summary: { accountId: account.accountId, nextAvailableMinor: nextAvailableMinor.toString() },
    commit(writeTx: FirebaseFirestore.Transaction) {
      writeTx.update(accRef, {
        ledgerBalanceMinor: nextLedgerMinor.toString(),
        availableBalanceMinor: nextAvailableMinor.toString(),
        lastActivityBusinessDate: ctx.businessDate,
        version: account.version + 1,
        updatedAt: ctx.nowIso,
      });
      writeTx.set(epochColFromCtx(db, ctx, "deposit_transactions").doc(txId), {
        txId,
        accountId: account.accountId,
        officeId: account.officeId,
        partyId: account.partyId,
        productCode: account.productCode,
        assetCode: account.assetCode,
        txType: "INTERNAL_DEBIT",
        direction: "DEBIT",
        amountMinor: input.amountMinor.toString(),
        runningLedgerMinor: nextLedgerMinor.toString(),
        runningAvailableMinor: nextAvailableMinor.toString(),
        businessDate: ctx.businessDate,
        tellerSessionId: null,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        reversed: false,
        reversedByTxId: null,
        createdByUserId: ctx.actorId,
        createdAt: ctx.nowIso,
      } satisfies DepositTransactionDoc);
    },
  };
}

export async function prepareCreditDepositTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    accountId: string;
    amountMinor: bigint;
    expectedAssetCode?: DepositAssetCode;
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
) {
  if (input.amountMinor <= 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Credit amount must be strictly positive.");
  }
  const accRef = epochColFromCtx(db, ctx, "deposit_accounts").doc(input.accountId);
  const snap = await tx.get(accRef);
  if (!snap.exists) {
    throw new BankingError("DEPOSIT_ACCOUNT_NOT_FOUND", 404, `Deposit account ${input.accountId} not found.`);
  }
  const account = snap.data() as DepositAccountDoc;
  const expectedAsset = input.expectedAssetCode ?? "USD";
  if (account.assetCode !== expectedAsset) {
    throw new BankingError("DEPOSIT_ASSET_MISMATCH", 422, `Expected ${expectedAsset} account, got ${account.assetCode}.`);
  }
  if (account.status === "CLOSED" || account.status === "PENDING" || account.status === "FROZEN") {
    throw new BankingError("DEPOSIT_CANNOT_CREDIT_STATUS", 422, `Cannot credit account in status ${account.status}.`);
  }
  const curLedger = BigInt(account.ledgerBalanceMinor);
  const curHolds = BigInt(account.activeHoldsMinor);
  const nextLedgerMinor = curLedger + input.amountMinor;
  const nextAvailableMinor = nextLedgerMinor - curHolds;
  const nextStatus: DepositAccountStatus = account.status === "DORMANT" ? "ACTIVE" : account.status;
  const txId = generateDeterministicId("dtx", `${input.journalEntryId}:${account.accountId}:CR`);

  return {
    account,
    nextLedgerMinor,
    nextAvailableMinor,
    summary: { accountId: account.accountId, nextAvailableMinor: nextAvailableMinor.toString() },
    commit(writeTx: FirebaseFirestore.Transaction) {
      writeTx.update(accRef, {
        status: nextStatus,
        ledgerBalanceMinor: nextLedgerMinor.toString(),
        availableBalanceMinor: nextAvailableMinor.toString(),
        lastActivityBusinessDate: ctx.businessDate,
        version: account.version + 1,
        updatedAt: ctx.nowIso,
      });
      writeTx.set(epochColFromCtx(db, ctx, "deposit_transactions").doc(txId), {
        txId,
        accountId: account.accountId,
        officeId: account.officeId,
        partyId: account.partyId,
        productCode: account.productCode,
        assetCode: account.assetCode,
        txType: "INTERNAL_CREDIT",
        direction: "CREDIT",
        amountMinor: input.amountMinor.toString(),
        runningLedgerMinor: nextLedgerMinor.toString(),
        runningAvailableMinor: nextAvailableMinor.toString(),
        businessDate: ctx.businessDate,
        tellerSessionId: null,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        reversed: false,
        reversedByTxId: null,
        createdByUserId: ctx.actorId,
        createdAt: ctx.nowIso,
      } satisfies DepositTransactionDoc);
    },
  };
}

export async function prepareTellerCashDeltaTx(
  tx: FirebaseFirestore.Transaction,
  ctx: ExecutionContext,
  input: {
    sessionId: string;
    deltaMinor: bigint;
    referenceId: string;
    note: string;
    journalEntryId: string;
  }
) {
  if (input.deltaMinor === 0n) {
    throw new BankingError("INVALID_AMOUNT", 400, "Teller cash delta cannot be zero.");
  }
  const sessionRef = epochColFromCtx(db, ctx, "teller_sessions").doc(input.sessionId);
  const snap = await tx.get(sessionRef);
  if (!snap.exists) {
    throw new BankingError("TELLER_SESSION_NOT_FOUND", 404, `Teller session ${input.sessionId} not found.`);
  }
  const session = snap.data() as TellerSessionDoc;
  if (session.status !== "OPEN") {
    throw new BankingError("TELLER_SHIFT_ALREADY_CLOSED", 409, `Teller session ${session.sessionId} is CLOSED.`);
  }
  const curExpected = BigInt(session.expectedCashMinor);
  const nextExpectedCashMinor = curExpected + input.deltaMinor;
  if (nextExpectedCashMinor < 0n) {
    throw new BankingError("TELLER_INSUFFICIENT_DRAWER_CASH", 422, `Drawer netCash (${curExpected}) is insufficient for cash-out (${-input.deltaMinor}).`
    );
  }
  const isCashIn = input.deltaMinor > 0n;
  const absDelta = isCashIn ? input.deltaMinor : -input.deltaMinor;
  const nextCashIn = isCashIn ? BigInt(session.cashInMinor) + absDelta : BigInt(session.cashInMinor);
  const nextCashOut = isCashIn ? BigInt(session.cashOutMinor) : BigInt(session.cashOutMinor) + absDelta;
  const eventId = generateDeterministicId("tce", `${input.journalEntryId}:${session.sessionId}`);

  return {
    session,
    nextExpectedCashMinor,
    summary: { sessionId: session.sessionId, nextExpectedCashMinor: nextExpectedCashMinor.toString() },
    commit(writeTx: FirebaseFirestore.Transaction) {
      writeTx.update(sessionRef, {
        cashInMinor: nextCashIn.toString(),
        cashOutMinor: nextCashOut.toString(),
        expectedCashMinor: nextExpectedCashMinor.toString(),
        version: session.version + 1,
      });
      writeTx.set(epochColFromCtx(db, ctx, "teller_cash_events").doc(eventId), {
        eventId,
        sessionId: session.sessionId,
        officeId: session.officeId,
        actorUserId: ctx.actorId,
        eventType: isCashIn ? "CASH_IN" : "CASH_OUT",
        assetCode: "USD",
        amountMinor: absDelta.toString(),
        businessDate: ctx.businessDate,
        journalEntryId: input.journalEntryId,
        referenceId: input.referenceId,
        note: input.note,
        createdAt: ctx.nowIso,
      } satisfies TellerCashEventDoc);
    },
  };
}
```

---

## 4. Exact Debit/Credit Posting Tables (Primary Events & Mirror Reversals)

All GL codes are resolved dynamically from Product-to-GL role mappings (`WAD-USD-01`, `GLD-CUST-01`, `TELLER-OPS-01`). Every journal entry MUST satisfy `sum(DEBIT) === sum(CREDIT)` within a single `assetCode` and emit zero `0n` legs.

| Lifecycle Event | Product Mapping | Asset | Primary Entry (DR / CR) | Mirror Reversal / Undo (DR / CR) |
| :--- | :--- | :---: | :--- | :--- |
| **Vault Funding (USD)** (`TELLER_VAULT:FUND_VAULT`) | `TELLER-OPS-01` | `USD` | `DR VAULT_CASH (1110)` `A` / `CR CAPITAL_FUNDING_CONTRA (3220)` `A` | `DR CAPITAL_FUNDING_CONTRA (3220)` `A` / `CR VAULT_CASH (1110)` `A` |
| **Vault Funding (GOLD_G)** (`TELLER_VAULT:FUND_VAULT`) | `GLD-CUST-01` | `GOLD_G` | `DR VAULT_BULLION (1110)` `G` / `CR OPENING_CONTRA (1930)` `G` | `DR OPENING_CONTRA (1930)` `G` / `CR VAULT_BULLION (1110)` `G` |
| **Vault -> Teller Allocate** (`TELLER_VAULT:ALLOCATE`) | `TELLER-OPS-01` | `USD` | `DR TELLER_CASH (1120)` `X` / `CR VAULT_CASH (1110)` `X` | `DR VAULT_CASH (1110)` `X` / `CR TELLER_CASH (1120)` `X` |
| **USD Cash Deposit** (`DEPOSIT:TX`) | `WAD-USD-01` | `USD` | `DR TELLER_CASH (1120)` `A` / `CR DEPOSIT_CONTROL (2110)` `A` | `DR DEPOSIT_CONTROL (2110)` `A` / `CR TELLER_CASH (1120)` `A` |
| **USD Cash Withdrawal** (`DEPOSIT:TX`) | `WAD-USD-01` | `USD` | `DR DEPOSIT_CONTROL (2110)` `A` / `CR TELLER_CASH (1120)` `A` | `DR TELLER_CASH (1120)` `A` / `CR DEPOSIT_CONTROL (2110)` `A` |
| **Gold Custody Deposit** (`DEPOSIT:TX`) | `GLD-CUST-01` | `GOLD_G` | `DR VAULT_BULLION (1110)` `G` / `CR CUSTODY_LIABILITY (2120)` `G` | `DR CUSTODY_LIABILITY (2120)` `G` / `CR VAULT_BULLION (1110)` `G` |
| **Gold Custody Withdrawal** (`DEPOSIT:TX`) | `GLD-CUST-01` | `GOLD_G` | `DR CUSTODY_LIABILITY (2120)` `G` / `CR VAULT_BULLION (1110)` `G` | `DR VAULT_BULLION (1110)` `G` / `CR CUSTODY_LIABILITY (2120)` `G` |
| **Custody / Service Fee** (`DEPOSIT:TX`) | `WAD-USD-01` | `USD` | `DR DEPOSIT_CONTROL (2110)` `F` / `CR FEE_INCOME (4210)` `F` | `DR FEE_INCOME (4210)` `F` / `CR DEPOSIT_CONTROL (2110)` `F` |
| **Place Hold (USD)** (`DEPOSIT:PLACE_HOLD`) | `WAD-USD-01` | `USD` | `DR DEPOSIT_CONTROL (2110)` `H` / `CR HOLD_ESCROW (2130)` `H` | `DR HOLD_ESCROW (2130)` `H` / `CR DEPOSIT_CONTROL (2110)` `H` |
| **Place Hold (GOLD_G)** (`DEPOSIT:PLACE_HOLD`) | `GLD-CUST-01` | `GOLD_G` | `DR CUSTODY_LIABILITY (2120)` `H` / `CR HOLD_ESCROW (2130)` `H` | `DR HOLD_ESCROW (2130)` `H` / `CR CUSTODY_LIABILITY (2120)` `H` |
| **Release Hold (USD, Partial/Full)** (`DEPOSIT:RELEASE_HOLD`) | `WAD-USD-01` | `USD` | `DR HOLD_ESCROW (2130)` `R` / `CR DEPOSIT_CONTROL (2110)` `R` | `DR DEPOSIT_CONTROL (2110)` `R` / `CR HOLD_ESCROW (2130)` `R` |
| **Release Hold (GOLD_G, Partial/Full)** (`DEPOSIT:RELEASE_HOLD`) | `GLD-CUST-01` | `GOLD_G` | `DR HOLD_ESCROW (2130)` `R` / `CR CUSTODY_LIABILITY (2120)` `R` | `DR CUSTODY_LIABILITY (2120)` `R` / `CR HOLD_ESCROW (2130)` `R` |
| **Shift Close — Balanced** (`actual === expected > 0n`) | `TELLER-OPS-01` | `USD` | `DR VAULT_CASH (1110)` `E` / `CR TELLER_CASH (1120)` `E` | `DR TELLER_CASH (1120)` `E` / `CR VAULT_CASH (1110)` `E` |
| **Shift Close — Shortage** (`0n < actual < expected`) | `TELLER-OPS-01` | `USD` | `DR VAULT_CASH (1110)` `A` + `DR CASH_VARIANCE (5210)` `E - A` / `CR TELLER_CASH (1120)` `E` | `DR TELLER_CASH (1120)` `E` / `CR VAULT_CASH (1110)` `A` + `CR CASH_VARIANCE (5210)` `E - A` |
| **Shift Close — Total Shortage** (`actual === 0n < expected`) | `TELLER-OPS-01` | `USD` | `DR CASH_VARIANCE (5210)` `E` / `CR TELLER_CASH (1120)` `E` *(zero `1110` leg omitted)* | `DR TELLER_CASH (1120)` `E` / `CR CASH_VARIANCE (5210)` `E` |
| **Shift Close — Overage** (`actual > expected > 0n`) | `TELLER-OPS-01` | `USD` | `DR VAULT_CASH (1110)` `A` / `CR TELLER_CASH (1120)` `E` + `CR CASH_VARIANCE (5210)` `A - E` | `DR TELLER_CASH (1120)` `E` + `DR CASH_VARIANCE (5210)` `A - E` / `CR VAULT_CASH (1110)` `A` |

---

## 5. Concrete Numerical Golden Test Vectors (`GV-07-01` .. `GV-07-05`)

### `GV-07-01` — Vault Funding, Shift Overlap/Overnight Guards & Vault-to-Teller Allocation
- **Provenance:** Adapted from `TV_TELLER_ALLOCATE_CASH_GL_POSTING`, `TV_PART_DAY_CASHIER_BOUNDARY_OVERLAP_AND_ADJACENT_SHIFT`, and `TV_PART_DAY_CASHIER_OVERNIGHT_SHIFT_REJECTED`.
- **Inputs (`businessDate = "2026-10-01"`, `officeId = "OFF-HQ"`):**
  1. `TELLER_VAULT:FUND_VAULT`: `assetCode = "USD"`, `amountMinor = 500000n` (`$5,000.00`).
  2. `TELLER_SHIFT:OPEN` (negative test A — overnight): `tellerUserId = "USR-T1"`, `isFullDay = false`, `shiftStartTime = "22:00"`, `shiftEndTime = "02:00"`.
  3. `TELLER_SHIFT:OPEN` (valid shift 1): `tellerUserId = "USR-T1"`, `isFullDay = false`, `shiftStartTime = "09:00"`, `shiftEndTime = "13:00"`.
  4. `TELLER_VAULT:ALLOCATE`: `sessionId = shift1`, `amountMinor = 100000n` (`$1,000.00`).
  5. Close `shift1` balanced (`declaredCashMinor = 100000n`), then test `TELLER_SHIFT:OPEN` (negative test B — shared boundary `13:00-17:00`) and valid adjacent shift (`13:01-17:00`).
- **Expected GL Legs & Assertions:**
  - Step 1 JE: `DR 1110 500000n` / `CR 3220 500000n`. `GL(1110, USD) === 500000n`.
  - Step 2: Rejected with `400 TELLER_INVALID_SHIFT_HOURS` before querying Firestore shifts.
  - Step 3: `shift1.status === "OPEN"`, `expectedCashMinor === 0n`.
  - Step 4 JE: `DR 1120 100000n` / `CR 1110 100000n`. `GL(1110, USD) === 400000n`, `GL(1120, USD) === 100000n`, `shift1.expectedCashMinor === 100000n`.
  - Step 5: Shared boundary `13:00-17:00` rejected with `409 TELLER_SHIFT_OVERLAP`; `13:01-17:00` succeeds (`status === "OPEN"`).

### `GV-07-02` — USD Wadiah Deposit, Partial/Full Hold Release, Withdrawal Block & Closure Guard
- **Provenance:** Adapted from `TV_SAVINGS_DEPOSIT_AND_WITHDRAW_FULL_BALANCE` and `TV_SAVINGS_WITHDRAWAL_INSUFFICIENT_BALANCE_REJECTED`.
- **Pre-State:** Open teller shift `TSH-01` with `allocatedMinor = 100000n` (`$1,000.00`). Active `WAD-USD-01` account `ACC-USD-01` with `ledgerBalanceMinor = 0n`, `activeHoldsMinor = 0n`.
- **Execution Sequence:**
  1. `DEPOSIT:TX` (`CASH_DEPOSIT`): `amountMinor = 100000n` (`$1,000.00`) via `TSH-01`.
  2. `DEPOSIT:PLACE_HOLD`: `amountMinor = 40000n` (`$400.00`, `holdId = HLD-01`).
  3. `DEPOSIT:TX` (`CASH_WITHDRAWAL`, negative test): `amountMinor = 70000n` (`$700.00`) via `TSH-01`.
  4. `DEPOSIT:TRANSITION_STATUS` (`CLOSE`, negative test): attempted while balance and hold are non-zero.
  5. `DEPOSIT:RELEASE_HOLD` (partial): `holdId = HLD-01`, `releaseAmountMinor = 15000n` (`$150.00`).
  6. `DEPOSIT:RELEASE_HOLD` (full remainder): `holdId = HLD-01`, `releaseAmountMinor = 25000n` (`$250.00`).
  7. `DEPOSIT:TX` (`CASH_WITHDRAWAL`): `amountMinor = 100000n` (`$1,000.00`) via `TSH-01`, then `DEPOSIT:TRANSITION_STATUS` (`CLOSE`).
- **Expected Post-State & Balanced GL Legs:**
  - After Step 1: `DR 1120 100000n / CR 2110 100000n`; `ledger = 100000n`, `available = 100000n`, `TSH-01.expectedCashMinor = 200000n`.
  - After Step 2: `DR 2110 40000n / CR 2130 40000n`; `ledger = 100000n`, `activeHolds = 40000n`, `available = 60000n`.
  - Step 3: Rejected with `422 DEPOSIT_INSUFFICIENT_AVAILABLE_BALANCE` (`60000n < 70000n`); zero ledger mutation.
  - Step 4: Rejected with `422 DEPOSIT_CLOSE_NONZERO_BALANCE`.
  - After Step 5: `DR 2130 15000n / CR 2110 15000n`; `HLD-01.status = "PARTIALLY_RELEASED"`, `remainingAmountMinor = 25000n`, `available = 75000n`.
  - After Step 6: `DR 2130 25000n / CR 2110 25000n`; `HLD-01.status = "RELEASED"`, `remainingAmountMinor = 0n`, `activeHolds = 0n`, `available = 100000n`.
  - After Step 7: `DR 2110 100000n / CR 1120 100000n`; `ledger = 0n`, `activeHolds = 0n`, `ACC-USD-01.status = "CLOSED"`, `TSH-01.expectedCashMinor = 100000n`.

### `GV-07-03` — Multi-Asset Gold Custody (`GOLD_G` Scale 3) & Exact Gold Reserve Coverage Identity
- **Pre-State:** Zero `GOLD_G` balances in `OFF-HQ`. Active `GLD-CUST-01` account `ACC-GLD-01`.
- **Execution Sequence:**
  1. `TELLER_VAULT:FUND_VAULT` (proprietary bullion): `assetCode = "GOLD_G"`, `amountMinor = 500000n` (`500.000 g`).
  2. `DEPOSIT:TX` (`VAULT_BULLION_DEPOSIT`): `accountId = ACC-GLD-01`, `amountMinor = 250500n` (`250.500 g`).
  3. `DEPOSIT:PLACE_HOLD`: `accountId = ACC-GLD-01`, `amountMinor = 100000n` (`100.000 g`).
  4. `DEPOSIT:RELEASE_HOLD` (partial): `releaseAmountMinor = 40000n` (`40.000 g`).
  5. `DEPOSIT:TX` (`VAULT_BULLION_WITHDRAWAL`): `amountMinor = 50500n` (`50.500 g`).
- **Expected GL Balances & Gold Reserve Identity Assertions:**
  - Step 1 JE (`GOLD_G`): `DR 1110 500000n / CR 1930 500000n`.
  - Step 2 JE (`GOLD_G`): `DR 1110 250500n / CR 2120 250500n`.
  - Step 3 JE (`GOLD_G`): `DR 2120 100000n / CR 2130 100000n`.
  - Step 4 JE (`GOLD_G`): `DR 2130 40000n / CR 2120 40000n`.
  - Step 5 JE (`GOLD_G`): `DR 2120 50500n / CR 1110 50500n`.
  - **Final `GOLD_G` Balances:**
    - `GL(1110, GOLD_G) = 500000n + 250500n - 50500n = 700000n` (`700.000 g`).
    - `GL(2120, GOLD_G) = 250500n - 100000n + 40000n - 50500n = 140000n` (`140.000 g`).
    - `GL(2130, GOLD_G) = 100000n - 40000n = 60000n` (`60.000 g`).
    - `CR_Balance(1930, GOLD_G) = 500000n` (`500.000 g`).
  - **Identity Verification:**
    - `700000n >= 140000n + 60000n` (`700000n >= 200000n`) -> **PASS**.
    - `700000n === 140000n + 60000n + 500000n` (`700000n === 700000n`) -> **PASS**.
    - `ACC-GLD-01`: `ledger = 200000n`, `activeHolds = 60000n`, `available = 140000n`.

### `GV-07-04` — Teller Drawer Overdraft Rejection & Shift-Close Variance Branches (Including Zero-Leg Omission)
- **Provenance:** Adapted from `TV_TELLER_SETTLE_CASH_GL_POSTING` and `TV_CASHIER_LOAN_DISBURSAL_INSUFFICIENT_AND_EXACT_BALANCE`.
- **Sub-Case A (Drawer Overdraft Guard):** Shift `TSH-A` has `expectedCashMinor = 10000n` (`$100.00`). Attempted `CASH_WITHDRAWAL` of `50000n` (`$500.00`) on an account with `100000n` available MUST fail with `422 TELLER_INSUFFICIENT_DRAWER_CASH`; an exact `10000n` withdrawal succeeds leaving `expectedCashMinor = 0n`.
- **Sub-Case B (Partial Shortage):** Shift `TSH-B` has `expectedCashMinor = 100000n` (`$1,000.00`); `declaredCashMinor = 98500n` (`$985.00`, `variance = -1500n`, below `$50.00` Maker-Checker threshold).
  - JE Legs: `DR 1110 98500n` + `DR 5210 1500n` / `CR 1120 100000n`. `sum(DR) === 100000n === sum(CR)`.
- **Sub-Case C (Total Shortage — Zero-Leg Omission):** Shift `TSH-C` has `expectedCashMinor = 20000n` (`$200.00`); `declaredCashMinor = 0n` (`variance = -20000n`, requires Checker approval because `|-20000n| >= 5000n`).
  - After Checker approval, JE Legs: `DR 5210 20000n` / `CR 1120 20000n`. Assert `legs.length === 2` and NO leg references `1110` with `0n`.
- **Sub-Case D (Cash Overage):** Shift `TSH-D` has `expectedCashMinor = 100000n` (`$1,000.00`); `declaredCashMinor = 107500n` (`$1,075.00`, `variance = +7500n`, requires Checker approval).
  - After Checker approval, JE Legs: `DR 1110 107500n` / `CR 1120 100000n` + `CR 5210 7500n`. `sum(DR) === 107500n === sum(CR)`.

### `GV-07-05` — Composable 2-Phase Cross-Module Hook Atomicity
- **Scenario:** External module (Murabaha Repayment `Step 08`) invokes `prepareDebitDepositTx(tx, ctx, { accountId: "ACC-USD-02", amountMinor: 50000n, ... })` in Phase 1 alongside `prepareJournalEntryTx`.
- **Sub-Case A (Success):** `ACC-USD-02` has `ledger = 80000n`, `activeHolds = 20000n`, `available = 60000n`. Both `prepareDebitDepositTx` and `prepareJournalEntryTx` commit in Phase 3. Post-state: `ledger = 30000n`, `activeHolds = 20000n`, `available = 10000n`, `deposit_transactions` row links 1-to-1 to `journalEntryId`.
- **Sub-Case B (Atomic Rollback):** Caller throws a validation error after Phase 1 before `commit(tx)` runs, or Firestore aborts transaction. Assert `ACC-USD-02` remains at `ledger = 80000n`, `available = 60000n`, and zero `deposit_transactions` or `journal_entries` documents exist.

## Canonical Cross-Spec Contract Addendum (V3 Rev 2 Harmonized)
- **Zero Composite Indexes:** All queries execute single-field `.where(...)` on `epochColFromCtx(db, ctx, ...)` followed by deterministic in-memory TypeScript sorting (zero `.where().orderBy()` on different fields).
- **`prepareDebitDepositTx` / `prepareCreditDepositTx` Canonical Input:** `{ accountId, amountMinor, expectedAssetCode?, referenceId, note, journalEntryId }` (always `accountId`, never `depositAccountId`).
- **`prepareJournalEntryTx` Canonical Input:** Always includes `idempotencyKey`, `sourceModule: "deposits" | "teller"`, `description`, `effectiveDate: ctx.businessDate`, and per-leg `assetCode`.
