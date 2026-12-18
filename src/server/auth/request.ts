import { NextResponse } from "next/server";
import { getValidOwnerSecret } from "./config";
import { isTrustedBrowserOrigin } from "./origin";
import {
  DEFAULT_OAUTH_STATE_TTL_SECONDS,
  DEFAULT_SESSION_TTL_SECONDS,
  OAUTH_STATE_COOKIE_NAME,
  parseBearerToken,
  readCookieFromHeader,
  SESSION_COOKIE_NAME,
  type SessionPayload,
  verifySecretConstantTime,
  verifySessionToken,
} from "./token";

export interface AuthSuccess {
  ok: true;
  method: "bearer" | "cookie";
  session: SessionPayload | null;
}

export interface AuthFailure {
  ok: false;
  status: 401 | 403 | 503;
  error: string;
}

export type AuthOutcome = AuthSuccess | AuthFailure;

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isHttpsRequest(request: Request): boolean {
  if (process.env.VERCEL === "1") return true;
  if (request.headers.get("x-forwarded-proto") === "https") return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export async function authenticateOwnerRequest(
  request: Request,
  options?: {
    requireBrowserCookie?: boolean;
    enforceOriginOnCookieMutation?: boolean;
  },
): Promise<AuthOutcome> {
  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return { ok: false, status: 503, error: ownerConfig.error };
  }
  const ownerSecret = ownerConfig.secret;

  const bearer = parseBearerToken(request.headers.get("authorization"));
  if (bearer.present) {
    if (!bearer.token || !(await verifySecretConstantTime(bearer.token, ownerSecret))) {
      return { ok: false, status: 401, error: "Invalid authorization token" };
    }
    if (options?.requireBrowserCookie) {
      return {
        ok: false,
        status: 401,
        error: "Browser session cookie is required for interactive OAuth",
      };
    }
    return { ok: true, method: "bearer", session: null };
  }

  const cookieValue = readCookieFromHeader(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  const session = await verifySessionToken(cookieValue, ownerSecret);
  if (!session) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const shouldCheckOrigin = options?.enforceOriginOnCookieMutation ?? true;
  if (shouldCheckOrigin && MUTATING_METHODS.has(request.method.toUpperCase())) {
    if (
      !isTrustedBrowserOrigin(
        request.headers.get("origin"),
        request.url,
        request.headers,
      )
    ) {
      return { ok: false, status: 403, error: "Forbidden origin" };
    }
  }

  return { ok: true, method: "cookie", session };
}

export async function requireOwnerAuth(
  request: Request,
  options?: {
    requireBrowserCookie?: boolean;
    enforceOriginOnCookieMutation?: boolean;
  },
): Promise<{ auth: AuthSuccess } | { response: NextResponse }> {
  const outcome = await authenticateOwnerRequest(request, options);
  if (!outcome.ok) {
    return {
      response: NextResponse.json({ error: outcome.error }, { status: outcome.status }),
    };
  }
  return { auth: outcome };
}

export async function authenticateCronRequest(request: Request): Promise<AuthOutcome> {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return { ok: false, status: 503, error: "CRON_SECRET is not configured" };
  }

  const bearer = parseBearerToken(request.headers.get("authorization"));
  if (!bearer.present || !bearer.token) {
    return { ok: false, status: 401, error: "Unauthorized cron request" };
  }
  if (!(await verifySecretConstantTime(bearer.token, cronSecret))) {
    return { ok: false, status: 401, error: "Invalid cron secret" };
  }

  return { ok: true, method: "bearer", session: null };
}

export async function requireCronAuth(
  request: Request,
): Promise<{ ok: true } | { response: NextResponse }> {
  const outcome = await authenticateCronRequest(request);
  if (!outcome.ok) {
    return {
      response: NextResponse.json({ error: outcome.error }, { status: outcome.status }),
    };
  }
  return { ok: true };
}

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  return trimmed;
}

export function attachSessionCookie(
  response: NextResponse,
  token: string,
  request: Request,
): void {
  response.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: DEFAULT_SESSION_TTL_SECONDS,
  });
}

export function clearSessionCookie(response: NextResponse, request: Request): void {
  response.cookies.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
}

export function attachOAuthStateCookie(
  response: NextResponse,
  token: string,
  request: Request,
): void {
  response.cookies.set(OAUTH_STATE_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: DEFAULT_OAUTH_STATE_TTL_SECONDS,
  });
}

export function clearOAuthStateCookie(response: NextResponse, request: Request): void {
  response.cookies.set(OAUTH_STATE_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
}
