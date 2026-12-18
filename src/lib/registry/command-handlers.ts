import "server-only";
import { randomUUID } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import type { ExecutionContext } from "../context";
import { BankingError, ErrorCode } from "../errors";
import { epochColFromCtx, epochDoc, getFirebaseAdmin } from "../firebase-admin";
import type { AssetCode } from "../money";
import { assertNoCoaCycle } from "@/modules/ledger/coa-service";
import {
  prepareJournalEntryTx,
  prepareReverseJournalEntryTx,
} from "@/modules/ledger/ledger-engine";
import type {
  AccountingRuleDoc,
  CreateAccountingRuleInput,
  CreateGlAccountInput,
  GlAccountDoc,
  GlBalanceDoc,
  JournalEntryDoc,
  JournalLegInput,
  JournalSide,
  UpdateGlAccountInput,
} from "@/modules/ledger/types";
import { advanceBusinessDay } from "@/modules/governance/business-date-service";
import {
  prepareCreateGlClosureTx,
  prepareDeleteGlClosureTx,
  type CreateGlClosurePayload,
  type DeleteGlClosurePayload,
} from "@/modules/governance/gl-closure-service";
import { prepareUpdateMakerCheckerConfigTx } from "@/modules/governance/maker-checker-config";
import type {
  DirectOrchestratorHandler,
  TwoPhaseCommandHandler,
  UpdateMakerCheckerConfigPayload,
} from "@/modules/governance/types";
import { upsertProductGlMappingTx } from "@/modules/accounting/product-gl.service";
import type { UpsertProductMappingInput } from "@/modules/products/types";
import { createOfficeTx } from "@/modules/parties/office-service";
import {
  createPartyTx,
  createSupplierTx,
  transitionPartyStatusTx,
  verifySupplierTx,
} from "@/modules/parties/party-service";
import type {
  CreateOfficeInput,
  CreatePartyInput,
  CreateSupplierInput,
  TransitionPartyStatusInput,
  VerifySupplierInput,
} from "@/modules/parties/types";
import {
  approvePurchaseOrderTx,
  cancelPurchaseOrderTx,
  createPurchaseOrderTx,
  receiveGoodsTx,
  settleSupplierTx,
} from "@/modules/procurement/procurement-service";
import type {
  ApprovePurchaseOrderInput,
  CancelPurchaseOrderInput,
  CreatePurchaseOrderInput,
  ReceiveGoodsInput,
  SettleSupplierInput,
} from "@/modules/procurement/types";
import {
  executeDepositTxTx,
  openDepositAccountTx,
  placeHoldTx,
  releaseHoldTx,
  transitionDepositStatusTx,
} from "@/modules/deposits/deposit-service";
import {
  allocateVaultToTellerTx,
  closeTellerShiftTx,
  fundVaultTx,
  openTellerShiftTx,
} from "@/modules/deposits/teller-service";
import type {
  AllocateVaultToTellerInput,
  CloseTellerShiftInput,
  DepositTxInput,
  FundVaultInput,
  OpenDepositAccountInput,
  OpenTellerShiftInput,
  PlaceHoldInput,
  ReleaseHoldInput,
  TransitionDepositStatusInput,
} from "@/modules/deposits/types";
import { executeMurabahaContractTx } from "@/modules/contracts/murabaha-origination";
import { executeMurabahaRepaymentTx } from "@/modules/contracts/murabaha-repayment";
import {
  executeEarlySettlementIbraTx,
  executeReverseMurabahaTx,
} from "@/modules/contracts/murabaha-ibra-reversal";
import {
  executeAccrueMurabahaMarginTx,
  executeApplyOverduePolicyTx,
  executeProvisionMurabahaParTx,
  executeRecoverWriteOffTx,
  executeRescheduleMurabahaTx,
  executeWriteOffMurabahaTx,
  type RescheduleMurabahaCommandInput,
} from "@/modules/contracts/murabaha-lifecycle-ops";
import type {
  AccrueMurabahaMarginInput,
  ApplyMurabahaOverdueInput,
  EarlySettleMurabahaInput,
  ExecuteMurabahaContractInput,
  ProvisionMurabahaParInput,
  RecoverWriteOffMurabahaInput,
  RepayMurabahaInput,
  ReverseMurabahaTxInput,
  WriteOffMurabahaInput,
} from "@/modules/contracts/murabaha-types";
import {
  executeSalamAdvanceTx,
  fulfillSalamDeliveryTx,
} from "@/modules/contracts/salam-core";
import {
  cancelSalamAndRefundTx,
  declareSalamDefaultTx,
  extendSalamMaturityTx,
  spotSellSalamInventoryTx,
  type CancelSalamRefundInput,
  type DeclareSalamDefaultInput,
  type ExtendSalamMaturityInput,
} from "@/modules/contracts/salam-lifecycle-ops";
import type {
  ExecuteSalamAdvanceInput,
  FulfillSalamDeliveryInput,
  SellSalamInventorySpotInput,
} from "@/modules/contracts/salam-types";

