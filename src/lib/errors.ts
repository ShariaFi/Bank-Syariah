// Client-safe: ZERO server-only imports.

export enum ErrorCode {
  FIREBASE_PROJECT_ID_MISSING = "FIREBASE_PROJECT_ID_MISSING",
  FIREBASE_CREDENTIAL_INVALID = "FIREBASE_CREDENTIAL_INVALID",
  FIREBASE_HEALTH_TIMEOUT = "FIREBASE_HEALTH_TIMEOUT",
  FIREBASE_UNREACHABLE = "FIREBASE_UNREACHABLE",
  INVALID_MONETARY_AMOUNT = "INVALID_MONETARY_AMOUNT",
  EXCESS_DECIMAL_PRECISION = "EXCESS_DECIMAL_PRECISION",
  DIVISION_BY_ZERO = "DIVISION_BY_ZERO",
  EMPTY_ALLOCATION_WEIGHTS = "EMPTY_ALLOCATION_WEIGHTS",
  NEGATIVE_ALLOCATION_TOTAL = "NEGATIVE_ALLOCATION_TOTAL",
  NEGATIVE_ALLOCATION_WEIGHT = "NEGATIVE_ALLOCATION_WEIGHT",
  ZERO_ALLOCATION_WEIGHT_SUM = "ZERO_ALLOCATION_WEIGHT_SUM",
  NON_FINITE_NUMBER_FORBIDDEN = "NON_FINITE_NUMBER_FORBIDDEN",
  UNSERIALIZABLE_PAYLOAD = "UNSERIALIZABLE_PAYLOAD",
  INVALID_ACTOR_ID = "INVALID_ACTOR_ID",
  INVALID_OFFICE_ID = "INVALID_OFFICE_ID",
  AUTH_COOKIE_TAMPERED = "AUTH_COOKIE_TAMPERED",
  TENANT_NOT_BOOTSTRAPPED = "TENANT_NOT_BOOTSTRAPPED",
  EOD_IN_PROGRESS_ROTATION_BLOCKED = "EOD_IN_PROGRESS_ROTATION_BLOCKED",
  BUSINESS_DAY_NOT_OPEN = "BUSINESS_DAY_NOT_OPEN",
  EOD_NOT_RUNNING = "EOD_NOT_RUNNING",
  EPOCH_ARCHIVED_READONLY = "EPOCH_ARCHIVED_READONLY",
  COMMAND_HANDLER_NOT_FOUND = "COMMAND_HANDLER_NOT_FOUND",
  INTERNAL_SERVER_ERROR = "INTERNAL_SERVER_ERROR",
}

export type BankingErrorCode = ErrorCode | (string & {});

export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  [ErrorCode.FIREBASE_PROJECT_ID_MISSING]: 503,
  [ErrorCode.FIREBASE_CREDENTIAL_INVALID]: 503,
  [ErrorCode.FIREBASE_HEALTH_TIMEOUT]: 503,
  [ErrorCode.FIREBASE_UNREACHABLE]: 503,
  [ErrorCode.INVALID_MONETARY_AMOUNT]: 400,
  [ErrorCode.EXCESS_DECIMAL_PRECISION]: 400,
  [ErrorCode.DIVISION_BY_ZERO]: 400,
  [ErrorCode.EMPTY_ALLOCATION_WEIGHTS]: 400,
  [ErrorCode.NEGATIVE_ALLOCATION_TOTAL]: 400,
  [ErrorCode.NEGATIVE_ALLOCATION_WEIGHT]: 400,
  [ErrorCode.ZERO_ALLOCATION_WEIGHT_SUM]: 400,
  [ErrorCode.NON_FINITE_NUMBER_FORBIDDEN]: 400,
  [ErrorCode.UNSERIALIZABLE_PAYLOAD]: 400,
  [ErrorCode.INVALID_ACTOR_ID]: 400,
  [ErrorCode.INVALID_OFFICE_ID]: 400,
  [ErrorCode.AUTH_COOKIE_TAMPERED]: 401,
  [ErrorCode.TENANT_NOT_BOOTSTRAPPED]: 409,
  [ErrorCode.EOD_IN_PROGRESS_ROTATION_BLOCKED]: 409,
  [ErrorCode.BUSINESS_DAY_NOT_OPEN]: 409,
  [ErrorCode.EOD_NOT_RUNNING]: 409,
  [ErrorCode.EPOCH_ARCHIVED_READONLY]: 409,
  [ErrorCode.COMMAND_HANDLER_NOT_FOUND]: 404,
  [ErrorCode.INTERNAL_SERVER_ERROR]: 500,
} as const;

export interface SerializedBankingError {
  readonly ok: false;
  readonly code: string;
  readonly httpStatus: number;
  readonly message: string;
  readonly details?: Record<string, string | number | boolean | null>;
}

export class BankingError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly details?: Record<string, string | number | boolean | null>;

  constructor(
    code: BankingErrorCode,
    httpStatus: number,
    message: string,
    details?: Record<string, string | number | boolean | null>
  ) {
    super(message);
    this.name = "BankingError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }

  public toJSON(): SerializedBankingError {
    return {
      ok: false,
      code: this.code,
      httpStatus: this.httpStatus,
      message: this.message,
      details: this.details,
    };
  }
}

export function serializeBankingError(err: unknown): SerializedBankingError {
  if (err instanceof BankingError) {
    return err.toJSON();
  }
  if (err instanceof Error) {
    return {
      ok: false,
      code: ErrorCode.INTERNAL_SERVER_ERROR,
      httpStatus: 500,
      message: err.message,
    };
  }
  return {
    ok: false,
    code: ErrorCode.INTERNAL_SERVER_ERROR,
    httpStatus: 500,
    message: "An unexpected error occurred.",
  };
}
