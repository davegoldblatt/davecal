import { NextResponse } from "next/server";
import { getValidOwnerSecret } from "../../../../../server/auth/config";
import { resolveTrustedAppBaseUrl } from "../../../../../server/auth/origin";
import { attachOAuthStateCookie, requireOwnerAuth } from "../../../../../server/auth/request";
import { randomTokenBase64Url, signOAuthStateToken } from "../../../../../server/auth/token";
import {
  buildGoogleOAuthUrl,
  getGoogleOAuthClientConfig,
} from "../../../../../server/google/oauth";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request, { requireBrowserCookie: true });
  if ("response" in guard) {
    return guard.response;
  }
  const session = guard.auth.session;
  if (!session) {
    return NextResponse.json({ error: "Browser session required" }, { status: 401 });
  }

  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return NextResponse.json({ error: ownerConfig.error }, { status: 503 });
  }
  const ownerSecret = ownerConfig.secret;

  let clientId: string;
  try {
    clientId = getGoogleOAuthClientConfig().clientId;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "OAuth client not configured" },
      { status: 503 },
    );
  }

  const url = new URL(request.url);
  const loginHint = url.searchParams.get("login_hint") ?? undefined;
  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI?.trim() ||
    `${resolveTrustedAppBaseUrl(request.url)}/api/accounts/oauth/callback`;

  const state = randomTokenBase64Url(24);
  const codeVerifier = randomTokenBase64Url(32);
  const signedCookie = await signOAuthStateToken(ownerSecret, {
    state,
    codeVerifier,
    sid: session.sid,
  });

  const googleUrl = buildGoogleOAuthUrl({
    clientId,
    redirectUri,
    state,
    codeVerifier,
    loginHint,
    includeGrantedScopes: process.env.DAVECAL_GOOGLE_OAUTH_CLIENT_TYPE !== "desktop",
  });

  const response = NextResponse.redirect(googleUrl);
  attachOAuthStateCookie(response, signedCookie, request);
  return response;
}
