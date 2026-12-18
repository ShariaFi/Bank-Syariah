import "server-only";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type { AssetCode } from "@/lib/money";
import { COA_SEED } from "./coa-seed";
import type {
  CoaRollupNode,
  CreateGlAccountInput,
  GlAccountDoc,
  GlBalanceDoc,
  JournalEntryDoc,
  UpdateGlAccountInput,
} from "./types";

const GL_CODE_REGEX = /^[0-9A-Z_-]{3,16}$/;

/**
 * Walks parent pointers upward from proposedParentId to ensure glCode is never an ancestor of itself.
 * Bounded by max depth = accountsByCode.size to guard against pre-existing corruption.
 */
export function assertNoCoaCycle(
  glCode: string,
  proposedParentId: string | null,
  accountsByCode: ReadonlyMap<string, GlAccountDoc>
): void {
  if (proposedParentId === null) return;
  if (proposedParentId === glCode) {
    throw new BankingError(
      "COA_CYCLE_DETECTED",
      400,
      `Account ${glCode} cannot be its own parent.`
    );
  }

  const visited = new Set<string>([glCode]);
  let cursor: string | null = proposedParentId;
  let steps = 0;
  const maxSteps = accountsByCode.size + 1;

  while (cursor !== null) {
    if (visited.has(cursor)) {
      throw new BankingError(
        "COA_CYCLE_DETECTED",
        400,
        `Assigning parent ${proposedParentId} to ${glCode} creates a cycle at ${cursor}.`
      );
    }
    visited.add(cursor);
    const parentDoc = accountsByCode.get(cursor);
    if (!parentDoc) {
      throw new BankingError(
        "GL_PARENT_NOT_FOUND",
        404,
        `Parent GL account ${cursor} does not exist.`
      );
    }
    cursor = parentDoc.parentId;
    steps += 1;
    if (steps > maxSteps) {
      throw new BankingError(
        "COA_CYCLE_DETECTED",
        400,
        `COA hierarchy depth exceeded max bound ${maxSteps}.`
      );
    }
  }
}

/**
 * Computes recursive HEADER rollups for a given (officeId, assetCode).
 * CRITICAL SIGN RULE:
 *   Each DETAIL account stores netBalanceMinor in its own normalSide:
 *     - DEBIT-normal:  netBalance = debitTotal - creditTotal
 *     - CREDIT-normal: netBalance = creditTotal - debitTotal
 *   When a child node rolls up into a parent node:
 *     - If child.normalSide === parent.normalSide: parentSum += child.rolledUpBalanceMinor
 *     - If child.normalSide !== parent.normalSide: parentSum -= child.rolledUpBalanceMinor
 *   Result: Contra-Assets (1300/1310/1320, normalSide=CREDIT) automatically subtract from 1000 Assets (normalSide=DEBIT).
 */
export function buildCoaRollupTree(
  accounts: readonly GlAccountDoc[],
  balancesByGlCode: ReadonlyMap<string, bigint>
): CoaRollupNode[] {
  const childrenMap = new Map<string | null, GlAccountDoc[]>();
  for (const acc of accounts) {
    const list = childrenMap.get(acc.parentId) ?? [];
    list.push(acc);
    childrenMap.set(acc.parentId, list);
  }

  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.glCode.localeCompare(b.glCode));
  }

  function rollupNode(acc: GlAccountDoc): CoaRollupNode {
    const childDocs = childrenMap.get(acc.glCode) ?? [];
    const childNodes = childDocs.map(rollupNode);

    const ownBalanceMinor =
      acc.usage === "DETAIL" ? (balancesByGlCode.get(acc.glCode) ?? 0n) : 0n;
    let rolledUp = ownBalanceMinor;

    for (const child of childNodes) {
      if (child.normalSide === acc.normalSide) {
        rolledUp += child.rolledUpBalanceMinor;
      } else {
        // Contra-account sign negation (e.g. 1300 CREDIT rolling into 1000 DEBIT)
        rolledUp -= child.rolledUpBalanceMinor;
      }
    }

    return {
      glCode: acc.glCode,
      name: acc.name,
      parentId: acc.parentId,
      classification: acc.classification,
      usage: acc.usage,
      normalSide: acc.normalSide,
      manualEntriesAllowed: acc.manualEntriesAllowed,
      disabled: acc.disabled,
      allowedAssets: [...acc.allowedAssets],
      tagCode: acc.tagCode,
      ownBalanceMinor,
      rolledUpBalanceMinor: rolledUp,
      children: childNodes,
    };
  }

  const roots = childrenMap.get(null) ?? [];
  return roots.map(rollupNode);
}

