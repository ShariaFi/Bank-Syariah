import "server-only";
import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import {
  epochColFromCtx,
  epochDocFromCtx,
  getFirebaseAdmin,
} from "@/lib/firebase-admin";
import type {
  AccountingRuleDoc,
  CreateAccountingRuleInput,
  GlAccountDoc,
  UpdateAccountingRuleInput,
} from "./types";

const RULE_ID_REGEX = /^[A-Z0-9_-]{3,40}$/;

function normalizeOptionalStr(val: string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function listAccountingRules(
  ctx: ExecutionContext
): Promise<AccountingRuleDoc[]> {
  const { db } = getFirebaseAdmin();
  const snap = await epochColFromCtx(db, ctx, "accounting_rules").get();
  const rules = snap.docs.map((d) => d.data() as AccountingRuleDoc);
  rules.sort((a, b) => a.name.localeCompare(b.name));
  return rules;
}

export async function createAccountingRule(
  ctx: ExecutionContext,
  input: CreateAccountingRuleInput
): Promise<AccountingRuleDoc> {
  const name = input.name.trim();
  if (!name) {
    throw new BankingError(
      "INVALID_ACCOUNTING_RULE",
      400,
      "Accounting rule name must be non-empty."
    );
  }

  const ruleId = input.ruleId?.trim()
    ? input.ruleId.trim().toUpperCase()
    : `RULE-${randomUUID().slice(0, 8).toUpperCase()}`;

  if (!RULE_ID_REGEX.test(ruleId)) {
    throw new BankingError(
      "INVALID_ACCOUNTING_RULE_ID",
      400,
      `Rule ID "${ruleId}" must match /^[A-Z0-9_-]{3,40}$/.`
    );
  }

  const debitGlCode = normalizeOptionalStr(input.debitGlCode);
  const debitTagCode = normalizeOptionalStr(input.debitTagCode);
  const creditGlCode = normalizeOptionalStr(input.creditGlCode);
  const creditTagCode = normalizeOptionalStr(input.creditTagCode);

  if (!debitGlCode && !debitTagCode) {
    throw new BankingError(
      "INVALID_ACCOUNTING_RULE",
      400,
      "Accounting rule must define either debitGlCode or debitTagCode."
    );
  }
  if (!creditGlCode && !creditTagCode) {
    throw new BankingError(
      "INVALID_ACCOUNTING_RULE",
      400,
      "Accounting rule must define either creditGlCode or creditTagCode."
    );
  }

  const { db } = getFirebaseAdmin();
  const ruleRef = epochDocFromCtx(db, ctx, "accounting_rules", ruleId);
  const uniqueGlCodes = Array.from(
    new Set([debitGlCode, creditGlCode].filter((c): c is string => c !== null))
  );

  return db.runTransaction(async (tx) => {
    const glRefs = uniqueGlCodes.map((code) =>
      epochDocFromCtx(db, ctx, "gl_accounts", code)
    );
    const snaps = await tx.getAll(ruleRef, ...glRefs);
    const existingRuleSnap = snaps[0];
    if (existingRuleSnap.exists) {
      throw new BankingError(
        "ACCOUNTING_RULE_DUPLICATE",
        409,
        `Accounting rule ${ruleId} already exists.`
      );
    }

    for (let i = 0; i < uniqueGlCodes.length; i++) {
      const code = uniqueGlCodes[i];
      const glSnap = snaps[i + 1];
      if (!glSnap.exists) {
        throw new BankingError(
          "GL_ACCOUNT_NOT_FOUND",
          404,
          `GL account ${code} referenced by rule ${ruleId} does not exist.`
        );
      }
      const glAcc = glSnap.data() as GlAccountDoc;
      if (glAcc.usage !== "DETAIL") {
        throw new BankingError(
          "GL_ACCOUNT_NOT_DETAIL",
          400,
          `GL account ${code} referenced by rule ${ruleId} must be a DETAIL account.`
        );
      }
      if (glAcc.disabled) {
        throw new BankingError(
          "GL_ACCOUNT_DISABLED",
          409,
          `GL account ${code} referenced by rule ${ruleId} is disabled.`
        );
      }
    }

    const doc: AccountingRuleDoc = {
      ruleId,
      name,
      officeId: normalizeOptionalStr(input.officeId),
      debitGlCode,
      debitTagCode,
      allowMultipleDebits: input.allowMultipleDebits ?? false,
      creditGlCode,
      creditTagCode,
      allowMultipleCredits: input.allowMultipleCredits ?? false,
      description: normalizeOptionalStr(input.description),
      disabled: false,
      version: 1,
      createdAtIso: new Date().toISOString(),
    };

    tx.set(ruleRef, doc);
    return doc;
  });
}

export async function updateAccountingRule(
  ctx: ExecutionContext,
  input: UpdateAccountingRuleInput
): Promise<AccountingRuleDoc> {
  const { db } = getFirebaseAdmin();
  const ruleRef = epochDocFromCtx(
    db,
    ctx,
    "accounting_rules",
    input.ruleId.trim()
  );

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ruleRef);
    if (!snap.exists) {
      throw new BankingError(
        "ACCOUNTING_RULE_NOT_FOUND",
        404,
        `Accounting rule ${input.ruleId} not found.`
      );
    }
    const current = snap.data() as AccountingRuleDoc;

    const nextDebitGl =
      input.debitGlCode !== undefined
        ? normalizeOptionalStr(input.debitGlCode)
        : current.debitGlCode;
    const nextDebitTag =
      input.debitTagCode !== undefined
        ? normalizeOptionalStr(input.debitTagCode)
        : current.debitTagCode;
    const nextCreditGl =
      input.creditGlCode !== undefined
        ? normalizeOptionalStr(input.creditGlCode)
        : current.creditGlCode;
    const nextCreditTag =
      input.creditTagCode !== undefined
        ? normalizeOptionalStr(input.creditTagCode)
        : current.creditTagCode;

    if (!nextDebitGl && !nextDebitTag) {
      throw new BankingError(
        "INVALID_ACCOUNTING_RULE",
        400,
        "Accounting rule must retain either debitGlCode or debitTagCode."
      );
    }
    if (!nextCreditGl && !nextCreditTag) {
      throw new BankingError(
        "INVALID_ACCOUNTING_RULE",
        400,
        "Accounting rule must retain either creditGlCode or creditTagCode."
      );
    }

    const updated: AccountingRuleDoc = {
      ...current,
      name:
        input.name !== undefined ? input.name.trim() || current.name : current.name,
      officeId:
        input.officeId !== undefined
          ? normalizeOptionalStr(input.officeId)
          : current.officeId,
      debitGlCode: nextDebitGl,
      debitTagCode: nextDebitTag,
      allowMultipleDebits:
        input.allowMultipleDebits !== undefined
          ? input.allowMultipleDebits
          : current.allowMultipleDebits,
      creditGlCode: nextCreditGl,
      creditTagCode: nextCreditTag,
      allowMultipleCredits:
        input.allowMultipleCredits !== undefined
          ? input.allowMultipleCredits
          : current.allowMultipleCredits,
      description:
        input.description !== undefined
          ? normalizeOptionalStr(input.description)
          : current.description,
      disabled:
        input.disabled !== undefined ? input.disabled : current.disabled,
      version: current.version + 1,
    };

    tx.set(ruleRef, updated);
    return updated;
  });
}

