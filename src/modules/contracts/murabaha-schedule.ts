import "server-only";
import { BankingError } from "@/lib/errors";
import type { MurabahaInstallmentDoc } from "./murabaha-types";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates strict YYYY-MM-DD calendar date format and ensures the date actually exists
 * (e.g., rejects 2026-02-30 or 2026-13-01).
 */
export function isValidIsoDate(isoDate: string): boolean {
  if (!ISO_DATE_REGEX.test(isoDate)) return false;
  const [y, m, d] = isoDate.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Pure UTC calendar month addition with end-of-month clamping.
 * Example: addMonthsClamped("2026-01-31", 1) === "2026-02-28"
 *          addMonthsClamped("2024-01-31", 1) === "2024-02-29"
 */
export function addMonthsClamped(isoDate: string, monthsToAdd: number): string {
  if (!isValidIsoDate(isoDate)) {
    throw new BankingError(
      "INVALID_DATE",
      400,
      `Invalid ISO calendar date "${isoDate}". Expected YYYY-MM-DD.`
    );
  }
  const [y, m, d] = isoDate.split("-").map(Number);
  const totalMonths = y * 12 + (m - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, targetMonthIndex + 1, 0)
  ).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  const mm = String(targetMonthIndex + 1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${targetYear}-${mm}-${dd}`;
}

export interface GenerateMurabahaScheduleParams {
  contractId: string;
  officeId: string;
  costPriceMinor: bigint;
  marginMinor: bigint;
  installmentCount: number;
  firstDueDate: string;
  startSeq: number;
  scheduleVersion: number;
}

/**
 * Deterministic Zero-Float BigInt Murabaha Installment Schedule Generator.
 * Uses Euclidean integer division (`/` and `%`) on bigint so:
 *   SUM(installments.principalDueMinor) === costPriceMinor
 *   SUM(installments.marginDueMinor)    === marginMinor
 * Any non-divisible remainder is absorbed cleanly into the final installment (k === N).
 */
export function generateMurabahaSchedule(
  params: GenerateMurabahaScheduleParams
): MurabahaInstallmentDoc[] {
  if (params.costPriceMinor < 0n) {
    throw new BankingError(
      "INVALID_MONETARY_AMOUNT",
      400,
      "costPriceMinor cannot be negative."
    );
  }
  if (params.marginMinor < 0n) {
    throw new BankingError(
      "INVALID_MARGIN",
      400,
      "marginMinor cannot be negative."
    );
  }
  if (
    !Number.isInteger(params.installmentCount) ||
    params.installmentCount < 1 ||
    params.installmentCount > 360
  ) {
    throw new BankingError(
      "INVALID_INSTALLMENT_COUNT",
      400,
      "installmentCount must be an integer between 1 and 360."
    );
  }
  if (!isValidIsoDate(params.firstDueDate)) {
    throw new BankingError(
      "INVALID_FIRST_DUE_DATE",
      400,
      `Invalid firstDueDate "${params.firstDueDate}". Expected YYYY-MM-DD.`
    );
  }
  if (!Number.isInteger(params.startSeq) || params.startSeq < 1) {
    throw new BankingError(
      "INVALID_SCHEDULE_SEQ",
      400,
      "startSeq must be an integer >= 1."
    );
  }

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
      principalDueMinor: pDue.toString(10),
      marginDueMinor: mDue.toString(10),
      totalDueMinor: (pDue + mDue).toString(10),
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

  // Exact BigInt conservation invariant check
  if (
    verifyPrincipal !== params.costPriceMinor ||
    verifyMargin !== params.marginMinor
  ) {
    throw new BankingError(
      "SCHEDULE_CONSERVATION_ERROR",
      500,
      "Generated Murabaha schedule failed exact BigInt sum invariant."
    );
  }

  return schedule;
}