function collectDescendantCodes(
  rootCode: string,
  accounts: readonly GlAccountDoc[]
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const acc of accounts) {
    if (acc.parentId !== null) {
      const list = childrenByParent.get(acc.parentId) ?? [];
      list.push(acc.glCode);
      childrenByParent.set(acc.parentId, list);
    }
  }
  const result: string[] = [];
  const queue: string[] = [rootCode];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = childrenByParent.get(current) ?? [];
    for (const kid of kids) {
      result.push(kid);
      queue.push(kid);
    }
  }
  return result;
}

/**
 * Idempotently seeds all 70 canonical COA accounts (17 HEADER, 53 DETAIL) into the active epoch.
 */
export async function seedCanonicalCoa(ctx: ExecutionContext): Promise<{
  seededCount: number;
  existingCount: number;
  totalCount: number;
  headerCount: number;
  detailCount: number;
}> {
  const { db } = getFirebaseAdmin();
  const colRef = epochColFromCtx(db, ctx, "gl_accounts");
  const existingSnap = await colRef.get();
  const existingCodes = new Set(existingSnap.docs.map((d) => d.id));

  const nowIso = new Date().toISOString();
  const batch = db.batch();
  let seededCount = 0;

  for (const row of COA_SEED) {
    if (existingCodes.has(row.glCode)) {
      continue;
    }
    const docRef = epochDocFromCtx(db, ctx, "gl_accounts", row.glCode);
    const doc: GlAccountDoc = {
      glCode: row.glCode,
      name: row.name,
      parentId: row.parentId,
      classification: row.classification,
      usage: row.usage,
      normalSide: row.normalSide,
      manualEntriesAllowed: row.manualEntriesAllowed,
      disabled: false,
      allowedAssets: [...row.allowedAssets],
      tagCode: null,
      description: null,
      version: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    batch.set(docRef, doc);
    seededCount += 1;
  }

  if (seededCount > 0) {
    await batch.commit();
  }

  const headerCount = COA_SEED.filter((r) => r.usage === "HEADER").length;
  const detailCount = COA_SEED.filter((r) => r.usage === "DETAIL").length;

  return {
    seededCount,
    existingCount: COA_SEED.length - seededCount,
    totalCount: COA_SEED.length,
    headerCount,
    detailCount,
  };
}

export async function listGlAccounts(
  ctx: ExecutionContext
): Promise<GlAccountDoc[]> {
  const { db } = getFirebaseAdmin();
  const snap = await epochColFromCtx(db, ctx, "gl_accounts").get();
  const accounts = snap.docs.map((d) => d.data() as GlAccountDoc);
  accounts.sort((a, b) => a.glCode.localeCompare(b.glCode));
  return accounts;
}

export async function getCoaRollupForOffice(
  ctx: ExecutionContext,
  officeId: string,
  assetCode: AssetCode
): Promise<{
  officeId: string;
  assetCode: AssetCode;
  totalAccounts: number;
  headerCount: number;
  detailCount: number;
  tree: CoaRollupNode[];
  accounts: GlAccountDoc[];
}> {
  const { db } = getFirebaseAdmin();
  const [accountsSnap, balancesSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "gl_accounts").get(),
    epochColFromCtx(db, ctx, "gl_balances")
      .where("officeId", "==", officeId)
      .get(),
  ]);

  const accounts = accountsSnap.docs
    .map((d) => d.data() as GlAccountDoc)
    .sort((a, b) => a.glCode.localeCompare(b.glCode));

  const balancesByGlCode = new Map<string, bigint>();
  for (const docSnap of balancesSnap.docs) {
    const bal = docSnap.data() as GlBalanceDoc;
    if (bal.assetCode === assetCode) {
      balancesByGlCode.set(bal.glCode, BigInt(bal.netBalanceMinor));
    }
  }

  const tree = buildCoaRollupTree(accounts, balancesByGlCode);
  const headerCount = accounts.filter((a) => a.usage === "HEADER").length;
  const detailCount = accounts.filter((a) => a.usage === "DETAIL").length;

  return {
    officeId,
    assetCode,
    totalAccounts: accounts.length,
    headerCount,
    detailCount,
    tree,
    accounts,
  };
}

