import "server-only";
import { cookies, headers } from "next/headers";
import { signHmacToken, verifyHmacToken } from "./crypto";
import { BankingError, ErrorCode } from "./errors";
import type { DemoActorId, DemoActorRole } from "./registry/app-registry";

export type { DemoActorId, DemoActorRole };

export interface ActorSession {
  readonly actorId: DemoActorId;
  readonly role: DemoActorRole;
  readonly officeId: string;
  readonly verifiedFromCookie: boolean;
}

const COOKIE_ACTOR = "x-demo-actor";
const COOKIE_OFFICE = "x-demo-office";

export const ALLOWED_ACTORS: ReadonlySet<DemoActorId> = new Set([
  "maker_omar",
  "checker_sarah",
  "admin_root",
  "teller_ali",
]);

export const ACTOR_ROLE_MAP: Readonly<Record<DemoActorId, DemoActorRole>> = {
  maker_omar: "MAKER",
  checker_sarah: "CHECKER",
  admin_root: "ADMIN",
  teller_ali: "TELLER",
} as const;

const DEFAULT_ACTOR: DemoActorId = "maker_omar";
const DEFAULT_OFFICE = "HO-001";
const OFFICE_ID_REGEX = /^[A-Z0-9_-]{2,32}$/;

export function getCookieSecret(): string {
  const configured = process.env.DEMO_COOKIE_SECRET?.trim();
  return configured && configured.length > 0
    ? configured
    : "v3-core-banking-demo-cookie-secret";
}

export async function getDemoActorSession(options?: {
  strict?: boolean;
}): Promise<ActorSession> {
  // MANDATORY Next.js 15+ async cookies()
  const cookieStore = await cookies();
  const secret = getCookieSecret();

  const rawActorCookie = cookieStore.get(COOKIE_ACTOR)?.value;
  const rawOfficeCookie = cookieStore.get(COOKIE_OFFICE)?.value;

  const verifiedActor = verifyHmacToken(rawActorCookie, secret);
  const verifiedOffice = verifyHmacToken(rawOfficeCookie, secret);

  const actorValid =
    verifiedActor !== null && ALLOWED_ACTORS.has(verifiedActor as DemoActorId);

  if (options?.strict && rawActorCookie !== undefined && !actorValid) {
    throw new BankingError(
      ErrorCode.AUTH_COOKIE_TAMPERED,
      401,
      "Session actor cookie failed HMAC verification."
    );
  }

  const officeValid =
    verifiedOffice !== null && OFFICE_ID_REGEX.test(verifiedOffice);

  if (options?.strict && rawOfficeCookie !== undefined && !officeValid) {
    throw new BankingError(
      ErrorCode.AUTH_COOKIE_TAMPERED,
      401,
      "Session office cookie failed HMAC verification."
    );
  }

  const actorId: DemoActorId = actorValid
    ? (verifiedActor as DemoActorId)
    : DEFAULT_ACTOR;

  return {
    actorId,
    role: ACTOR_ROLE_MAP[actorId],
    officeId: officeValid ? verifiedOffice : DEFAULT_OFFICE,
    verifiedFromCookie: actorValid,
  };
}

export async function setDemoActorCookie(
  actorId: DemoActorId,
  officeId?: string
): Promise<ActorSession> {
  if (!ALLOWED_ACTORS.has(actorId)) {
    throw new BankingError(
      ErrorCode.INVALID_ACTOR_ID,
      400,
      `Unsupported demo actor "${actorId}".`
    );
  }

  if (officeId !== undefined && !OFFICE_ID_REGEX.test(officeId)) {
    throw new BankingError(
      ErrorCode.INVALID_OFFICE_ID,
      400,
      `Invalid officeId "${officeId}".`
    );
  }

  const cookieStore = await cookies();
  const headerStore = await headers();
  const secret = getCookieSecret();

  const forwardedProto = headerStore.get("x-forwarded-proto");
  const isHttps =
    forwardedProto === "https" ||
    (forwardedProto === null && process.env.NODE_ENV === "production");

  const cookieOpts = isHttps
    ? {
        httpOnly: true,
        sameSite: "none" as const,
        secure: true,
        partitioned: true,
        path: "/",
      }
    : {
        httpOnly: true,
        sameSite: "lax" as const,
        secure: false,
        path: "/",
      };

  cookieStore.set(COOKIE_ACTOR, signHmacToken(actorId, secret), cookieOpts);

  let effectiveOffice = DEFAULT_OFFICE;
  if (officeId !== undefined) {
    cookieStore.set(COOKIE_OFFICE, signHmacToken(officeId, secret), cookieOpts);
    effectiveOffice = officeId;
  } else {
    const existingOffice = verifyHmacToken(
      cookieStore.get(COOKIE_OFFICE)?.value,
      secret
    );
    if (existingOffice && OFFICE_ID_REGEX.test(existingOffice)) {
      effectiveOffice = existingOffice;
    }
  }

  return {
    actorId,
    role: ACTOR_ROLE_MAP[actorId],
    officeId: effectiveOffice,
    verifiedFromCookie: true,
  };
}
