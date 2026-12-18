import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { BankingError, ErrorCode } from "./errors";

export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return JSON.stringify(value.toString(10));
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BankingError(
        ErrorCode.NON_FINITE_NUMBER_FORBIDDEN,
        400,
        "NaN and Infinity cannot be canonically serialized."
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const pairs = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`
    );
    return "{" + pairs.join(",") + "}";
  }
  throw new BankingError(
    ErrorCode.UNSERIALIZABLE_PAYLOAD,
    400,
    `Unsupported type: ${typeof value}`
  );
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function signHmacToken(payload: string, secret: string): string {
  const sig = createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("hex");
  return `${payload}.${sig}`;
}

export function verifyHmacToken(
  token: string | undefined,
  secret: string
): string | null {
  if (!token) return null;
  const dotIdx = token.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const payload = token.slice(0, dotIdx);
  const providedSigHex = token.slice(dotIdx + 1);
  if (!/^[0-9a-f]{64}$/.test(providedSigHex)) return null;

  const expectedSigHex = createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("hex");
  const providedBuf = Buffer.from(providedSigHex, "hex");
  const expectedBuf = Buffer.from(expectedSigHex, "hex");

  if (providedBuf.length !== expectedBuf.length) return null;
  if (!timingSafeEqual(providedBuf, expectedBuf)) return null;
  return payload;
}
