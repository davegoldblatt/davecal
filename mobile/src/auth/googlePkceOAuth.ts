import type * as ExpoCrypto from "expo-crypto";
import type * as ExpoWebBrowser from "expo-web-browser";
import type { AccountRecord } from "@/types/calendar";
import type { LocalCalendarDatabase } from "../storage/localDatabase";
import { STANDALONE_NAMESPACE } from "../storage/migrations";
import type { KeychainVault } from "./keychainVault";

export const GOOGLE_IOS_CALENDAR_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

const REQUIRED_CALENDAR_READ_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const REQUIRED_CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const FULL_CALENDAR_SUPERSET_SCOPE = "https://www.googleapis.com/auth/calendar";

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const IOS_GOOGLE_CLIENT_ID_RE = /^([0-9]+-[A-Za-z0-9_-]+)\.apps\.googleusercontent\.com$/;

export type GoogleFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PkceCryptoAdapter {
  getRandomBytesAsync(byteCount: number): Promise<Uint8Array>;
  sha256Base64Async(input: string): Promise<string>;
  randomUUID(): string;
}

export interface AuthSessionResultLike {
  type: string;
  url?: string;
  error?: string;
}

export interface AuthSessionAdapter {
  openAuthSessionAsync(authUrl: string, redirectUri: string): Promise<AuthSessionResultLike>;
}

export interface ValidatedIosGoogleClientConfig {
  clientId: string;
  clientIdPrefix: string;
  callbackScheme: string;
  redirectUri: string;
}

export interface GooglePkceTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export interface GoogleOpenIdUserInfo {
  sub: string;
  email: string;
  name: string;
}

export class OAuthCancelledError extends Error {
  constructor(message = "Google sign-in was cancelled.") {
    super(message);
    this.name = "OAuthCancelledError";
  }
}

export class MissingRefreshTokenError extends Error {
  constructor(
    message = "Google did not return a refresh token. Revoke prior app access at myaccount.google.com/permissions and reconnect.",
  ) {
    super(message);
    this.name = "MissingRefreshTokenError";
  }
}

export class GoogleOAuthError extends Error {
  constructor(
    message: string,
    readonly oauthCode?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GoogleOAuthError";
  }
}

export function createDefaultExpoCryptoAdapter(): PkceCryptoAdapter {
  const mod = require("expo-crypto") as typeof ExpoCrypto;
  return {
    getRandomBytesAsync(byteCount: number): Promise<Uint8Array> {
      return mod.getRandomBytesAsync(byteCount);
    },
    sha256Base64Async(input: string): Promise<string> {
      return mod.digestStringAsync(mod.CryptoDigestAlgorithm.SHA256, input, {
        encoding: mod.CryptoEncoding.BASE64,
      });
    },
    randomUUID(): string {
      return mod.randomUUID();
    },
  };
}

export function createDefaultExpoAuthSessionAdapter(): AuthSessionAdapter {
  const mod = require("expo-web-browser") as typeof ExpoWebBrowser;
  return {
    async openAuthSessionAsync(
      authUrl: string,
      redirectUri: string,
    ): Promise<AuthSessionResultLike> {
      const res = await mod.openAuthSessionAsync(authUrl, redirectUri);
      return res as AuthSessionResultLike;
    },
  };
}

function getDefaultFetch(): GoogleFetchLike {
  if (typeof (globalThis as { __DEV__?: unknown }).__DEV__ === "boolean") {
    try {
      const expoFetch = require("expo/fetch") as { fetch?: GoogleFetchLike };
      if (typeof expoFetch.fetch === "function") {
        return expoFetch.fetch;
      }
    } catch {
      // Fall back to ambient fetch.
    }
  }
  return fetch;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const triplet = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += BASE64URL_ALPHABET[(triplet >>> 18) & 0x3f];
    out += BASE64URL_ALPHABET[(triplet >>> 12) & 0x3f];
    out += BASE64URL_ALPHABET[(triplet >>> 6) & 0x3f];
    out += BASE64URL_ALPHABET[triplet & 0x3f];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const v = bytes[i];
    out += BASE64URL_ALPHABET[(v >>> 2) & 0x3f];
    out += BASE64URL_ALPHABET[(v << 4) & 0x3f];
  } else if (rem === 2) {
    const v = (bytes[i] << 8) | bytes[i + 1];
    out += BASE64URL_ALPHABET[(v >>> 10) & 0x3f];
    out += BASE64URL_ALPHABET[(v >>> 4) & 0x3f];
    out += BASE64URL_ALPHABET[(v << 2) & 0x3f];
  }
  return out;
}

