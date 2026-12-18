import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSET_SPECS,
  allocateRemainder,
  formatMinor,
  mulDivRoundHalfUp,
  parseMinor,
  serializeBigInts,
} from "../money";
import { BankingError, ErrorCode } from "../errors";
import {
  canonicalizeJson,
  sha256Hex,
  signHmacToken,
  verifyHmacToken,
} from "../crypto";

test("GV-01-01: Multi-asset parseMinor, formatMinor, and precision rejection", () => {
  assert.equal(ASSET_SPECS.USD.scale, 2);
  assert.equal(ASSET_SPECS.GOLD_G.scale, 3);
  assert.equal(ASSET_SPECS.SPEC_UNIT.scale, 3);

  assert.equal(parseMinor("12500.5", "USD"), 1250050n);
  assert.equal(formatMinor(1250050n, "USD"), "$12,500.50");

  assert.equal(parseMinor("-0.00", "USD"), 0n);
  assert.equal(formatMinor(0n, "USD"), "$0.00");

  assert.equal(parseMinor("10.125", "GOLD_G"), 10125n);
  assert.equal(formatMinor(10125n, "GOLD_G"), "10.125 g");
  assert.equal(formatMinor(-500n, "GOLD_G"), "-0.500 g");

  assert.equal(parseMinor("250.5", "SPEC_UNIT"), 250500n);
  assert.equal(formatMinor(250500n, "SPEC_UNIT"), "250.500 unit");

  assert.throws(
    () => parseMinor("10.005", "USD"),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.EXCESS_DECIMAL_PRECISION &&
      err.httpStatus === 400
  );

  assert.throws(
    () => parseMinor("1,250.00", "USD"),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.INVALID_MONETARY_AMOUNT &&
      err.httpStatus === 400
  );
});

test("GV-01-02: Symmetric half-up mulDivRoundHalfUp and penny-exact allocateRemainder", () => {
  // Exact +0.5 tie -> 1n
  assert.equal(mulDivRoundHalfUp(10000n, 1n, 20000n), 1n);
  // Exact -0.5 tie -> -1n
  assert.equal(mulDivRoundHalfUp(-10000n, 1n, 20000n), -1n);
  // Below half -> 0n
  assert.equal(mulDivRoundHalfUp(9999n, 1n, 20000n), 0n);

  // Division by zero guard
  assert.throws(
    () => mulDivRoundHalfUp(100n, 1n, 0n),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.DIVISION_BY_ZERO &&
      err.httpStatus === 400
  );

  // Equal 3-way split of $100.00 (10000n)
  const equalSplit = allocateRemainder(10000n, [1n, 1n, 1n]);
  assert.deepEqual(equalSplit, [3334n, 3333n, 3333n]);
  assert.equal(
    equalSplit.reduce((acc, v) => acc + v, 0n),
    10000n
  );

  // Weighted 1:2:3 split of $1.00 (100n)
  const weightedSplit = allocateRemainder(100n, [1n, 2n, 3n]);
  assert.deepEqual(weightedSplit, [17n, 33n, 50n]);
  assert.equal(
    weightedSplit.reduce((acc, v) => acc + v, 0n),
    100n
  );

  // Allocation guard errors
  assert.throws(
    () => allocateRemainder(100n, []),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.EMPTY_ALLOCATION_WEIGHTS
  );
  assert.throws(
    () => allocateRemainder(-1n, [1n]),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.NEGATIVE_ALLOCATION_TOTAL
  );
  assert.throws(
    () => allocateRemainder(100n, [1n, -1n]),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.NEGATIVE_ALLOCATION_WEIGHT
  );
  assert.throws(
    () => allocateRemainder(100n, [0n, 0n]),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.ZERO_ALLOCATION_WEIGHT_SUM
  );
});

test("GV-01-03: serializeBigInts recursive graph conversion and canonical SHA-256", () => {
  const dto = {
    entryId: "JE-01",
    totalMinor: 250000n,
    legs: [{ glCode: "1110", amountMinor: 250000n }],
    meta: {
      created: new Date("2026-01-15T00:00:00.000Z"),
      nested: { fee: 0n },
    },
  };

  const serialized = serializeBigInts(dto);
  assert.doesNotThrow(() => JSON.stringify(serialized));
  assert.equal(serialized.totalMinor, "250000");
  assert.equal(serialized.legs[0].amountMinor, "250000");
  assert.equal(serialized.meta.nested.fee, "0");
  assert.equal(serialized.meta.created, "2026-01-15T00:00:00.000Z");

  const objA = { b: 2, a: 1, nested: { z: "x", y: 100n } };
  const objB = { nested: { y: 100n, z: "x" }, a: 1, b: 2 };
  assert.equal(
    canonicalizeJson(objA),
    '{"a":1,"b":2,"nested":{"y":"100","z":"x"}}'
  );
  assert.equal(
    sha256Hex(canonicalizeJson(objA)),
    sha256Hex(canonicalizeJson(objB))
  );

  assert.throws(
    () => canonicalizeJson({ bad: Number.NaN }),
    (err: unknown) =>
      err instanceof BankingError &&
      err.code === ErrorCode.NON_FINITE_NUMBER_FORBIDDEN
  );
});

test("GV-01-04: HMAC-SHA256 cookie token sign/verify and tamper rejection", () => {
  const secret = "v3-core-banking-demo-cookie-secret";
  const token = signHmacToken("checker_sarah", secret);

  assert.equal(verifyHmacToken(token, secret), "checker_sarah");
  assert.equal(
    verifyHmacToken(token.replace("checker_sarah", "maker_omar"), secret),
    null
  );
  assert.equal(verifyHmacToken("malformed-no-dot", secret), null);
  assert.equal(verifyHmacToken(undefined, secret), null);
  assert.equal(verifyHmacToken(token, "wrong-secret"), null);
});
