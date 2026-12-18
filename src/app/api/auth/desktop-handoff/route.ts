import { NextResponse } from "next/server";
import { getValidOwnerSecret } from "../../../../server/auth/config";
import {
  mintDesktopHandoffTicket,
  redeemDesktopHandoffTicket,
  validateHandoffNextPath,
} from "../../../../server/auth/handoff";
import { resolveTrustedAppBaseUrl } from "../../../../server/auth/origin";
import { attachSessionCookie, requireOwnerAuth } from "../../../../server/auth/request";
import { signSessionToken } from "../../../../server/auth/token";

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

function isMultiInstanceCloudRuntime(): boolean {
  return process.env.VERCEL === "1";
}

export async function POST(request: Request): Promise<NextResponse> {
  if (isMultiInstanceCloudRuntime()) {
    return NextResponse.json(
      { error: "Desktop OAuth handoff is only available on single-process local servers" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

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

  const minted = mintDesktopHandoffTicket(ownerConfig.secret, { next: nextValidation.next });
  const trustedOrigin = resolveTrustedAppBaseUrl(request.url);
  return NextResponse.json(
    {
      ticket: minted.ticket,
      handoffPath: minted.handoffPath,
      handoffUrl: `${trustedOrigin}${minted.handoffPath}`,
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
  if (isMultiInstanceCloudRuntime()) {
    return NextResponse.json(
      { error: "Desktop OAuth handoff is only available on single-process local servers" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return NextResponse.json(
      { error: ownerConfig.error },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const trustedOrigin = resolveTrustedAppBaseUrl(request.url);
  const trustedHost = new URL(trustedOrigin).host.toLowerCase();
  const requestHost = resolveRequestHost(request);
  if (requestHost && requestHost !== trustedHost) {
    return NextResponse.json(
      { error: "Handoff must be redeemed on the configured application origin" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const reqUrl = new URL(request.url);
  const ticket = reqUrl.searchParams.get("ticket");
  const redeemed = redeemDesktopHandoffTicket(ticket, ownerConfig.secret);
  if (!redeemed.ok) {
    return NextResponse.json(
      { error: "Invalid, expired, or already used handoff ticket" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const { token } = await signSessionToken(ownerConfig.secret);
  const redirectUrl = new URL(redeemed.payload.next, trustedOrigin);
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
