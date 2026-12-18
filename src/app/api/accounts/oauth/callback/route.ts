import { NextResponse } from "next/server";
import { getValidOwnerSecret } from "../../../../../server/auth/config";
import { resolveTrustedAppBaseUrl } from "../../../../../server/auth/origin";
import { clearOAuthStateCookie, requireOwnerAuth } from "../../../../../server/auth/request";
import {
  OAUTH_STATE_COOKIE_NAME,
  readCookieFromHeader,
  verifyOAuthStateToken,
} from "../../../../../server/auth/token";
import { getDb } from "../../../../../server/db/client";
import {
  exchangeCodeForTokens,
  fetchGoogleUserInfo,
  getGoogleOAuthClientConfig,
  MissingRefreshTokenError,
  upsertConnectedGoogleAccount,
  verifyRetainedRefreshTokenForAccount,
} from "../../../../../server/google/oauth";
import { syncAccount } from "../../../../../server/sync/engine";
import { bestEffortBackupRefreshToken } from "../../../../../server/vault";

function jsonWithClearedOAuthCookie(
  request: Request,
  body: Record<string, unknown>,
  status: number,
): NextResponse {
  const res = NextResponse.json(body, { status });
  clearOAuthStateCookie(res, request);
  return res;
}

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request, { requireBrowserCookie: true });
  if ("response" in guard) {
    clearOAuthStateCookie(guard.response, request);
    return guard.response;
  }

  const session = guard.auth.session;
  const ownerConfig = getValidOwnerSecret();
  if (!ownerConfig.ok) {
    return jsonWithClearedOAuthCookie(request, { error: ownerConfig.error }, 503);
  }
  const ownerSecret = ownerConfig.secret;
  if (!session) {
    return jsonWithClearedOAuthCookie(request, { error: "Unauthorized" }, 401);
  }

  const reqUrl = new URL(request.url);
  const oauthError = reqUrl.searchParams.get("error");
  if (oauthError) {
    const redirectErr = NextResponse.redirect(
      `${resolveTrustedAppBaseUrl(request.url)}/?oauth_error=${encodeURIComponent(oauthError)}`,
    );
    clearOAuthStateCookie(redirectErr, request);
    return redirectErr;
  }

  const code = reqUrl.searchParams.get("code");
  const state = reqUrl.searchParams.get("state");
  const stateCookie = readCookieFromHeader(
    request.headers.get("cookie"),
    OAUTH_STATE_COOKIE_NAME,
  );
  const verifiedState = await verifyOAuthStateToken(
    stateCookie,
    ownerSecret,
    state,
    session.sid,
  );

  if (!code || !verifiedState) {
    return jsonWithClearedOAuthCookie(
      request,
      { error: "Invalid or expired OAuth state" },
      400,
    );
  }

  try {
    const { clientId, clientSecret } = getGoogleOAuthClientConfig();
    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI?.trim() ||
      `${resolveTrustedAppBaseUrl(request.url)}/api/accounts/oauth/callback`;

    const tokens = await exchangeCodeForTokens({
      code,
      codeVerifier: verifiedState.codeVerifier,
      redirectUri,
      clientId,
      clientSecret,
    });
    const profile = await fetchGoogleUserInfo(tokens.access_token);
    const db = await getDb();
    let effectiveRefreshToken = tokens.refresh_token ?? null;
    if (!effectiveRefreshToken) {
      // Validate any retained refresh token before committing account updates so a rejected
      // token from a previous OAuth client never clears sync_error or mutates token_version.
      const verified = await verifyRetainedRefreshTokenForAccount(db, {
        googleSub: profile.sub,
        email: profile.email,
        clientId,
        clientSecret,
      });
      if (verified.rotatedRefreshToken) {
        effectiveRefreshToken = verified.rotatedRefreshToken;
      }
    }

    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: profile.sub,
      email: profile.email,
      displayName: profile.name ?? profile.email,
      refreshToken: effectiveRefreshToken,
      accessToken: tokens.access_token,
      expiresInSeconds: tokens.expires_in,
      scope: tokens.scope,
    });

    if (effectiveRefreshToken) {
      await bestEffortBackupRefreshToken(profile.email, effectiveRefreshToken).catch(() => {});
    }

    await syncAccount(db, account.id).catch(() => {});

    const successRedirect = NextResponse.redirect(
      `${resolveTrustedAppBaseUrl(request.url)}/?connected=${encodeURIComponent(account.id)}`,
    );
    clearOAuthStateCookie(successRedirect, request);
    return successRedirect;
  } catch (err) {
    if (err instanceof MissingRefreshTokenError) {
      return jsonWithClearedOAuthCookie(
        request,
        { error: err.message, code: "missing_refresh_token" },
        400,
      );
    }
    return jsonWithClearedOAuthCookie(
      request,
      { error: err instanceof Error ? err.message : "OAuth callback failed" },
      500,
    );
  }
}