export type { DirectOrchestratorHandler, TwoPhaseCommandHandler };

export type RegisteredCommandHandler =
  | TwoPhaseCommandHandler<any, any>
  | DirectOrchestratorHandler<any, any>;

export interface JournalPostManualCommandPayload {
  idempotencyKey?: string;
  sourceModule: string;
  sourceEntityId?: string;
  accountingRuleId?: string;
  effectiveDate?: string;
  officeId?: string;
  isManual?: boolean;
  description: string;
  legs: Array<{
    glCode: string;
    assetCode: AssetCode;
    side: JournalSide;
    amountMinor: string;
    memo?: string;
  }>;
}

export interface JournalReverseCommandPayload {
  originalEntryId: string;
  idempotencyKey?: string;
  reason: string;
  reversalDate?: string;
}

const GL_CODE_REGEX = /^[0-9A-Z_-]{3,16}$/;
const RULE_ID_REGEX = /^[A-Z0-9_-]{3,40}$/;

function normalizeOptionalStr(val: string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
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

export const COMMAND_HANDLERS: Record<string, RegisteredCommandHandler> = {
  "JOURNAL:POST_MANUAL": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: JournalPostManualCommandPayload,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const legs: JournalLegInput[] = payload.legs.map((l) => ({
        glCode: l.glCode,
        assetCode: l.assetCode,
        side: l.side,
        amountMinor: BigInt(l.amountMinor),
        memo: l.memo,
      }));
      try {
        const prepared = await prepareJournalEntryTx(
          tx,
          ctx,
          {
            idempotencyKey: payload.idempotencyKey?.trim() || commandId,
            sourceModule: payload.sourceModule || "MANUAL",
            sourceEntityId: payload.sourceEntityId,
            commandId,
            accountingRuleId: payload.accountingRuleId,
            effectiveDate: payload.effectiveDate ?? ctx.businessDate,
            officeId: payload.officeId ?? ctx.officeId,
            isManual: payload.isManual ?? true,
            description: payload.description,
            legs,
          },
          dbOverride
        );
        return {
          result: {
            entryId: prepared.entryId,
            idempotentReplay: prepared.idempotentReplay,
            effectiveDate: prepared.effectiveDate,
            officeId: prepared.officeId,
            legsCount: prepared.legsCount,
          },
          commit: prepared.commit,
        };
      } catch (err: unknown) {
        if (err instanceof BankingError && err.code === "ACCOUNTING_CLOSED") {
          throw new BankingError(
            "GL_CLOSURE_VIOLATION",
            409,
            `${err.message} (ACCOUNTING_CLOSED)`,
            err.details
          );
        }
        throw err;
      }
    },
  },

  "JOURNAL:REVERSE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: JournalReverseCommandPayload,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      try {
        const prepared = await prepareReverseJournalEntryTx(
          tx,
          ctx,
          {
            originalEntryId: payload.originalEntryId,
            idempotencyKey: payload.idempotencyKey?.trim() || commandId,
            reason: payload.reason,
            reversalDate: payload.reversalDate ?? ctx.businessDate,
            commandId,
          },
          dbOverride
        );
        return {
          result: {
            reversalEntryId: prepared.reversalEntryId,
            originalEntryId: prepared.originalEntryId,
            idempotentReplay: prepared.idempotentReplay,
          },
          commit: prepared.commit,
        };
      } catch (err: unknown) {
        if (err instanceof BankingError && err.code === "ACCOUNTING_CLOSED") {
          throw new BankingError(
            "GL_CLOSURE_VIOLATION",
            409,
            `${err.message} (ACCOUNTING_CLOSED)`,
            err.details
          );
        }
        throw err;
      }
    },
  },

  "COA:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreateGlAccountInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const glCode = payload.glCode.trim().toUpperCase();
      const name = payload.name.trim();
      if (!GL_CODE_REGEX.test(glCode)) {
        throw new BankingError(
          "INVALID_GL_CODE",
          400,
          `GL code "${payload.glCode}" must match /^[0-9A-Z_-]{3,16}$/.`
        );
      }
      if (!name) {
        throw new BankingError(
          "INVALID_GL_NAME",
          400,
          "GL account name must be non-empty."
        );
      }
      if (payload.usage === "HEADER" && payload.manualEntriesAllowed) {
        throw new BankingError(
          "GL_HEADER_MANUAL_FORBIDDEN",
          400,
          `HEADER account ${glCode} cannot allow manual entries.`
        );
      }
      if (!payload.allowedAssets || payload.allowedAssets.length === 0) {
        throw new BankingError(
          "GL_ALLOWED_ASSETS_EMPTY",
          400,
          `GL account ${glCode} must allow at least one asset or "*".`
        );
      }

      const db = dbOverride ?? getFirebaseAdmin().db;
      const accountRef = epochDoc(
        db,
        ctx.tenantId,
        ctx.epochId,
        "gl_accounts",
        glCode
      );
      const parentRef = payload.parentId
        ? epochDoc(
            db,
            ctx.tenantId,
            ctx.epochId,
            "gl_accounts",
            payload.parentId.trim()
          )
        : null;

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
            `Parent GL account ${payload.parentId} does not exist.`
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
        if (parentAcc.classification !== payload.classification) {
          throw new BankingError(
            "GL_CLASSIFICATION_MISMATCH",
            400,
            `Account classification ${payload.classification} must match parent ${parentAcc.glCode} classification ${parentAcc.classification}.`
          );
        }
        resolvedParentId = parentAcc.glCode;
      }

      const nowIso = new Date().toISOString();
      const doc: GlAccountDoc = {
        glCode,
        name,
        parentId: resolvedParentId,
        classification: payload.classification,
        usage: payload.usage,
        normalSide: payload.normalSide,
        manualEntriesAllowed:
          payload.usage === "HEADER" ? false : payload.manualEntriesAllowed,
        disabled: false,
        allowedAssets: Array.from(new Set(payload.allowedAssets)),
        tagCode: payload.tagCode?.trim() || null,
        description: payload.description?.trim() || null,
        version: 1,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };

      return {
        result: doc,
        commit: (commitTx) => {
          commitTx.set(accountRef, doc);
        },
      };
    },
  },

  "COA:UPDATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: UpdateGlAccountInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const glCode = payload.glCode.trim();
      const db = dbOverride ?? getFirebaseAdmin().db;

      const [allAccountsSnap, allBalancesSnap, mappingsSnap, entriesSnap] =
        await Promise.all([
          tx.get(epochColFromCtx(db, ctx, "gl_accounts")),
          tx.get(epochColFromCtx(db, ctx, "gl_balances")),
          tx.get(epochColFromCtx(db, ctx, "product_gl_mappings")),
          tx.get(epochColFromCtx(db, ctx, "journal_entries")),
        ]);

      const accounts = allAccountsSnap.docs.map(
        (d) => d.data() as GlAccountDoc
      );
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
        payload.parentId !== undefined
          ? payload.parentId === null || payload.parentId.trim() === ""
            ? null
            : payload.parentId.trim()
          : current.parentId;
      const nextUsage = payload.usage ?? current.usage;
      const nextManual =
        payload.manualEntriesAllowed !== undefined
          ? payload.manualEntriesAllowed
          : current.manualEntriesAllowed;
      const nextDisabled =
        payload.disabled !== undefined ? payload.disabled : current.disabled;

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
          if (
            subtreeCodes.has(bal.glCode) &&
            BigInt(bal.netBalanceMinor) !== 0n
          ) {
            throw new BankingError(
              "GL_DISABLE_NONZERO_BALANCE",
              409,
              `Cannot disable ${glCode}: account ${bal.glCode} (${bal.officeId}/${bal.assetCode}) has non-zero balance ${bal.netBalanceMinor}.`
            );
          }
        }

        for (const mapSnap of mappingsSnap.docs) {
          const values = Object.values(
            mapSnap.data() as Record<string, unknown>
          );
          if (values.includes(glCode)) {
            throw new BankingError(
              "GL_DISABLE_ACTIVE_MAPPING",
              409,
              `Cannot disable ${glCode}: referenced by active product GL mapping ${mapSnap.id}.`
            );
          }
        }
      }

      const accountRef = epochDoc(
        db,
        ctx.tenantId,
        ctx.epochId,
        "gl_accounts",
        glCode
      );
      const updated: GlAccountDoc = {
        ...current,
        name:
          payload.name !== undefined
            ? payload.name.trim() || current.name
            : current.name,
        parentId: nextParentId,
        usage: nextUsage,
        manualEntriesAllowed: nextUsage === "HEADER" ? false : nextManual,
        disabled: nextDisabled,
        allowedAssets:
          payload.allowedAssets && payload.allowedAssets.length > 0
            ? Array.from(new Set(payload.allowedAssets))
            : current.allowedAssets,
        tagCode:
          payload.tagCode !== undefined
            ? payload.tagCode?.trim() || null
            : current.tagCode,
        description:
          payload.description !== undefined
            ? payload.description?.trim() || null
            : current.description,
        version: current.version + 1,
        updatedAtIso: new Date().toISOString(),
      };

      return {
        result: updated,
        commit: (commitTx) => {
          commitTx.set(accountRef, updated);
        },
      };
    },
  },

  "ACCOUNTING_RULE:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreateAccountingRuleInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const name = payload.name.trim();
      if (!name) {
        throw new BankingError(
          "INVALID_ACCOUNTING_RULE",
          400,
          "Accounting rule name must be non-empty."
        );
      }
      const ruleId = payload.ruleId?.trim()
        ? payload.ruleId.trim().toUpperCase()
        : `RULE-${randomUUID().slice(0, 8).toUpperCase()}`;
      if (!RULE_ID_REGEX.test(ruleId)) {
        throw new BankingError(
          "INVALID_ACCOUNTING_RULE_ID",
          400,
          `Rule ID "${ruleId}" must match /^[A-Z0-9_-]{3,40}$/.`
        );
      }

      const debitGlCode = normalizeOptionalStr(payload.debitGlCode);
      const debitTagCode = normalizeOptionalStr(payload.debitTagCode);
      const creditGlCode = normalizeOptionalStr(payload.creditGlCode);
      const creditTagCode = normalizeOptionalStr(payload.creditTagCode);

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

      const db = dbOverride ?? getFirebaseAdmin().db;
      const ruleRef = epochDoc(
        db,
        ctx.tenantId,
        ctx.epochId,
        "accounting_rules",
        ruleId
      );
      const uniqueGlCodes = Array.from(
        new Set(
          [debitGlCode, creditGlCode].filter((c): c is string => c !== null)
        )
      );
      const glRefs = uniqueGlCodes.map((code) =>
        epochDoc(db, ctx.tenantId, ctx.epochId, "gl_accounts", code)
      );

      const snaps = await tx.getAll(ruleRef, ...glRefs);
      if (snaps[0].exists) {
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
        officeId: normalizeOptionalStr(payload.officeId),
        debitGlCode,
        debitTagCode,
        allowMultipleDebits: payload.allowMultipleDebits ?? false,
        creditGlCode,
        creditTagCode,
        allowMultipleCredits: payload.allowMultipleCredits ?? false,
        description: normalizeOptionalStr(payload.description),
        disabled: false,
        version: 1,
        createdAtIso: new Date().toISOString(),
      };

      return {
        result: doc,
        commit: (commitTx) => {
          commitTx.set(ruleRef, doc);
        },
      };
    },
  },

  "GL_CLOSURE:CREATE": {
    kind: "TWO_PHASE",
    prepare: (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreateGlClosurePayload,
      _commandId: string,
      dbOverride?: Firestore
    ) => prepareCreateGlClosureTx(tx, ctx, payload, dbOverride),
  },

  "GL_CLOSURE:DELETE": {
    kind: "TWO_PHASE",
    prepare: (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: DeleteGlClosurePayload,
      _commandId: string,
      dbOverride?: Firestore
    ) => prepareDeleteGlClosureTx(tx, ctx, payload, dbOverride),
  },

  "BUSINESS_DATE:ADVANCE": {
    kind: "DIRECT_ORCHESTRATOR",
    execute: (ctx: ExecutionContext) => advanceBusinessDay(ctx),
  },

  "MAKER_CHECKER:UPDATE_CONFIG": {
    kind: "TWO_PHASE",
    prepare: (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: UpdateMakerCheckerConfigPayload,
      _commandId: string,
      dbOverride?: Firestore
    ) => prepareUpdateMakerCheckerConfigTx(tx, ctx, payload, dbOverride),
  },

  "PRODUCT_MAPPING:UPSERT": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: UpsertProductMappingInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await upsertProductGlMappingTx(
        tx,
        ctx,
        payload,
        dbOverride
      );
      return {
        result: prepared.mapping,
        commit: prepared.commit,
      };
    },
  },

  "OFFICE:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreateOfficeInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await createOfficeTx(tx, ctx, payload, dbOverride);
      return {
        result: prepared.office,
        commit: prepared.commit,
      };
    },
  },

  "PARTY:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreatePartyInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await createPartyTx(tx, ctx, payload, dbOverride);
      return {
        result: prepared.party,
        commit: prepared.commit,
      };
    },
  },

  "PARTY:TRANSITION_STATUS": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: TransitionPartyStatusInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await transitionPartyStatusTx(tx, ctx, payload, dbOverride);
      return {
        result: prepared.party,
        commit: prepared.commit,
      };
    },
  },

  "SUPPLIER:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreateSupplierInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await createSupplierTx(tx, ctx, payload, dbOverride);
      return {
        result: prepared.party,
        commit: prepared.commit,
      };
    },
  },

  "SUPPLIER:VERIFY": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: VerifySupplierInput,
      _commandId: string,
      dbOverride?: Firestore
    ) => {
      const prepared = await verifySupplierTx(tx, ctx, payload, dbOverride);
      return {
        result: prepared.party,
        commit: prepared.commit,
      };
    },
  },

  "PROCUREMENT_PO:CREATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CreatePurchaseOrderInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await createPurchaseOrderTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: prepared.po,
        commit: prepared.commit,
      };
    },
  },

  "PROCUREMENT_PO:APPROVE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ApprovePurchaseOrderInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await approvePurchaseOrderTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: prepared.po,
        commit: prepared.commit,
      };
    },
  },

  "PROCUREMENT_PO:RECEIVE_GOODS": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ReceiveGoodsInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await receiveGoodsTx(tx, scopedCtx, payload, dbOverride);
      return {
        result: {
          po: prepared.po,
          grn: prepared.grn,
          lot: prepared.lot,
          journalId: prepared.journalId,
        },
        commit: prepared.commit,
      };
    },
  },

  "PROCUREMENT_PO:SETTLE_SUPPLIER": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: SettleSupplierInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await settleSupplierTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          po: prepared.po,
          settlement: prepared.settlement,
          journalId: prepared.journalId,
        },
        commit: prepared.commit,
      };
    },
  },

  "PROCUREMENT_PO:CANCEL": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CancelPurchaseOrderInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await cancelPurchaseOrderTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: prepared.po,
        commit: prepared.commit,
      };
    },
  },

  "TELLER_VAULT:FUND_VAULT": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: FundVaultInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await fundVaultTx(tx, scopedCtx, payload, dbOverride);
      return {
        result: {
          event: prepared.event,
          eventId: prepared.eventId,
          journalEntryId: prepared.journalEntryId,
        },
        commit: prepared.commit,
      };
    },
  },

  "TELLER_VAULT:ALLOCATE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: AllocateVaultToTellerInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await allocateVaultToTellerTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          session: prepared.session,
          journalEntryId: prepared.journalEntryId,
          expectedCashMinor: prepared.expectedCashMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "TELLER_SHIFT:OPEN": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: OpenTellerShiftInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await openTellerShiftTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          session: prepared.session,
          sessionId: prepared.sessionId,
        },
        commit: prepared.commit,
      };
    },
  },

  "TELLER_SHIFT:CLOSE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CloseTellerShiftInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await closeTellerShiftTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          session: prepared.session,
          sessionId: prepared.sessionId,
          expectedCashMinor: prepared.expectedCashMinor.toString(10),
          declaredCashMinor: prepared.declaredCashMinor.toString(10),
          varianceMinor: prepared.varianceMinor.toString(10),
          journalEntryId: prepared.journalEntryId,
        },
        commit: prepared.commit,
      };
    },
  },

  "DEPOSIT:OPEN": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: OpenDepositAccountInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await openDepositAccountTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          account: prepared.account,
          accountId: prepared.accountId,
        },
        commit: prepared.commit,
      };
    },
  },

  "DEPOSIT:TX": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: DepositTxInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeDepositTxTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          account: prepared.account,
          transaction: prepared.transaction,
          txId: prepared.txId,
          journalEntryId: prepared.journalEntryId,
          ledgerBalanceMinor: prepared.ledgerBalanceMinor.toString(10),
          availableBalanceMinor: prepared.availableBalanceMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "DEPOSIT:PLACE_HOLD": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: PlaceHoldInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await placeHoldTx(tx, scopedCtx, payload, dbOverride);
      return {
        result: {
          hold: prepared.hold,
          holdId: prepared.holdId,
          journalEntryId: prepared.journalEntryId,
          availableBalanceMinor: prepared.availableBalanceMinor.toString(10),
          activeHoldsMinor: prepared.activeHoldsMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "DEPOSIT:RELEASE_HOLD": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ReleaseHoldInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await releaseHoldTx(tx, scopedCtx, payload, dbOverride);
      return {
        result: {
          hold: prepared.hold,
          holdId: prepared.holdId,
          status: prepared.status,
          remainingAmountMinor: prepared.remainingAmountMinor.toString(10),
          journalEntryId: prepared.journalEntryId,
        },
        commit: prepared.commit,
      };
    },
  },

  "DEPOSIT:TRANSITION_STATUS": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: TransitionDepositStatusInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await transitionDepositStatusTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          account: prepared.account,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:EXECUTE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ExecuteMurabahaContractInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeMurabahaContractTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          installments: prepared.installments,
          originationTx: prepared.originationTx,
          contractId: prepared.contractId,
          costPriceMinor: prepared.costPriceMinor.toString(10),
          marginMinor: prepared.marginMinor.toString(10),
          totalSalePriceMinor: prepared.totalSalePriceMinor.toString(10),
          journalEntryId: prepared.journalEntryId,
          installmentCount: prepared.installmentCount,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:REPAY": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: RepayMurabahaInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeMurabahaRepaymentTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          transaction: prepared.transaction,
          txId: prepared.txId,
          journalEntryId: prepared.journalEntryId,
          allocatedPrincipalMinor: prepared.allocatedPrincipalMinor.toString(10),
          allocatedMarginMinor: prepared.allocatedMarginMinor.toString(10),
          allocatedTawidhMinor: prepared.allocatedTawidhMinor.toString(10),
          overpaymentSuspenseMinor:
            prepared.overpaymentSuspenseMinor.toString(10),
          contractStatus: prepared.contractStatus,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:EARLY_SETTLE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: EarlySettleMurabahaInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeEarlySettlementIbraTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          transaction: prepared.transaction,
          txId: prepared.txId,
          journalEntryId: prepared.journalEntryId,
          netPayoffMinor: prepared.netPayoffMinor.toString(10),
          ibraRebateMinor: prepared.ibraRebateMinor.toString(10),
          recognizedFinalMarginMinor:
            prepared.recognizedFinalMarginMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:REVERSE_TX": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ReverseMurabahaTxInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeReverseMurabahaTx(
        tx,
        scopedCtx,
        payload,
        commandId,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          reversalTx: prepared.reversalTx,
          reversalTxId: prepared.reversalTxId,
          mirrorJournalEntryId: prepared.mirrorJournalEntryId,
          contractStatus: prepared.contractStatus,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:ACCRUE_MARGIN": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: AccrueMurabahaMarginInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeAccrueMurabahaMarginTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          accruedDeltaMinor: prepared.accruedDeltaMinor.toString(10),
          installmentsAccrued: prepared.installmentsAccrued,
          journalEntryId: prepared.journalEntryId,
          txId: prepared.txId,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:APPLY_OVERDUE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ApplyMurabahaOverdueInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeApplyOverduePolicyTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          event: prepared.event,
          eventId: prepared.eventId,
          txId: prepared.txId,
          journalEntryId: prepared.journalEntryId,
          policyMode: prepared.policyMode,
          amountMinor: prepared.amountMinor.toString(10),
          creditGlCode: prepared.creditGlCode,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:PROVISION_PAR": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ProvisionMurabahaParInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeProvisionMurabahaParTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          daysPastDue: prepared.daysPastDue,
          parBucket: prepared.parBucket,
          rateBps: prepared.rateBps,
          targetAllowanceMinor: prepared.targetAllowanceMinor.toString(10),
          previousAllowanceMinor: prepared.previousAllowanceMinor.toString(10),
          deltaMinor: prepared.deltaMinor.toString(10),
          journalEntryId: prepared.journalEntryId,
          overdueInstallmentsMarked: prepared.overdueInstallmentsMarked,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:RESCHEDULE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: RescheduleMurabahaCommandInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeRescheduleMurabahaTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          supersededCount: prepared.supersededCount,
          newInstallments: prepared.newInstallments,
          remainingPrincipalMinor:
            prepared.remainingPrincipalMinor.toString(10),
          remainingMarginMinor: prepared.remainingMarginMinor.toString(10),
          rescheduleCount: prepared.rescheduleCount,
          txId: prepared.txId,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:WRITE_OFF": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: WriteOffMurabahaInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeWriteOffMurabahaTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          writtenOffPrincipalMinor:
            prepared.writtenOffPrincipalMinor.toString(10),
          writtenOffMarginMinor: prepared.writtenOffMarginMinor.toString(10),
          allowanceUsedMinor: prepared.allowanceUsedMinor.toString(10),
          excessAllowanceReleasedMinor:
            prepared.excessAllowanceReleasedMinor.toString(10),
          shortfallExpenseMinor: prepared.shortfallExpenseMinor.toString(10),
          unaccruedCancelledMinor:
            prepared.unaccruedCancelledMinor.toString(10),
          accruedUnpaidReversedMinor:
            prepared.accruedUnpaidReversedMinor.toString(10),
          journalEntryId: prepared.journalEntryId,
          txId: prepared.txId,
        },
        commit: prepared.commit,
      };
    },
  },

  "MURABAHA_CONTRACT:RECOVER_WRITEOFF": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: RecoverWriteOffMurabahaInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeRecoverWriteOffTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          recoveryAmountMinor: prepared.recoveryAmountMinor.toString(10),
          totalRecoveredPrincipalMinor:
            prepared.totalRecoveredPrincipalMinor.toString(10),
          contractStatus: prepared.contractStatus,
          journalEntryId: prepared.journalEntryId,
          txId: prepared.txId,
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_CONTRACT:EXECUTE_ADVANCE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ExecuteSalamAdvanceInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await executeSalamAdvanceTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          contractId: prepared.contractId,
          journalEntryId: prepared.journalEntryId,
          totalAdvanceMinor: prepared.totalAdvanceMinor.toString(10),
          contractedQtyMinor: prepared.contractedQtyMinor.toString(10),
          impliedUnitCostMinor: prepared.impliedUnitCostMinor.toString(10),
          fundSourceGlCode: prepared.fundSourceGlCode,
          salamAdvanceGlCode: prepared.salamAdvanceGlCode,
          specControlGlCode: prepared.specControlGlCode,
          specMemoGlCode: prepared.specMemoGlCode,
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_CONTRACT:FULFILL_DELIVERY": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: FulfillSalamDeliveryInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await fulfillSalamDeliveryTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          delivery: prepared.delivery,
          deliveryId: prepared.deliveryId,
          lotId: prepared.lotId,
          journalEntryId: prepared.journalEntryId,
          deliveredQtyMinor: prepared.deliveredQtyMinor.toString(10),
          costTransferMinor: prepared.costTransferMinor.toString(10),
          deliveryMode: prepared.deliveryMode,
          remainingQtyAfterMinor: prepared.remainingQtyAfterMinor.toString(10),
          remainingAdvanceAfterMinor:
            prepared.remainingAdvanceAfterMinor.toString(10),
          salamInventoryGlCode: prepared.salamInventoryGlCode,
          salamAdvanceGlCode: prepared.salamAdvanceGlCode,
          specControlGlCode: prepared.specControlGlCode,
          specMemoGlCode: prepared.specMemoGlCode,
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_INVENTORY:SPOT_SALE": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: SellSalamInventorySpotInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await spotSellSalamInventoryTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          sale: prepared.sale,
          saleId: prepared.saleId,
          lotId: prepared.lotId,
          journalEntryId: prepared.journalEntryId,
          soldQtyMinor: prepared.soldQtyMinor.toString(10),
          carryingCostMinor: prepared.carryingCostMinor.toString(10),
          saleProceedsMinor: prepared.saleProceedsMinor.toString(10),
          outcome: prepared.outcome,
          realizedGainMinor: prepared.realizedGainMinor.toString(10),
          realizedLossMinor: prepared.realizedLossMinor.toString(10),
          gainOrLossMinor: prepared.gainOrLossMinor.toString(10),
          legsCount: prepared.legsCount,
          fundSourceGlCode: prepared.fundSourceGlCode,
          salamInventoryGlCode: prepared.salamInventoryGlCode,
          pnlGlCode: prepared.pnlGlCode,
          remainingLotQtyMinor: prepared.remainingLotQtyMinor.toString(10),
          remainingLotCostMinor: prepared.remainingLotCostMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_CONTRACT:EXTEND_MATURITY": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: ExtendSalamMaturityInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await extendSalamMaturityTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          contractId: prepared.contractId,
          previousMaturityDate: prepared.previousMaturityDate,
          newMaturityDate: prepared.newMaturityDate,
          extensionCount: prepared.extensionCount,
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_CONTRACT:DECLARE_DEFAULT": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: DeclareSalamDefaultInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await declareSalamDefaultTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          contractId: prepared.contractId,
          defaultMarkedDate: prepared.defaultMarkedDate,
          defaultReason: prepared.defaultReason,
          remainingQtyMinor: prepared.remainingQtyMinor.toString(10),
          remainingAdvanceMinor: prepared.remainingAdvanceMinor.toString(10),
        },
        commit: prepared.commit,
      };
    },
  },

  "SALAM_CONTRACT:CANCEL_REFUND": {
    kind: "TWO_PHASE",
    prepare: async (
      tx: Transaction,
      ctx: ExecutionContext,
      payload: CancelSalamRefundInput,
      commandId: string,
      dbOverride?: Firestore
    ) => {
      const scopedCtx: ExecutionContext = {
        ...ctx,
        idempotencyKey: ctx.idempotencyKey ?? commandId,
      };
      const prepared = await cancelSalamAndRefundTx(
        tx,
        scopedCtx,
        payload,
        dbOverride
      );
      return {
        result: {
          contract: prepared.contract,
          contractId: prepared.contractId,
          journalEntryId: prepared.journalEntryId,
          refundedAdvanceMinor: prepared.refundedAdvanceMinor.toString(10),
          cancelledQtyMinor: prepared.cancelledQtyMinor.toString(10),
          fundSourceGlCode: prepared.fundSourceGlCode,
          salamAdvanceGlCode: prepared.salamAdvanceGlCode,
          specControlGlCode: prepared.specControlGlCode,
          specMemoGlCode: prepared.specMemoGlCode,
        },
        commit: prepared.commit,
      };
    },
  },

  // @SLOT:COMMAND_HANDLERS
};

export function getCommandHandler(actionKey: string): RegisteredCommandHandler {
  const handler = COMMAND_HANDLERS[actionKey];
  if (!handler) {
    throw new BankingError(
      ErrorCode.COMMAND_HANDLER_NOT_FOUND,
      404,
      `No registered command handler for action "${actionKey}".`
    );
  }
  return handler;
}