export function base64ToBase64Url(paddedBase64: string): string {
  return paddedBase64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function computePkceS256Challenge(
  codeVerifier: string,
  cryptoAdapter: Pick<PkceCryptoAdapter, "sha256Base64Async">,
): Promise<string> {
  const b64 = await cryptoAdapter.sha256Base64Async(codeVerifier);
  return base64ToBase64Url(b64);
}

export function resolveBundledIosGoogleClientId(): string | null {
  const raw = process.env.EXPO_PUBLIC_BUNDLED_IOS_GOOGLE_CLIENT_ID;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const check = validateIosGoogleClientId(trimmed);
  return check.ok ? check.config.clientId : null;
}

export function validateIosGoogleClientId(
  rawInput: unknown,
): { ok: true; config: ValidatedIosGoogleClientConfig } | { ok: false; error: string } {
  if (typeof rawInput !== "string") {
    return { ok: false, error: "Enter a Google iOS OAuth Client ID." };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a Google iOS OAuth Client ID." };
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    return { ok: false, error: "Google iOS Client ID must not contain whitespace." };
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("placeholder") ||
    lower.startsWith("your-") ||
    lower.startsWith("your_") ||
    lower.startsWith("<")
  ) {
    return { ok: false, error: "Replace placeholder text with your Google iOS Client ID." };
  }

  const match = IOS_GOOGLE_CLIENT_ID_RE.exec(trimmed);
  if (!match || match[1].length < 8) {
    return {
      ok: false,
      error:
        "Google iOS Client ID must match <project-id>.apps.googleusercontent.com (create an iOS OAuth client, not a Web/Desktop client with a client_secret).",
    };
  }

  const clientIdPrefix = match[1];
  const callbackScheme = `com.googleusercontent.apps.${clientIdPrefix}`;
  const redirectUri = `${callbackScheme}:/oauthredirect`;

  return {
    ok: true,
    config: {
      clientId: trimmed,
      clientIdPrefix,
      callbackScheme,
      redirectUri,
    },
  };
}

export function resolveEffectiveIosGoogleClient(params: {
  overrideClientId?: string | null;
  savedClientId?: string | null;
  bundledClientId?: string | null;
  useBundledClient?: boolean;
}):
  | {
      ok: true;
      source: "override" | "saved" | "bundled";
      config: ValidatedIosGoogleClientConfig;
    }
  | { ok: false; error: string } {
  const resolvedBundled =
    params.bundledClientId !== undefined
      ? params.bundledClientId
      : resolveBundledIosGoogleClientId();

  if (params.useBundledClient) {
    if (typeof resolvedBundled === "string" && resolvedBundled.trim().length > 0) {
      const checked = validateIosGoogleClientId(resolvedBundled);
      if (!checked.ok) {
        return checked;
      }
      return {
        ok: true,
        source: "bundled",
        config: checked.config,
      };
    }
    return {
      ok: false,
      error: "No bundled Google iOS Client ID is configured in this build.",
    };
  }

  const candidates: Array<{
    source: "override" | "saved" | "bundled";
    value: string | null | undefined;
  }> = [
    { source: "override", value: params.overrideClientId },
    { source: "saved", value: params.savedClientId },
    {
      source: "bundled",
      value: resolvedBundled,
    },
  ];

  for (const candidate of candidates) {
    if (typeof candidate.value === "string" && candidate.value.trim().length > 0) {
      const checked = validateIosGoogleClientId(candidate.value);
      if (!checked.ok) {
        return checked;
      }
      return {
        ok: true,
        source: candidate.source,
        config: checked.config,
      };
    }
  }

  return {
    ok: false,
    error: "Enter your Google iOS OAuth Client ID to connect on-device.",
  };
}

export function buildGooglePkceAuthUrl(params: {
  clientConfig: ValidatedIosGoogleClientConfig;
  state: string;
  codeChallenge: string;
  loginHint?: string;
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", params.clientConfig.clientId);
  url.searchParams.set("redirect_uri", params.clientConfig.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_IOS_CALENDAR_SCOPES.join(" "));
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  if (params.loginHint && params.loginHint.trim().length > 0) {
    url.searchParams.set("login_hint", params.loginHint.trim());
  }
  return url.toString();
}

export function parseAndVerifyGoogleOAuthCallback(params: {
  callbackUrl: string;
  expectedRedirectUri: string;
  expectedState: string;
}): { code: string } {
  const raw = params.callbackUrl;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new GoogleOAuthError("Google OAuth callback URL was empty.");
  }
  if (raw.includes("#")) {
    throw new GoogleOAuthError("Google OAuth callback URL contained an unexpected fragment.");
  }

  const queryIndex = raw.indexOf("?");
  const rawBaseBeforeQuery = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  if (rawBaseBeforeQuery !== params.expectedRedirectUri) {
    throw new GoogleOAuthError(
      `OAuth callback URI mismatch: expected "${params.expectedRedirectUri}".`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new GoogleOAuthError("Malformed OAuth callback URL.");
  }
  if (parsed.host !== "" || parsed.pathname !== "/oauthredirect") {
    throw new GoogleOAuthError("OAuth callback URL contained an unexpected authority or path.");
  }

  const stateValues = parsed.searchParams.getAll("state");
  if (stateValues.length !== 1 || stateValues[0] !== params.expectedState) {
    throw new GoogleOAuthError("OAuth state mismatch; authorization response was rejected.");
  }

  const oauthError = parsed.searchParams.get("error");
  if (oauthError) {
    const desc = parsed.searchParams.get("error_description");
    if (oauthError === "access_denied") {
      throw new OAuthCancelledError(desc || "Google Calendar authorization was denied.");
    }
    throw new GoogleOAuthError(
      desc ? `Google OAuth error (${oauthError}): ${desc}` : `Google OAuth error: ${oauthError}`,
      oauthError,
    );
  }

  const codeValues = parsed.searchParams.getAll("code");
  if (codeValues.length !== 1 || !codeValues[0] || codeValues[0].trim().length === 0) {
    throw new GoogleOAuthError("Google OAuth callback did not include a single authorization code.");
  }

  return { code: codeValues[0] };
}

export function verifyGrantedCalendarScopes(scopeString: string | undefined): void {
  if (!scopeString || typeof scopeString !== "string") {
    throw new GoogleOAuthError(
      "Google token response omitted granted scopes; Calendar access could not be verified.",
      "insufficient_scope",
    );
  }
  const granted = new Set(
    scopeString
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const hasFullCalendar = granted.has(FULL_CALENDAR_SUPERSET_SCOPE);
  const hasReadAndWrite =
    granted.has(REQUIRED_CALENDAR_READ_SCOPE) && granted.has(REQUIRED_CALENDAR_EVENTS_SCOPE);

  if (!hasFullCalendar && !hasReadAndWrite) {
    throw new GoogleOAuthError(
      "Google Calendar permissions were not granted. Reconnect and keep Calendar read and event permissions checked.",
      "insufficient_scope",
    );
  }
}

export function formatGoogleOAuthGuidance(
  error: unknown,
  appBundleIdentifier = "com.example.davecal.ios",
): string {
  if (error instanceof OAuthCancelledError || error instanceof MissingRefreshTokenError) {
    return error.message;
  }
  if (error instanceof GoogleOAuthError) {
    const code = (error.oauthCode ?? "").toLowerCase();
    if (code === "invalid_grant") {
      return "Google rejected or expired this token (invalid_grant). If your Google Cloud OAuth Consent Screen is in 'Testing' status, Google expires refresh tokens after 7 days — publish the consent screen to 'In production' or tap Reconnect.";
    }
    if (code === "invalid_client" || code === "unauthorized_client") {
      return `Google rejected the iOS Client ID (${code}). Ensure you created an iOS OAuth Client ID (not Web or Desktop) with Bundle ID "${appBundleIdentifier}".`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : "Google authentication failed.";
}

export async function exchangeAuthorizationCodePkce(params: {
  code: string;
  codeVerifier: string;
  clientConfig: ValidatedIosGoogleClientConfig;
  fetchImpl?: GoogleFetchLike;
}): Promise<GooglePkceTokenResponse> {
  const fetchFn = params.fetchImpl ?? getDefaultFetch();
  // Strictly public iOS PKCE exchange: never include client_secret.
  const body = new URLSearchParams({
    code: params.code,
    client_id: params.clientConfig.clientId,
    redirect_uri: params.clientConfig.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier,
  });

  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<GooglePkceTokenResponse> & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw new GoogleOAuthError(
      data.error_description ?? data.error ?? `Google PKCE token exchange failed (HTTP ${res.status}).`,
      data.error,
      res.status,
    );
  }
  return data as GooglePkceTokenResponse;
}

export async function refreshGoogleAccessTokenPkce(params: {
  clientId: string;
  refreshToken: string;
  fetchImpl?: GoogleFetchLike;
}): Promise<GooglePkceTokenResponse> {
  const fetchFn = params.fetchImpl ?? getDefaultFetch();
  // Strictly public iOS PKCE refresh: never include client_secret.
  const body = new URLSearchParams({
    client_id: params.clientId,
    refresh_token: params.refreshToken,
    grant_type: "refresh_token",
  });

  const res = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<GooglePkceTokenResponse> & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw new GoogleOAuthError(
      data.error_description ?? data.error ?? `Google token refresh failed (HTTP ${res.status}).`,
      data.error,
      res.status,
    );
  }
  return data as GooglePkceTokenResponse;
}

export async function fetchGoogleOpenIdProfile(
  accessToken: string,
  fetchImpl?: GoogleFetchLike,
): Promise<GoogleOpenIdUserInfo> {
  const fetchFn = fetchImpl ?? getDefaultFetch();
  const res = await fetchFn("https://openidconnect.googleapis.com/v1/userinfo", {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const data = (await res.json().catch(() => ({}))) as {
    sub?: unknown;
    email?: unknown;
    name?: unknown;
    error?: unknown;
  };
  if (
    !res.ok ||
    typeof data.sub !== "string" ||
    !data.sub.trim() ||
    typeof data.email !== "string" ||
    !data.email.trim()
  ) {
    throw new GoogleOAuthError(
      typeof data.error === "string"
        ? data.error
        : `Failed loading Google OpenID user profile (HTTP ${res.status}).`,
      undefined,
      res.status,
    );
  }
  const email = data.email.trim().toLowerCase();
  return {
    sub: data.sub.trim(),
    email,
    name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : email,
  };
}

interface CachedGoogleAccessToken {
  accessToken: string;
  expiresAtMs: number;
  tokenVersion: number;
  epoch: number;
}

export class GoogleTokenManager {
  private readonly cache = new Map<string, CachedGoogleAccessToken>();
  private readonly epochs = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<string | null>>();

  constructor(
    private readonly vault: KeychainVault,
    private readonly options?: {
      fetchImpl?: GoogleFetchLike;
      nowMs?: () => number;
    },
  ) {}

  private nowMs(): number {
    return this.options?.nowMs ? this.options.nowMs() : Date.now();
  }

  private keyFor(namespace: string, accountId: string): string {
    return `${namespace}::${accountId}`;
  }

  private getEpoch(cacheKey: string): number {
    return this.epochs.get(cacheKey) ?? 0;
  }

  private bumpEpoch(cacheKey: string): number {
    const next = this.getEpoch(cacheKey) + 1;
    this.epochs.set(cacheKey, next);
    this.cache.delete(cacheKey);
    this.inflight.delete(cacheKey);
    const prefix = `${cacheKey}::`;
    for (const k of this.inflight.keys()) {
      if (k.startsWith(prefix)) {
        this.inflight.delete(k);
      }
    }
    return next;
  }

  invalidateAccount(namespace: string, accountId: string): void {
    this.bumpEpoch(this.keyFor(namespace, accountId));
  }

  invalidateNamespace(namespace: string): void {
    const prefix = `${namespace}::`;
    const accountKeys = new Set<string>();
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) accountKeys.add(key);
    }
    for (const key of this.epochs.keys()) {
      if (key.startsWith(prefix)) accountKeys.add(key);
    }
    for (const inflightKey of this.inflight.keys()) {
      if (inflightKey.startsWith(prefix)) {
        accountKeys.add(inflightKey.replace(/::\d+$/, ""));
      }
    }
    for (const key of accountKeys) {
      this.bumpEpoch(key);
    }
  }

  seedAccessToken(params: {
    namespace: string;
    accountId: string;
    accessToken: string;
    expiresInSeconds?: number;
    tokenVersion: number;
  }): void {
    const cacheKey = this.keyFor(params.namespace, params.accountId);
    const nextEpoch = this.bumpEpoch(cacheKey);
    this.cache.set(cacheKey, {
      accessToken: params.accessToken,
      expiresAtMs: this.nowMs() + (params.expiresInSeconds ?? 3600) * 1000,
      tokenVersion: params.tokenVersion,
      epoch: nextEpoch,
    });
  }

  async getValidAccessToken(params: {
    namespace?: string;
    accountId: string;
    forceRefresh?: boolean;
    rejectedAccessToken?: string;
    fetchImpl?: GoogleFetchLike;
  }): Promise<string> {
    const namespace = params.namespace ?? STANDALONE_NAMESPACE;
    const cacheKey = this.keyFor(namespace, params.accountId);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const startEpoch = this.getEpoch(cacheKey);
      const cached = this.cache.get(cacheKey);
      const cachedIsFresh =
        cached !== undefined &&
        cached.epoch === startEpoch &&
        cached.expiresAtMs - this.nowMs() > 60_000;

      if (attempt === 0 && params.rejectedAccessToken) {
        // Coalesce concurrent 401s: if another request already rotated away from the rejected token, reuse it!
        if (cachedIsFresh && cached.accessToken !== params.rejectedAccessToken) {
          return cached.accessToken;
        }
        if (cached && cached.accessToken === params.rejectedAccessToken) {
          this.cache.delete(cacheKey);
        }
      } else if (!(attempt === 0 && params.forceRefresh)) {
        if (cachedIsFresh) {
          return cached.accessToken;
        }
      }

      const inflightKey = `${cacheKey}::${startEpoch}`;
      const existingInflight = this.inflight.get(inflightKey);
      if (existingInflight) {
        const result = await existingInflight;
        if (result !== null) {
          return result;
        }
        continue;
      }

      const refreshTask: Promise<string | null> = (async () => {
        const snapshot = await this.vault.getGoogleCredential(namespace, params.accountId);
        if (!snapshot) {
          throw new GoogleOAuthError(
            `No stored Google credential found for account ${params.accountId}.`,
            "missing_credential",
          );
        }

        const startVersion = snapshot.tokenVersion;
        let refreshed: GooglePkceTokenResponse;
        try {
          refreshed = await refreshGoogleAccessTokenPkce({
            clientId: snapshot.oauthClientId,
            refreshToken: snapshot.refreshToken,
            fetchImpl: params.fetchImpl ?? this.options?.fetchImpl,
          });
        } catch (err) {
          const liveAfterErr = await this.vault.getGoogleCredential(namespace, params.accountId);
          if (
            this.getEpoch(cacheKey) === startEpoch &&
            liveAfterErr &&
            liveAfterErr.tokenVersion === startVersion
          ) {
            this.cache.delete(cacheKey);
          }
          throw err;
        }

        // Serialize commit against interactive reconnects / rotations and re-check generation before publishing.
        const commitOutcome = await this.vault.withAccountLock(
          namespace,
          params.accountId,
          async () => {
            const currentEpoch = this.getEpoch(cacheKey);
            if (currentEpoch !== startEpoch) {
              const newerCached = this.cache.get(cacheKey);
              if (
                newerCached &&
                newerCached.epoch === currentEpoch &&
                newerCached.expiresAtMs - this.nowMs() > 60_000
              ) {
                return { status: "use_newer_cached" as const, token: newerCached.accessToken };
              }
              return { status: "retry" as const };
            }

            return { status: "proceed" as const };
          },
        );

        if (commitOutcome.status === "use_newer_cached") {
          return commitOutcome.token;
        }
        if (commitOutcome.status === "retry") {
          const liveCred = await this.vault.getGoogleCredential(namespace, params.accountId);
          if (!liveCred) {
            throw new GoogleOAuthError(
              "Google credential was removed or connection changed during refresh.",
              "superseded",
            );
          }
          return null;
        }

        let finalVersion = startVersion;
        if (refreshed.refresh_token && refreshed.refresh_token !== snapshot.refreshToken) {
          const cas = await this.vault.rotateGoogleRefreshTokenCas({
            namespace,
            accountId: params.accountId,
            expectedTokenVersion: startVersion,
            newRefreshToken: refreshed.refresh_token,
            scope: refreshed.scope,
          });
          if (!cas.credential) {
            throw new GoogleOAuthError(
              "Google credential was removed during token rotation.",
              "superseded",
            );
          }
          if (!cas.rotated && cas.credential.tokenVersion !== startVersion) {
            // Concurrent reconnect bumped tokenVersion; signal outer loop to retry after detaching inflightKey.
            return null;
          }
          finalVersion = cas.credential.tokenVersion;
        } else {
          const liveCheck = await this.vault.getGoogleCredential(namespace, params.accountId);
          if (!liveCheck) {
            throw new GoogleOAuthError(
              "Google credential was removed during token refresh.",
              "superseded",
            );
          }
          if (liveCheck.tokenVersion !== startVersion) {
            return null;
          }
        }

        if (this.getEpoch(cacheKey) === startEpoch) {
          this.cache.set(cacheKey, {
            accessToken: refreshed.access_token,
            expiresAtMs: this.nowMs() + (refreshed.expires_in ?? 3600) * 1000,
            tokenVersion: finalVersion,
            epoch: startEpoch,
          });
          return refreshed.access_token;
        }

        const newerCached = this.cache.get(cacheKey);
        if (
          newerCached &&
          newerCached.epoch === this.getEpoch(cacheKey) &&
          newerCached.expiresAtMs - this.nowMs() > 60_000
        ) {
          return newerCached.accessToken;
        }
        const liveAfterEpochBump = await this.vault.getGoogleCredential(
          namespace,
          params.accountId,
        );
        if (!liveAfterEpochBump) {
          throw new GoogleOAuthError(
            "Token refresh superseded by connection switch.",
            "superseded",
          );
        }
        return null;
      })().finally(() => {
        if (this.inflight.get(inflightKey) === refreshTask) {
          this.inflight.delete(inflightKey);
        }
      });

      this.inflight.set(inflightKey, refreshTask);
      const tokenOrRetry = await refreshTask;
      if (tokenOrRetry !== null) {
        return tokenOrRetry;
      }
    }

    throw new GoogleOAuthError(
      "Token refresh superseded by concurrent credential updates.",
      "superseded",
    );
  }
}

export interface ConnectStandaloneGoogleAccountResult {
  account: AccountRecord;
  isNewAccount: boolean;
  oauthClientId: string;
  tokenVersion: number;
}

export async function connectStandaloneGoogleAccount(params: {
  db: LocalCalendarDatabase;
  vault: KeychainVault;
  tokenManager: GoogleTokenManager;
  clientConfig: ValidatedIosGoogleClientConfig;
  namespace?: string;
  loginHint?: string;
  expectedAccountId?: string;
  cryptoAdapter?: PkceCryptoAdapter;
  authSessionAdapter?: AuthSessionAdapter;
  fetchImpl?: GoogleFetchLike;
  isCancelled?: () => boolean;
}): Promise<ConnectStandaloneGoogleAccountResult> {
  const namespace = params.namespace ?? STANDALONE_NAMESPACE;
  const cryptoAdapter = params.cryptoAdapter ?? createDefaultExpoCryptoAdapter();
  const authSession = params.authSessionAdapter ?? createDefaultExpoAuthSessionAdapter();
  const fetchFn = params.fetchImpl ?? getDefaultFetch();

  // Independent 256-bit CSPRNG state and PKCE verifier values.
  const [stateBytes, verifierBytes] = await Promise.all([
    cryptoAdapter.getRandomBytesAsync(32),
    cryptoAdapter.getRandomBytesAsync(32),
  ]);
  const state = bytesToBase64Url(stateBytes);
  const codeVerifier = bytesToBase64Url(verifierBytes);
  const codeChallenge = await computePkceS256Challenge(codeVerifier, cryptoAdapter);

  const authUrl = buildGooglePkceAuthUrl({
    clientConfig: params.clientConfig,
    state,
    codeChallenge,
    loginHint: params.loginHint,
  });

  const sessionResult = await authSession.openAuthSessionAsync(
    authUrl,
    params.clientConfig.redirectUri,
  );
  if (params.isCancelled?.()) {
    throw new OAuthCancelledError("Connection switch was cancelled before committing Google sign-in.");
  }
  if (sessionResult.type === "cancel" || sessionResult.type === "dismiss") {
    throw new OAuthCancelledError();
  }
  if (sessionResult.type !== "success" || typeof sessionResult.url !== "string") {
    throw new GoogleOAuthError(
      sessionResult.error || "Google authentication session did not complete.",
    );
  }

  const { code } = parseAndVerifyGoogleOAuthCallback({
    callbackUrl: sessionResult.url,
    expectedRedirectUri: params.clientConfig.redirectUri,
    expectedState: state,
  });

  const tokens = await exchangeAuthorizationCodePkce({
    code,
    codeVerifier,
    clientConfig: params.clientConfig,
    fetchImpl: fetchFn,
  });
  verifyGrantedCalendarScopes(tokens.scope);

  const profile = await fetchGoogleOpenIdProfile(tokens.access_token, fetchFn);
  if (params.isCancelled?.()) {
    throw new OAuthCancelledError("Connection switch was cancelled before saving Google account.");
  }

  // Durable account lookup strictly by (provider = 'google', provider_sub = sub), never email alone.
  const existingAccount = await params.db.findAccountByProviderSub("google", profile.sub);
  if (
    params.expectedAccountId &&
    (!existingAccount || existingAccount.id !== params.expectedAccountId)
  ) {
    throw new GoogleOAuthError(
      `Signed into ${profile.email}, which does not match the account being reconnected. Please select the matching Google account.`,
      "account_mismatch",
    );
  }
  let effectiveRefreshToken = tokens.refresh_token ?? null;
  let verifiedAccessToken = tokens.access_token;
  let verifiedExpiresIn = tokens.expires_in;

  if (!effectiveRefreshToken) {
    if (!existingAccount) {
      throw new MissingRefreshTokenError();
    }
    const retainedCred = await params.vault.getGoogleCredential(namespace, existingAccount.id);
    if (!retainedCred) {
      throw new MissingRefreshTokenError();
    }

    // Prove the retained refresh token works with the active iOS Client ID BEFORE mutating SQLite or Keychain.
    let verifiedRefresh: GooglePkceTokenResponse;
    try {
      verifiedRefresh = await refreshGoogleAccessTokenPkce({
        clientId: params.clientConfig.clientId,
        refreshToken: retainedCred.refreshToken,
        fetchImpl: fetchFn,
      });
    } catch (err) {
      if (err instanceof GoogleOAuthError) {
        const errCode = (err.oauthCode ?? "").toLowerCase();
        if (
          errCode === "invalid_grant" ||
          errCode === "invalid_client" ||
          errCode === "unauthorized_client"
        ) {
          throw new GoogleOAuthError(
            "Google did not return a new refresh token, and the stored token was rejected for this iOS Client ID. Revoke prior app access at myaccount.google.com/permissions and reconnect.",
            errCode,
            err.status,
          );
        }
      }
      throw err;
    }

    effectiveRefreshToken = verifiedRefresh.refresh_token ?? retainedCred.refreshToken;
    verifiedAccessToken = verifiedRefresh.access_token;
    verifiedExpiresIn = verifiedRefresh.expires_in ?? tokens.expires_in;
  }

  const { account, isNewAccount } = await params.db.upsertStandaloneAccount({
    provider: "google",
    providerSub: profile.sub,
    email: profile.email,
    displayName: profile.name,
    generateId: () => cryptoAdapter.randomUUID(),
  });

  let savedCredential;
  try {
    savedCredential = await params.vault.saveGoogleCredential({
      namespace,
      accountId: account.id,
      providerSub: profile.sub,
      oauthClientId: params.clientConfig.clientId,
      refreshToken: effectiveRefreshToken,
      scope: tokens.scope,
    });
  } catch (err) {
    if (isNewAccount) {
      await params.db.deleteStandaloneAccount(account.id).catch(() => {});
    }
    throw err;
  }

  params.tokenManager.seedAccessToken({
    namespace,
    accountId: account.id,
    accessToken: verifiedAccessToken,
    expiresInSeconds: verifiedExpiresIn,
    tokenVersion: savedCredential.tokenVersion,
  });

  return {
    account,
    isNewAccount,
    oauthClientId: params.clientConfig.clientId,
    tokenVersion: savedCredential.tokenVersion,
  };
}
