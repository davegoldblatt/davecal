import { createHash, randomUUID } from "node:crypto";
import { ACCOUNT_COLOR_PALETTE, type AccountRecord } from "../../types/calendar";
import { acquireGlobalSeqLock, type DbClient } from "../db/client";
import { mapAccountRow } from "../db/queries";
import {
  decryptRefreshToken,
  encryptRefreshToken,
  getRequiredEnvelopeKey,
} from "../vault/crypto";

export const GOOGLE_CALENDAR_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];

export class MissingRefreshTokenError extends Error {
  constructor(message = "Google did not return a refresh token on initial account connection") {
    super(message);
    this.name = "MissingRefreshTokenError";
  }
}

export class OAuthExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthExchangeError";
  }
}

export interface GoogleTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export interface GoogleUserInfo {
  sub: string;
  email: string;
  name?: string;
}

export function getGoogleOAuthClientConfig(): { clientId: string; clientSecret: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured");
  }
  return { clientId, clientSecret };
}

export function computePkceChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
}

export function buildGoogleOAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  loginHint?: string;
  includeGrantedScopes?: boolean;
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_CALENDAR_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  if (params.includeGrantedScopes !== false) {
    url.searchParams.set("include_granted_scopes", "true");
  }
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", computePkceChallenge(params.codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  if (params.loginHint) {
    url.searchParams.set("login_hint", params.loginHint);
  }
  return url.toString();
}

export async function exchangeCodeForTokens(
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<GoogleTokenResponse> {
  const body = new URLSearchParams({
    code: params.code,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier,
  });

  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new OAuthExchangeError(
      data.error_description ?? data.error ?? `Google token exchange failed (${res.status})`,
    );
  }
  return data;
}

export async function fetchGoogleUserInfo(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleUserInfo> {
  const res = await fetchFn("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const data = (await res.json().catch(() => ({}))) as Partial<GoogleUserInfo> & {
    error?: string;
  };
  if (!res.ok || !data.sub || !data.email) {
    throw new OAuthExchangeError(
      data.error ?? `Failed to load Google user profile (${res.status})`,
    );
  }
  return {
    sub: data.sub,
    email: data.email.toLowerCase(),
    name: data.name ?? data.email,
  };
}

export function deriveDefaultShortLabel(
  email: string,
  displayName: string | undefined,
  usedLabels: Set<string>,
): string {
  const lowerEmail = email.toLowerCase();
  const domain = lowerEmail.split("@")[1] ?? "";
  let base: string;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    base = usedLabels.has("Personal") ? lowerEmail.split("@")[0] : "Personal";
  } else {
    const domainRoot = domain.split(".")[0] ?? "";
    base = domainRoot
      ? domainRoot.charAt(0).toUpperCase() + domainRoot.slice(1)
      : (displayName?.split(/\s+/)[0] ?? "Work");
  }
  const clean = base.trim().slice(0, 20) || "Calendar";
  return clean;
}

