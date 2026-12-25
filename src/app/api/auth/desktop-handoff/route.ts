import { NextResponse } from "next/server";
import { getValidOwnerSecret } from "../../../../server/auth/config";
import {
  mintDesktopHandoffTicket,
  mintDesktopHandoffTicketInDb,
  redeemDesktopHandoffTicket,
  redeemDesktopHandoffTicketInDb,
  validateHandoffNextPath,
} from "../../../../server/auth/handoff";
import { getTrustedOrigins, resolveTrustedAppBaseUrl } from "../../../../server/auth/origin";
import { attachSessionCookie, requireOwnerAuth } from "../../../../server/auth/request";
import { signSessionToken } from "../../../../server/auth/token";
import { getDb } from "../../../../server/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

function resolveRequestHost(request: Request): string | null {
  const hostHeader = request.headers.get("host")?.trim();
  if (hostHeader) {
    return hostHeader.toLowerCase();
  }
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return null;
  }
}

function resolveMatchedTrustedOrigin(request: Request): string | null {
  const requestHost = resolveRequestHost(request);
  if (!requestHost) {
    return resolveTrustedAppBaseUrl(request.url);
  }
  const trustedOrigins = getTrustedOrigins(request.url);
  for (const origin of trustedOrigins) {
    try {
      if (new URL(origin).host.toLowerCase() === requestHost) {
        return origin;
      }
    } catch {
      // Ignore malformed configured origin.
    }
  }
  return null;
}

function isMultiInstanceCloudRuntime(): boolean {
  return process.env.VERCEL === "1";
}

function shouldUseDatabaseHandoffStore(): boolean {
  return isMultiInstanceCloudRuntime() || Boolean(process.env.DATABASE_URL?.trim());
}

function resolveEffectiveOAuthCallbackOrigin(requestUrl: string): string {
  const configuredRedirect = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (configuredRedirect) {
    try {
      return new URL(configuredRedirect).origin;
    } catch {
      // Fall back to configured application base URL if malformed.
    }
  }
  return resolveTrustedAppBaseUrl(requestUrl);
}

export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    guard.response.headers.set("Cache-Control", "no-store");
    return guard.response;
  }

  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return NextResponse.json(
      { error: ownerConfig.error },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (isMultiInstanceCloudRuntime() && !process.env.DATABASE_URL?.trim()) {
    return NextResponse.json(
      { error: "Database is required for cloud desktop handoff" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  let nextInput: unknown = undefined;
  let rawText = "";
  try {
    rawText = await request.text();
  } catch {
    return NextResponse.json(
      { error: "Unable to read request body" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (rawText.trim().length > 0) {
    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON body" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { error: "Request body must be a JSON object" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    nextInput = (body as Record<string, unknown>).next;
  }

  const nextValidation = validateHandoffNextPath(nextInput);
  if (!nextValidation.ok) {
    return NextResponse.json(
      { error: nextValidation.error },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const minted = shouldUseDatabaseHandoffStore()
    ? await mintDesktopHandoffTicketInDb(await getDb(), ownerConfig.secret, {
        next: nextValidation.next,
      })
    : mintDesktopHandoffTicket(ownerConfig.secret, { next: nextValidation.next });
  const trustedOrigin = resolveMatchedTrustedOrigin(request) ?? resolveTrustedAppBaseUrl(request.url);
  const oauthCallbackOrigin = resolveEffectiveOAuthCallbackOrigin(request.url);
  return NextResponse.json(
    {
      ticket: minted.ticket,
      handoffPath: minted.handoffPath,
      handoffUrl: `${trustedOrigin}${minted.handoffPath}`,
      oauthCallbackOrigin,
      next: minted.payload.next,
      expiresAt: new Date(minted.payload.exp * 1000).toISOString(),
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

export async function GET(request: Request): Promise<NextResponse> {
  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return NextResponse.json(
      { error: ownerConfig.error },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  if (isMultiInstanceCloudRuntime() && !process.env.DATABASE_URL?.trim()) {
    return NextResponse.json(
      { error: "Database is required for cloud desktop handoff" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const matchedOrigin = resolveMatchedTrustedOrigin(request);
  if (!matchedOrigin) {
    return NextResponse.json(
      { error: "Handoff must be redeemed on the configured application origin" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const reqUrl = new URL(request.url);
  const ticket = reqUrl.searchParams.get("ticket");
  const redeemed = shouldUseDatabaseHandoffStore()
    ? await redeemDesktopHandoffTicketInDb(await getDb(), ticket, ownerConfig.secret)
    : redeemDesktopHandoffTicket(ticket, ownerConfig.secret);
  if (!redeemed.ok) {
    return NextResponse.json(
      { error: "Invalid, expired, or already used handoff ticket" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const { token } = await signSessionToken(ownerConfig.secret);
  const redirectUrl = new URL(redeemed.payload.next, matchedOrigin);
  const response = NextResponse.redirect(redirectUrl, {
    status: 302,
    headers: NO_STORE_HEADERS,
  });
  attachSessionCookie(response, token, request);
  return response;
}

export async function HEAD(): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 405,
    headers: {
      Allow: "GET, POST",
      ...NO_STORE_HEADERS,
    },
  });
}
