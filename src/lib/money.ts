// Client-safe: ZERO server-only imports.

import { BankingError, ErrorCode } from "./errors";

export type AssetCode = "USD" | "GOLD_G" | "SPEC_UNIT";

export interface AssetSpec {
  readonly code: AssetCode;
  readonly scale: 2 | 3;
  readonly factor: bigint; // 100n for USD, 1000n for GOLD_G and SPEC_UNIT
  readonly symbol: string;
  readonly symbolPosition: "PREFIX" | "SUFFIX";
}

export const ASSET_SPECS: Readonly<Record<AssetCode, AssetSpec>> = {
  USD: {
    code: "USD",
    scale: 2,
    factor: 100n,
    symbol: "$",
    symbolPosition: "PREFIX",
  },
  GOLD_G: {
    code: "GOLD_G",
    scale: 3,
    factor: 1000n,
    symbol: " g",
    symbolPosition: "SUFFIX",
  },
  SPEC_UNIT: {
    code: "SPEC_UNIT",
    scale: 3,
    factor: 1000n,
    symbol: " unit",
    symbolPosition: "SUFFIX",
  },
} as const;

/**
 * Recursive type transformer converting every bigint property to base-10 string
 * so payloads safely cross Next.js RSC props, Server Actions, and JSON APIs.
 */
export type SerializedBigInts<T> = T extends bigint
  ? string
  : T extends Date
    ? string
    : T extends ReadonlyArray<infer U>
      ? Array<SerializedBigInts<U>>
      : T extends object
        ? { [K in keyof T]: SerializedBigInts<T[K]> }
        : T;

const DECIMAL_INPUT_REGEX = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Parses a decimal string (e.g. "1234.56", "-0.005") into exact BigInt minor units.
 * Rejects scientific notation, NaN, Infinity, commas, currency symbols, or excess fractional digits.
 */
export function parseMinor(input: string, asset: AssetCode): bigint {
  const trimmed = input.trim();
  const match = DECIMAL_INPUT_REGEX.exec(trimmed);
  if (!match) {
    throw new BankingError(
      ErrorCode.INVALID_MONETARY_AMOUNT,
      400,
      `Invalid decimal amount "${input}" for asset ${asset}.`
    );
  }

  const isNegative = match[1] === "-";
  const wholePart = match[2];
  const fracPart = match[3] ?? "";
  const spec = ASSET_SPECS[asset];

  if (fracPart.length > spec.scale) {
    throw new BankingError(
      ErrorCode.EXCESS_DECIMAL_PRECISION,
      400,
      `Amount "${input}" exceeds maximum scale ${spec.scale} for asset ${asset}.`
    );
  }

  const paddedFrac = fracPart.padEnd(spec.scale, "0");
  const magnitude = BigInt(wholePart) * spec.factor + BigInt(paddedFrac);
  if (magnitude === 0n) {
    return 0n; // Normalize -0.00 to 0n
  }
  return isNegative ? -magnitude : magnitude;
}

/**
 * Formats exact BigInt minor units into a canonical human-readable string.
 * Example: formatMinor(123456n, "USD") => "$1,234.56"
 * Example: formatMinor(-500n, "GOLD_G") => "-0.500 g"
 */