export function pickDistinctAccountColor(existingColors: string[]): string {
  const used = new Set(existingColors.map((c) => c.toUpperCase()));
  for (const candidate of ACCOUNT_COLOR_PALETTE) {
    if (!used.has(candidate.toUpperCase())) {
      return candidate;
    }
  }
  return ACCOUNT_COLOR_PALETTE[existingColors.length % ACCOUNT_COLOR_PALETTE.length];
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const accessTokenCache = new Map<string, CachedAccessToken>();
const inflightAccessTokenRefreshes = new Map<string, Promise<string>>();

export function clearCachedGoogleAccessToken(accountId: string): void {
  accessTokenCache.delete(accountId);
}

export async function upsertConnectedGoogleAccount(
  db: DbClient,
  params: {
    googleSub: string;
    email: string;
    displayName: string;
    refreshToken?: string | null;
    accessToken?: string;
    expiresInSeconds?: number;
    scope?: string;
    envelopeKey?: string;
  },
): Promise<{ account: AccountRecord; isNewAccount: boolean }> {
  const envelopeKey = params.envelopeKey ?? getRequiredEnvelopeKey();
  const normalizedEmail = params.email.toLowerCase();

  const result = await db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);

    const existingRes = await tx.query<{
      id: string;
      google_sub: string;
    }>(`SELECT id, google_sub FROM accounts WHERE google_sub = $1 OR email = $2 LIMIT 1`, [
      params.googleSub,
      normalizedEmail,
    ]);

    if (existingRes.rows.length > 0) {
      const existingId = existingRes.rows[0].id;
      const updatedAccountRes = await tx.query<{
        id: string;
        email: string;
        display_name: string;
        short_label: string;
        color_hex: string;
        enabled: boolean;
        last_synced_at: string | Date | null;
        sync_error: string | null;
        change_seq: string;
        created_at: string | Date;
        updated_at: string | Date;
      }>(
        `UPDATE accounts
         SET google_sub = $2,
             email = $3,
             display_name = $4,
             sync_error = NULL,
             change_seq = nextval('global_change_seq'),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, email, display_name, short_label, color_hex, enabled,
                   last_synced_at, sync_error, change_seq::text AS change_seq,
                   created_at, updated_at`,
        [existingId, params.googleSub, normalizedEmail, params.displayName],
      );

      if (params.refreshToken) {
        const encrypted = encryptRefreshToken(
          params.refreshToken,
          envelopeKey,
          params.googleSub,
        );
        await tx.query(
          `INSERT INTO account_credentials (account_id, encrypted_refresh_token, scope, key_version, token_version, updated_at)
           VALUES ($1, $2, $3, 1, 1, NOW())
           ON CONFLICT (account_id) DO UPDATE
           SET encrypted_refresh_token = EXCLUDED.encrypted_refresh_token,
               scope = CASE WHEN EXCLUDED.scope = '' THEN account_credentials.scope ELSE EXCLUDED.scope END,
               token_version = account_credentials.token_version + 1,
               updated_at = NOW()`,
          [existingId, encrypted, params.scope ?? ""],
        );
      } else {
        // Re-auth omitted refresh_token: keep existing encrypted credential and advance token_version
        // so any concurrent in-flight refresh cannot overwrite with an older token.
        const credCheck = await tx.query<{ account_id: string }>(
          `UPDATE account_credentials
           SET token_version = token_version + 1,
               scope = CASE WHEN $2 = '' THEN scope ELSE $2 END,
               updated_at = NOW()
           WHERE account_id = $1
           RETURNING account_id`,
          [existingId, params.scope ?? ""],
        );
        if (credCheck.rows.length === 0) {
          throw new MissingRefreshTokenError();
        }
      }

      return { account: mapAccountRow(updatedAccountRes.rows[0]), isNewAccount: false };
    }

    if (!params.refreshToken) {
      throw new MissingRefreshTokenError();
    }

    const existingAccounts = await tx.query<{ color_hex: string; short_label: string }>(
      `SELECT color_hex, short_label FROM accounts`,
    );
    const colorHex = pickDistinctAccountColor(existingAccounts.rows.map((r) => r.color_hex));
    const shortLabel = deriveDefaultShortLabel(
      normalizedEmail,
      params.displayName,
      new Set(existingAccounts.rows.map((r) => r.short_label)),
    );
    const accountId = randomUUID();

    const insertedRes = await tx.query<{
      id: string;
      email: string;
      display_name: string;
      short_label: string;
      color_hex: string;
      enabled: boolean;
      last_synced_at: string | Date | null;
      sync_error: string | null;
      change_seq: string;
      created_at: string | Date;
      updated_at: string | Date;
    }>(
      `INSERT INTO accounts (
         id, google_sub, email, display_name, short_label, color_hex, enabled, change_seq
       )
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, nextval('global_change_seq'))
       RETURNING id, email, display_name, short_label, color_hex, enabled,
                 last_synced_at, sync_error, change_seq::text AS change_seq,
                 created_at, updated_at`,
      [accountId, params.googleSub, normalizedEmail, params.displayName, shortLabel, colorHex],
    );

    const encrypted = encryptRefreshToken(params.refreshToken, envelopeKey, params.googleSub);
    await tx.query(
      `INSERT INTO account_credentials (account_id, encrypted_refresh_token, scope, key_version, token_version)
       VALUES ($1, $2, $3, 1, 1)`,
      [accountId, encrypted, params.scope ?? ""],
    );

    return { account: mapAccountRow(insertedRes.rows[0]), isNewAccount: true };
  });

  if (params.accessToken) {
    accessTokenCache.set(result.account.id, {
      accessToken: params.accessToken,
      expiresAtMs: Date.now() + (params.expiresInSeconds ?? 3600) * 1000,
    });
  } else {
    clearCachedGoogleAccessToken(result.account.id);
  }

  return result;
}