/**
 * Expands an Accounting Rule into concrete eligible debit and credit DETAIL GL accounts
 * so callers / UI templates can constrain leg account selection deterministically.
 */
export async function expandAccountingRuleTemplate(
  ctx: ExecutionContext,
  ruleId: string
): Promise<{
  rule: AccountingRuleDoc;
  eligibleDebitAccounts: GlAccountDoc[];
  eligibleCreditAccounts: GlAccountDoc[];
}> {
  const { db } = getFirebaseAdmin();
  const [ruleSnap, accountsSnap] = await Promise.all([
    epochDocFromCtx(db, ctx, "accounting_rules", ruleId).get(),
    epochColFromCtx(db, ctx, "gl_accounts").get(),
  ]);

  if (!ruleSnap.exists) {
    throw new BankingError(
      "ACCOUNTING_RULE_NOT_FOUND",
      404,
      `Accounting rule ${ruleId} not found.`
    );
  }
  const rule = ruleSnap.data() as AccountingRuleDoc;
  const activeDetailAccounts = accountsSnap.docs
    .map((d) => d.data() as GlAccountDoc)
    .filter((a) => a.usage === "DETAIL" && !a.disabled)
    .sort((a, b) => a.glCode.localeCompare(b.glCode));

  const eligibleDebitAccounts = activeDetailAccounts.filter((acc) => {
    if (rule.debitGlCode && acc.glCode !== rule.debitGlCode) return false;
    if (rule.debitTagCode && acc.tagCode !== rule.debitTagCode) return false;
    return true;
  });

  const eligibleCreditAccounts = activeDetailAccounts.filter((acc) => {
    if (rule.creditGlCode && acc.glCode !== rule.creditGlCode) return false;
    if (rule.creditTagCode && acc.tagCode !== rule.creditTagCode) return false;
    return true;
  });

  return {
    rule,
    eligibleDebitAccounts,
    eligibleCreditAccounts,
  };
}