export async function createGlAccount(
  ctx: ExecutionContext,
  input: CreateGlAccountInput
): Promise<GlAccountDoc> {
  const glCode = input.glCode.trim().toUpperCase();
  const name = input.name.trim();

  if (!GL_CODE_REGEX.test(glCode)) {
    throw new BankingError(
      "INVALID_GL_CODE",
      400,
      `GL code "${input.glCode}" must match /^[0-9A-Z_-]{3,16}$/.`
    );
  }
  if (!name) {
    throw new BankingError(
      "INVALID_GL_NAME",
      400,
      "GL account name must be non-empty."
    );
  }
  if (input.usage === "HEADER" && input.manualEntriesAllowed) {
    throw new BankingError(
      "GL_HEADER_MANUAL_FORBIDDEN",
      400,
      `HEADER account ${glCode} cannot allow manual entries.`
    );
  }
  if (!input.allowedAssets || input.allowedAssets.length === 0) {
    throw new BankingError(
      "GL_ALLOWED_ASSETS_EMPTY",
      400,
      `GL account ${glCode} must allow at least one asset or "*".`
    );
  }

  const { db } = getFirebaseAdmin();
  const accountRef = epochDocFromCtx(db, ctx, "gl_accounts", glCode);
  const parentRef = input.parentId
    ? epochDocFromCtx(db, ctx, "gl_accounts", input.parentId.trim())
    : null;

  return db.runTransaction(async (tx) => {
    const refs = parentRef ? [accountRef, parentRef] : [accountRef];
    const snaps = await tx.getAll(...refs);
    const existingSnap = snaps[0];
    const parentSnap = parentRef ? snaps[1] : null;

    if (existingSnap.exists) {
      throw new BankingError(
        "GL_CODE_DUPLICATE",
        409,
        `GL account ${glCode} already exists.`
      );
    }

    let resolvedParentId: string | null = null;
    if (parentRef) {
      if (!parentSnap || !parentSnap.exists) {
        throw new BankingError(
          "GL_PARENT_NOT_FOUND",
          404,
          `Parent GL account ${input.parentId} does not exist.`
        );
      }
      const parentAcc = parentSnap.data() as GlAccountDoc;
      if (parentAcc.usage !== "HEADER") {
        throw new BankingError(
          "GL_PARENT_NOT_HEADER",
          400,
          `Parent GL account ${parentAcc.glCode} must be a HEADER account.`
        );
      }
      if (parentAcc.disabled) {
        throw new BankingError(
          "GL_PARENT_DISABLED",
          409,
          `Parent GL account ${parentAcc.glCode} is disabled.`
        );
      }
      if (parentAcc.classification !== input.classification) {
        throw new BankingError(
          "GL_CLASSIFICATION_MISMATCH",
          400,
          `Account classification ${input.classification} must match parent ${parentAcc.glCode} classification ${parentAcc.classification}.`
        );
      }
      resolvedParentId = parentAcc.glCode;
    }

    const nowIso = new Date().toISOString();
    const doc: GlAccountDoc = {
      glCode,
      name,
      parentId: resolvedParentId,
      classification: input.classification,
      usage: input.usage,
      normalSide: input.normalSide,
      manualEntriesAllowed:
        input.usage === "HEADER" ? false : input.manualEntriesAllowed,
      disabled: false,
      allowedAssets: Array.from(new Set(input.allowedAssets)),
      tagCode: input.tagCode?.trim() || null,
      description: input.description?.trim() || null,
      version: 1,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    tx.set(accountRef, doc);
    return doc;
  });
}

export async function updateGlAccount(
  ctx: ExecutionContext,
  input: UpdateGlAccountInput
): Promise<GlAccountDoc> {
  const glCode = input.glCode.trim();
  const { db } = getFirebaseAdmin();

  const [allAccountsSnap, allBalancesSnap, mappingsSnap] = await Promise.all([
    epochColFromCtx(db, ctx, "gl_accounts").get(),
    epochColFromCtx(db, ctx, "gl_balances").get(),
    epochColFromCtx(db, ctx, "product_gl_mappings").get(),
  ]);

  const accounts = allAccountsSnap.docs.map((d) => d.data() as GlAccountDoc);
  const accountsByCode = new Map<string, GlAccountDoc>(
    accounts.map((a) => [a.glCode, a])
  );

  const current = accountsByCode.get(glCode);
  if (!current) {
    throw new BankingError(
      "GL_ACCOUNT_NOT_FOUND",
      404,
      `GL account ${glCode} does not exist.`
    );
  }

  const nextParentId =
    input.parentId !== undefined
      ? input.parentId === null || input.parentId.trim() === ""
        ? null
        : input.parentId.trim()
      : current.parentId;
  const nextUsage = input.usage ?? current.usage;
  const nextManual =
    input.manualEntriesAllowed !== undefined
      ? input.manualEntriesAllowed
      : current.manualEntriesAllowed;
  const nextDisabled =
    input.disabled !== undefined ? input.disabled : current.disabled;

  if (nextUsage === "HEADER" && nextManual) {
    throw new BankingError(
      "GL_HEADER_MANUAL_FORBIDDEN",
      400,
      `HEADER account ${glCode} cannot allow manual entries.`
    );
  }

  if (nextParentId !== null) {
    assertNoCoaCycle(glCode, nextParentId, accountsByCode);
    const parentAcc = accountsByCode.get(nextParentId);
    if (!parentAcc) {
      throw new BankingError(
        "GL_PARENT_NOT_FOUND",
        404,
        `Parent GL account ${nextParentId} does not exist.`
      );
    }
    if (parentAcc.usage !== "HEADER") {
      throw new BankingError(
        "GL_PARENT_NOT_HEADER",
        400,
        `Parent GL account ${parentAcc.glCode} must be a HEADER account.`
      );
    }
    if (parentAcc.classification !== current.classification) {
      throw new BankingError(
        "GL_CLASSIFICATION_MISMATCH",
        400,
        `Parent ${parentAcc.glCode} classification ${parentAcc.classification} does not match ${current.classification}.`
      );
    }
    if (!nextDisabled && parentAcc.disabled) {
      throw new BankingError(
        "GL_PARENT_DISABLED",
        409,
        `Cannot enable ${glCode} while parent ${parentAcc.glCode} is disabled.`
      );
    }
  }

  const directChildren = accounts.filter((a) => a.parentId === glCode);

  if (current.usage === "HEADER" && nextUsage === "DETAIL") {
    if (directChildren.length > 0) {
      throw new BankingError(
        "GL_USAGE_CHANGE_BLOCKED",
        409,
        `Cannot switch HEADER account ${glCode} to DETAIL while ${directChildren.length} child account(s) exist.`
      );
    }
  }

  if (current.usage === "DETAIL" && nextUsage === "HEADER") {
    const entriesSnap = await epochColFromCtx(db, ctx, "journal_entries").get();
    const hasEntries = entriesSnap.docs.some((d) => {
      const je = d.data() as JournalEntryDoc;
      return je.legs.some((leg) => leg.glCode === glCode);
    });
    if (hasEntries) {
      throw new BankingError(
        "GL_USAGE_CHANGE_BLOCKED",
        409,
        `Cannot switch DETAIL account ${glCode} to HEADER because journal entries already reference it.`
      );
    }
  }

  // Disable guards: active children, zero balance across self + descendants, and active product mappings
  if (!current.disabled && nextDisabled) {
    const activeChildren = directChildren.filter((c) => !c.disabled);
    if (activeChildren.length > 0) {
      throw new BankingError(
        "GL_DISABLE_ACTIVE_CHILDREN",
        409,
        `Cannot disable ${glCode} while ${activeChildren.length} active child account(s) exist.`
      );
    }

    const subtreeCodes = new Set<string>([
      glCode,
      ...collectDescendantCodes(glCode, accounts),
    ]);
    for (const balSnap of allBalancesSnap.docs) {
      const bal = balSnap.data() as GlBalanceDoc;
      if (subtreeCodes.has(bal.glCode) && BigInt(bal.netBalanceMinor) !== 0n) {
        throw new BankingError(
          "GL_DISABLE_NONZERO_BALANCE",
          409,
          `Cannot disable ${glCode}: account ${bal.glCode} (${bal.officeId}/${bal.assetCode}) has non-zero balance ${bal.netBalanceMinor}.`
        );
      }
    }

    for (const mapSnap of mappingsSnap.docs) {
      const mapData = mapSnap.data() as Record<string, unknown>;
      const values = Object.values(mapData);
      if (values.includes(glCode)) {
        throw new BankingError(
          "GL_DISABLE_ACTIVE_MAPPING",
          409,
          `Cannot disable ${glCode}: referenced by active product GL mapping ${mapSnap.id}.`
        );
      }
    }
  }

  const accountRef = epochDocFromCtx(db, ctx, "gl_accounts", glCode);
  const nowIso = new Date().toISOString();

  const updated: GlAccountDoc = {
    ...current,
    name: input.name !== undefined ? input.name.trim() || current.name : current.name,
    parentId: nextParentId,
    usage: nextUsage,
    manualEntriesAllowed: nextUsage === "HEADER" ? false : nextManual,
    disabled: nextDisabled,
    allowedAssets:
      input.allowedAssets && input.allowedAssets.length > 0
        ? Array.from(new Set(input.allowedAssets))
        : current.allowedAssets,
    tagCode:
      input.tagCode !== undefined
        ? input.tagCode?.trim() || null
        : current.tagCode,
    description:
      input.description !== undefined
        ? input.description?.trim() || null
        : current.description,
    version: current.version + 1,
    updatedAtIso: nowIso,
  };

  await accountRef.set(updated);
  return updated;
}

/**
 * Guarded GL account deletion check (enforces zero children, zero balances, zero journals, zero rules/mappings).
 */
export async function deleteGlAccount(
  ctx: ExecutionContext,
  glCode: string
): Promise<{ deletedGlCode: string }> {
  const { db } = getFirebaseAdmin();
  const [accountsSnap, balancesSnap, entriesSnap, rulesSnap, mappingsSnap] =
    await Promise.all([
      epochColFromCtx(db, ctx, "gl_accounts").get(),
      epochColFromCtx(db, ctx, "gl_balances").get(),
      epochColFromCtx(db, ctx, "journal_entries").get(),
      epochColFromCtx(db, ctx, "accounting_rules").get(),
      epochColFromCtx(db, ctx, "product_gl_mappings").get(),
    ]);

  const accounts = accountsSnap.docs.map((d) => d.data() as GlAccountDoc);
  if (!accounts.some((a) => a.glCode === glCode)) {
    throw new BankingError(
      "GL_ACCOUNT_NOT_FOUND",
      404,
      `GL account ${glCode} does not exist.`
    );
  }

  if (accounts.some((a) => a.parentId === glCode)) {
    throw new BankingError(
      "GL_DELETE_HAS_DEPENDENCIES",
      409,
      `Cannot delete ${glCode}: child accounts exist.`
    );
  }

  for (const balSnap of balancesSnap.docs) {
    const bal = balSnap.data() as GlBalanceDoc;
    if (bal.glCode === glCode && BigInt(bal.netBalanceMinor) !== 0n) {
      throw new BankingError(
        "GL_DISABLE_NONZERO_BALANCE",
        409,
        `Cannot delete ${glCode}: non-zero balance exists.`
      );
    }
  }

  for (const jeSnap of entriesSnap.docs) {
    const je = jeSnap.data() as JournalEntryDoc;
    if (je.legs.some((l) => l.glCode === glCode)) {
      throw new BankingError(
        "GL_DELETE_HAS_DEPENDENCIES",
        409,
        `Cannot delete ${glCode}: referenced by posted journal entry ${je.entryId}.`
      );
    }
  }

  for (const ruleSnap of rulesSnap.docs) {
    const rule = ruleSnap.data() as {
      debitGlCode?: string | null;
      creditGlCode?: string | null;
    };
    if (rule.debitGlCode === glCode || rule.creditGlCode === glCode) {
      throw new BankingError(
        "GL_DELETE_HAS_DEPENDENCIES",
        409,
        `Cannot delete ${glCode}: referenced by accounting rule ${ruleSnap.id}.`
      );
    }
  }

  for (const mapSnap of mappingsSnap.docs) {
    if (Object.values(mapSnap.data() as Record<string, unknown>).includes(glCode)) {
      throw new BankingError(
        "GL_DELETE_HAS_DEPENDENCIES",
        409,
        `Cannot delete ${glCode}: referenced by product GL mapping ${mapSnap.id}.`
      );
    }
  }

  await epochDocFromCtx(db, ctx, "gl_accounts", glCode).delete();
  return { deletedGlCode: glCode };
}
