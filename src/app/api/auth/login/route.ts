import { NextResponse } from "next/server";
import { z } from "zod";
import { getValidOwnerSecret } from "../../../../server/auth/config";
import { isTrustedBrowserOrigin } from "../../../../server/auth/origin";
import {
  beginLoginAttempt,
  resolveLoginClientKey,
} from "../../../../server/auth/rateLimit";
import { attachSessionCookie, sanitizeNextPath } from "../../../../server/auth/request";
import { signSessionToken, verifySecretConstantTime } from "../../../../server/auth/token";

const LoginBodySchema = z.object({
  secret: z.string().min(1),
  next: z.string().optional(),
});

export async function POST(request: Request): Promise<NextResponse> {
  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return NextResponse.json({ error: ownerConfig.error }, { status: 503 });
  }
  const ownerSecret = ownerConfig.secret;

  if (!isTrustedBrowserOrigin(request.headers.get("origin"), request.url, request.headers)) {
    return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  }

  let bodyRaw: unknown;
  try {
    bodyRaw = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = LoginBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return NextResponse.json({ error: "Secret is required" }, { status: 400 });
  }

  const ticket = beginLoginAttempt(resolveLoginClientKey(request));
  if (!ticket.allowed) {
    return NextResponse.json(
      { error: "Too many failed sign-in attempts. Please wait and try again." },
      {
        status: 429,
        headers: { "Retry-After": String(ticket.retryAfterSeconds) },
      },
    );
  }

  let valid = false;
  try {
    valid = await verifySecretConstantTime(parsed.data.secret, ownerSecret);
  } finally {
    ticket.complete(valid);
  }

  if (!valid) {
    return NextResponse.json({ error: "Invalid owner secret" }, { status: 401 });
  }

  const { token, payload } = await signSessionToken(ownerSecret);
  const nextPath = sanitizeNextPath(parsed.data.next);
  const response = NextResponse.json({
    authenticated: true,
    next: nextPath,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  });
  attachSessionCookie(response, token, request);
  return response;
}