export async function verifyRetainedRefreshTokenForAccount(
  db: DbClient,
  params: {
    googleSub: string;
    email: string;
    clientId: string;
    clientSecret: string;
    envelopeKey?: string;
    fetchFn?: typeof fetch;
  },
): Promise<{ rotatedRefreshToken: string | null }> {
  const normalizedEmail = params.email.toLowerCase();
  const credRes = await db.query<{
    google_sub: string;
    encrypted_refresh_token: string;
  }>(
    `SELECT a.google_sub, c.encrypted_refresh_token
     FROM accounts a
     JOIN account_credentials c ON c.account_id = a.id
     WHERE a.google_sub = $1 OR a.email = $2
     LIMIT 1`,
    [params.googleSub, normalizedEmail],
  );
  if (credRes.rows.length === 0) {
    throw new MissingRefreshTokenError();
  }

  const row = credRes.rows[0];
  const envelopeKey = params.envelopeKey ?? getRequiredEnvelopeKey();
  const refreshToken = decryptRefreshToken(
    row.encrypted_refresh_token,
    envelopeKey,
    row.google_sub,
  );

  const fetchFn = params.fetchFn ?? fetch;
  const body = new URLSearchParams({
    client_id: params.clientId,
    client_secret: params.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  let res: Response;
  try {
    res = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    throw new OAuthExchangeError(
      "Temporarily unable to verify your Google account token with Google. Please retry connecting your account.",
    );
  }

  const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    const errCode = typeof data.error === "string" ? data.error.toLowerCase() : "";
    if (
      errCode === "invalid_grant" ||
      errCode === "invalid_client" ||
      errCode === "unauthorized_client"
    ) {
      throw new OAuthExchangeError(
        "Google did not return a new refresh token, and the stored refresh token is not valid for the active OAuth client. Revoke prior davecal access in your Google Account permissions and reconnect.",
      );
    }
    throw new OAuthExchangeError(
      `Google temporarily rejected token verification (${data.error_description ?? data.error ?? `HTTP ${res.status}`}). Please retry connecting your account.`,
    );
  }

  return {
    rotatedRefreshToken:
      data.refresh_token && data.refresh_token !== refreshToken ? data.refresh_token : null,
  };
}

export async function getValidGoogleAccessToken(
  db: DbClient,
  accountId: string,
  options?: {
    forceRefresh?: boolean;
    fetchFn?: typeof fetch;
    envelopeKey?: string;
    clientId?: string;
    clientSecret?: string;
  },
): Promise<string> {
  if (!options?.forceRefresh) {
    const cached = accessTokenCache.get(accountId);
    if (cached && cached.expiresAtMs - Date.now() > 60_000) {
      return cached.accessToken;
    }
  }

  const inflight = inflightAccessTokenRefreshes.get(accountId);
  if (inflight) {
    return inflight;
  }

  const refreshPromise = (async () => {
    const credRes = await db.query<{
      google_sub: string;
      encrypted_refresh_token: string;
      token_version: string;
    }>(
      `SELECT a.google_sub, c.encrypted_refresh_token, c.token_version::text AS token_version
       FROM accounts a
       JOIN account_credentials c ON c.account_id = a.id
       WHERE a.id = $1`,
      [accountId],
    );
    if (credRes.rows.length === 0) {
      throw new Error(`No Google credential found for account ${accountId}`);
    }

    const row = credRes.rows[0];
    const envelopeKey = options?.envelopeKey ?? getRequiredEnvelopeKey();
    const refreshToken = decryptRefreshToken(
      row.encrypted_refresh_token,
      envelopeKey,
      row.google_sub,
    );

    const clientCfg =
      options?.clientId && options?.clientSecret
        ? { clientId: options.clientId, clientSecret: options.clientSecret }
        : getGoogleOAuthClientConfig();

    const fetchFn = options?.fetchFn ?? fetch;
    const body = new URLSearchParams({
      client_id: clientCfg.clientId,
      client_secret: clientCfg.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });

    const res = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse & {
      error?: string;
      error_description?: string;
    };

    if (!res.ok || !data.access_token) {
      clearCachedGoogleAccessToken(accountId);
      throw new OAuthExchangeError(
        data.error_description ?? data.error ?? `Google token refresh failed (${res.status})`,
      );
    }

    if (data.refresh_token && data.refresh_token !== refreshToken) {
      const encryptedRotated = encryptRefreshToken(
        data.refresh_token,
        envelopeKey,
        row.google_sub,
      );
      // Conditional CAS update prevents an older in-flight refresh from overwriting a newer reconnect.
      await db.query(
        `UPDATE account_credentials
         SET encrypted_refresh_token = $2,
             token_version = token_version + 1,
             updated_at = NOW()
         WHERE account_id = $1 AND token_version = $3::bigint`,
        [accountId, encryptedRotated, row.token_version],
      );
    }

    accessTokenCache.set(accountId, {
      accessToken: data.access_token,
      expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
    });
    return data.access_token;
  })().finally(() => {
    inflightAccessTokenRefreshes.delete(accountId);
  });

  inflightAccessTokenRefreshes.set(accountId, refreshPromise);
  return refreshPromise;
}