export function formatMinor(
  amountMinor: bigint,
  asset: AssetCode,
  options: { includeSymbol?: boolean; groupThousands?: boolean } = {}
): string {
  const includeSymbol = options.includeSymbol ?? true;
  const groupThousands = options.groupThousands ?? true;
  const spec = ASSET_SPECS[asset];

  const isNegative = amountMinor < 0n;
  const absVal = isNegative ? -amountMinor : amountMinor;
  const whole = absVal / spec.factor;
  const frac = (absVal % spec.factor).toString().padStart(spec.scale, "0");

  let wholeStr = whole.toString();
  if (groupThousands) {
    wholeStr = wholeStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  const numeric = `${wholeStr}.${frac}`;
  const sign = isNegative ? "-" : "";

  if (!includeSymbol) {
    return `${sign}${numeric}`;
  }
  if (spec.symbolPosition === "PREFIX") {
    return `${sign}${spec.symbol}${numeric}`;
  }
  return `${sign}${numeric}${spec.symbol}`;
}

/**
 * Computes round_half_up((amount * numerator) / denominator) using pure BigInt arithmetic.
 * Ties (remainder * 2 >= |denominator|) round AWAY from zero (symmetric half-up).
 */
export function mulDivRoundHalfUp(
  amount: bigint,
  numerator: bigint,
  denominator: bigint
): bigint {
  if (denominator === 0n) {
    throw new BankingError(
      ErrorCode.DIVISION_BY_ZERO,
      400,
      "Denominator must be non-zero in mulDivRoundHalfUp."
    );
  }

  const product = amount * numerator;
  const negativeResult = (product < 0n) !== (denominator < 0n);
  const absProduct = product < 0n ? -product : product;
  const absDenom = denominator < 0n ? -denominator : denominator;

  const quotient = absProduct / absDenom;
  const remainder = absProduct % absDenom;
  const rounded = remainder * 2n >= absDenom ? quotient + 1n : quotient;

  if (rounded === 0n) {
    return 0n;
  }
  return negativeResult ? -rounded : rounded;
}

/**
 * Deterministic penny-exact remainder allocation across N integer weights.
 * Guarantee: sum(result) === totalMinor (ZERO rounding leakage).
 * Method: Floor base share per weight, then distribute residual minor units (+1n each)
 * in descending order of exact fractional remainder (tie-break: lowest index first).
 */
export function allocateRemainder(
  totalMinor: bigint,
  weights: readonly bigint[]
): bigint[] {
  if (weights.length === 0) {
    throw new BankingError(
      ErrorCode.EMPTY_ALLOCATION_WEIGHTS,
      400,
      "Weights array must not be empty."
    );
  }
  if (totalMinor < 0n) {
    throw new BankingError(
      ErrorCode.NEGATIVE_ALLOCATION_TOTAL,
      400,
      "totalMinor must be >= 0n."
    );
  }

  let weightSum = 0n;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] < 0n) {
      throw new BankingError(
        ErrorCode.NEGATIVE_ALLOCATION_WEIGHT,
        400,
        `Weight at index ${i} must be >= 0n.`
      );
    }
    weightSum += weights[i];
  }
  if (weightSum === 0n) {
    throw new BankingError(
      ErrorCode.ZERO_ALLOCATION_WEIGHT_SUM,
      400,
      "Sum of weights must be > 0n."
    );
  }

  const shares: bigint[] = new Array(weights.length);
  const remainders: Array<{ index: number; rem: bigint }> = new Array(
    weights.length
  );
  let allocated = 0n;

  for (let i = 0; i < weights.length; i++) {
    const prod = totalMinor * weights[i];
    const base = prod / weightSum;
    const rem = prod % weightSum;
    shares[i] = base;
    remainders[i] = { index: i, rem };
    allocated += base;
  }

  const residual = Number(totalMinor - allocated);
  remainders.sort((a, b) => {
    if (a.rem !== b.rem) {
      return a.rem > b.rem ? -1 : 1;
    }
    return a.index - b.index;
  });

  for (let k = 0; k < residual; k++) {
    shares[remainders[k].index] += 1n;
  }

  return shares;
}

/**
 * Recursively converts every bigint in an arbitrary DTO graph into its base-10 string.
 * MUST wrap every Server Action return value, RSC->Client prop payload, and NextResponse.json body.
 */
export function serializeBigInts<T>(value: T): SerializedBigInts<T> {
  if (typeof value === "bigint") {
    return value.toString(10) as SerializedBigInts<T>;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value as SerializedBigInts<T>;
  }
  if (value instanceof Date) {
    return value.toISOString() as SerializedBigInts<T>;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeBigInts(item)) as SerializedBigInts<T>;
  }
  const output: Record<string, unknown> = {};
  for (const [key, propVal] of Object.entries(value)) {
    output[key] = serializeBigInts(propVal);
  }
  return output as SerializedBigInts<T>;
}
