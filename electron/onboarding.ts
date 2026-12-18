import os from "node:os";
import path from "node:path";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export const ONBOARDING_EXTERNAL_URLS: Readonly<Record<string, string>> = Object.freeze({
  "google-cloud-console": "https://console.cloud.google.com/apis/credentials",
  "google-calendar-api": "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com",
});

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DEFAULT_HTTP_TIMEOUT_MS = 12_000;

export interface ValidatedUrl {
  url: string;
  origin: string;
  isLoopback: boolean;
}

export interface LocalOAuthValidationResult {
  ok: boolean;
  googleClientId?: string;
  googleClientSecret?: string;
  error?: string;
}

export interface CloudConnectValidationResult {
  ok: boolean;
  appUrl?: string;
  origin?: string;
  ownerSecret?: string;
  error?: string;
}

export interface StrictSessionAuthResult {
  ok: boolean;
  authenticated: boolean;
  mode: "cookie" | "bearer-fallback" | "failed";
  status: number;
  reason: string | null;
}

export interface OAuthLaunchUrlResult {
  ok: boolean;
  url?: string;
  usedHandoff?: boolean;
  status?: number;
  error?: string;
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function redactOnboardingSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let out = text;
  const unique = Array.from(
    new Set(
      secrets
        .filter((s): s is string => typeof s === "string" && s.length >= 4)
        .sort((a, b) => b.length - a.length),
    ),
  );
  for (const secret of unique) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export function validateOnboardingAppUrl(rawUrl: string): ValidatedUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Server URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid Server URL (for example, https://calendar.example.com).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Server URL must not include a username or password.");
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:") {
    // HTTPS allowed for all hosts.
  } else if (parsed.protocol === "http:" && loopback) {
    // HTTP allowed strictly for loopback.
  } else {
    throw new Error("Server URL must use https:// (http:// is allowed only for localhost).");
  }
  const normalizedPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return {
    url: `${parsed.origin}${normalizedPath}`,
    origin: parsed.origin,
    isLoopback: loopback,
  };
}

export function resolveExternalOnboardingUrl(key: unknown): string | null {
  if (typeof key !== "string") return null;
  return ONBOARDING_EXTERNAL_URLS[key] ?? null;
}

export function buildLocalRedirectUri(origin: string): string {
  const normalized = origin.trim().replace(/\/+$/, "");
  return `${normalized}/api/accounts/oauth/callback`;
}

export function formatDisplayDataDir(
  pgliteDir: string,
  homeDir: string = os.homedir(),
): string {
  const trimmed = pgliteDir.trim();
  if (!trimmed) return "";
  if (homeDir && trimmed.startsWith(`${homeDir}${path.sep}`)) {
    return `~/${trimmed.slice(homeDir.length + 1)}`;
  }
  if (homeDir && trimmed === homeDir) {
    return "~";
  }
  return trimmed;
}

function hasDisallowedSecretChars(value: string): boolean {
  return /[\s\r\n\0]/.test(value);
}

function looksLikePlaceholder(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return (
    lower.startsWith("your-") ||
    lower.startsWith("your_") ||
    lower.includes("placeholder") ||
    lower.includes("changeme") ||
    lower.includes("replace-me") ||
    lower.includes("replace_me") ||
    /^x{6,}$/.test(lower)
  );
}

export function validateLocalOAuthInput(input: {
  googleClientId?: unknown;
  googleClientSecret?: unknown;
  allowEmpty?: boolean;
}): LocalOAuthValidationResult {
  const clientId = typeof input.googleClientId === "string" ? input.googleClientId.trim() : "";
  const clientSecret =
    typeof input.googleClientSecret === "string" ? input.googleClientSecret.trim() : "";

  if (input.allowEmpty && clientId.length === 0 && clientSecret.length === 0) {
    return { ok: true, googleClientId: "", googleClientSecret: "" };
  }

  if (!clientId) {
    return { ok: false, error: "Enter your Google OAuth Client ID." };
  }
  if (hasDisallowedSecretChars(clientId) || clientId.length < 10 || looksLikePlaceholder(clientId)) {
    return { ok: false, error: "Google OAuth Client ID looks invalid or incomplete." };
  }
  if (!clientSecret) {
    return { ok: false, error: "Enter your Google OAuth Client Secret." };
  }
  if (
    hasDisallowedSecretChars(clientSecret) ||
    clientSecret.length < 8 ||
    looksLikePlaceholder(clientSecret)
  ) {
    return { ok: false, error: "Google OAuth Client Secret looks invalid or incomplete." };
  }

  return {
    ok: true,
    googleClientId: clientId,
    googleClientSecret: clientSecret,
  };
}

export function validateCloudConnectInput(input: {
  appUrl?: unknown;
  ownerSecret?: unknown;
}): CloudConnectValidationResult {
  if (typeof input.appUrl !== "string") {
    return { ok: false, error: "Server URL is required." };
  }
  let validated: ValidatedUrl;
  try {
    validated = validateOnboardingAppUrl(input.appUrl);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid Server URL.",
    };
  }

  const secret = typeof input.ownerSecret === "string" ? input.ownerSecret.trim() : "";
  if (secret.length < 20) {
    return { ok: false, error: "Owner Secret must be at least 20 characters." };
  }
  if (hasDisallowedSecretChars(secret) || looksLikePlaceholder(secret)) {
    return { ok: false, error: "Owner Secret contains invalid whitespace or placeholder text." };
  }

  return {
    ok: true,
    appUrl: validated.url,
    origin: validated.origin,
    ownerSecret: secret,
  };
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

async function parseJsonStrict(response: Response): Promise<Record<string, unknown> | null> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch {
    return null;
  }
  if (!rawText.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function makeTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

export async function strictExchangeOwnerSession(options: {
  appUrl: string;
  ownerSecret: string;
  fetchImpl: FetchLike;
  checkHealth?: boolean;
  timeoutMs?: number;
}): Promise<StrictSessionAuthResult> {
  let validated: ValidatedUrl;
  try {
    validated = validateOnboardingAppUrl(options.appUrl);
  } catch (err) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: 0,
      reason: err instanceof Error ? err.message : "Invalid Server URL.",
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const secrets = [options.ownerSecret];

  if (options.checkHealth) {
    let healthRes: Response;
    try {
      healthRes = await options.fetchImpl(`${validated.origin}/api/health`, {
        method: "GET",
        credentials: "omit",
        redirect: "manual",
        signal: makeTimeoutSignal(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: 0,
        reason: redactOnboardingSecrets(
          err instanceof Error ? `Unable to reach ${validated.origin}: ${err.message}` : "Unable to reach server.",
          secrets,
        ),
      };
    }

    if (isRedirectResponse(healthRes)) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: healthRes.status,
        reason: "Server redirected /api/health unexpectedly. Check the exact Server URL.",
      };
    }

    if (healthRes.status === 503) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: 503,
        reason: "Server health check reported database unavailable (HTTP 503).",
      };
    }

    if (healthRes.status !== 404) {
      if (!healthRes.ok) {
        return {
          ok: false,
          authenticated: false,
          mode: "failed",
          status: healthRes.status,
          reason: `Server health check failed with HTTP ${healthRes.status}.`,
        };
      }
      const healthPayload = await parseJsonStrict(healthRes);
      if (!healthPayload || healthPayload.ok !== true || healthPayload.db !== "ok") {
        return {
          ok: false,
          authenticated: false,
          mode: "failed",
          status: healthRes.status,
          reason: "Target URL did not return a valid davecal health response.",
        };
      }
    }
  }

  let loginRes: Response;
  try {
    loginRes = await options.fetchImpl(`${validated.origin}/api/auth/login`, {
      method: "POST",
      credentials: "include",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        origin: validated.origin,
      },
      body: JSON.stringify({ secret: options.ownerSecret }),
      signal: makeTimeoutSignal(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: 0,
      reason: redactOnboardingSecrets(
        err instanceof Error ? err.message : "Login request failed.",
        secrets,
      ),
    };
  }

  if (isRedirectResponse(loginRes)) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: loginRes.status,
      reason: "Login request attempted an unexpected redirect.",
    };
  }

  if (loginRes.status === 401 || loginRes.status === 403) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: loginRes.status,
      reason: "Owner secret was rejected by the server.",
    };
  }

  if (loginRes.status === 429) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: 429,
      reason: "Too many failed sign-in attempts. Wait a few minutes and try again.",
    };
  }

  if (loginRes.status === 404) {
    // Legacy server without /api/auth/login: prove it is a real davecal server via Bearer /api/bootstrap.
    let bootstrapRes: Response;
    try {
      bootstrapRes = await options.fetchImpl(`${validated.origin}/api/bootstrap`, {
        method: "GET",
        credentials: "include",
        redirect: "manual",
        headers: {
          authorization: `Bearer ${options.ownerSecret}`,
        },
        signal: makeTimeoutSignal(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: 0,
        reason: redactOnboardingSecrets(
          err instanceof Error ? err.message : "Legacy server verification failed.",
          secrets,
        ),
      };
    }

    if (isRedirectResponse(bootstrapRes)) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: bootstrapRes.status,
        reason: "Server attempted an unexpected redirect during verification.",
      };
    }
    if (bootstrapRes.status === 401 || bootstrapRes.status === 403) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: bootstrapRes.status,
        reason: "Owner secret was rejected by the server.",
      };
    }
    if (!bootstrapRes.ok) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: bootstrapRes.status,
        reason: "Target URL does not appear to be a valid davecal server.",
      };
    }
    const bootstrapPayload = await parseJsonStrict(bootstrapRes);
    const hasExpectedShape =
      bootstrapPayload !== null &&
      Array.isArray(bootstrapPayload.accounts) &&
      Array.isArray(bootstrapPayload.calendars) &&
      Array.isArray(bootstrapPayload.events) &&
      typeof bootstrapPayload.cursor === "string";
    if (!hasExpectedShape) {
      return {
        ok: false,
        authenticated: false,
        mode: "failed",
        status: bootstrapRes.status,
        reason: "Target URL did not return a valid davecal calendar payload.",
      };
    }

    return {
      ok: true,
      authenticated: false,
      mode: "bearer-fallback",
      status: bootstrapRes.status,
      reason: null,
    };
  }

  if (!loginRes.ok) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: loginRes.status,
      reason: `Login failed with HTTP ${loginRes.status}.`,
    };
  }

  const loginPayload = await parseJsonStrict(loginRes);
  if (!loginPayload || loginPayload.authenticated !== true) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: loginRes.status,
      reason: "Target URL did not return a valid davecal login response.",
    };
  }

  let verifyRes: Response;
  try {
    verifyRes = await options.fetchImpl(`${validated.origin}/api/auth/session`, {
      method: "GET",
      credentials: "include",
      redirect: "manual",
      signal: makeTimeoutSignal(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: 0,
      reason: redactOnboardingSecrets(
        err instanceof Error ? err.message : "Session verification failed.",
        secrets,
      ),
    };
  }

  if (isRedirectResponse(verifyRes)) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: verifyRes.status,
      reason: "Session verification attempted an unexpected redirect.",
    };
  }

  if (!verifyRes.ok) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: verifyRes.status,
      reason: `Session cookie verification failed with HTTP ${verifyRes.status}.`,
    };
  }

  const verifyPayload = await parseJsonStrict(verifyRes);
  if (
    !verifyPayload ||
    verifyPayload.authenticated !== true ||
    verifyPayload.authMethod !== "cookie"
  ) {
    return {
      ok: false,
      authenticated: false,
      mode: "failed",
      status: verifyRes.status,
      reason: "Target server did not confirm an authenticated cookie session.",
    };
  }

  return {
    ok: true,
    authenticated: true,
    mode: "cookie",
    status: verifyRes.status,
    reason: null,
  };
}

export async function probeCloudServer(options: {
  appUrl: string;
  ownerSecret: string;
  fetchImpl: FetchLike;
  timeoutMs?: number;
}): Promise<{ ok: boolean; mode?: "cookie" | "bearer-fallback"; error?: string }> {
  const inputCheck = validateCloudConnectInput({
    appUrl: options.appUrl,
    ownerSecret: options.ownerSecret,
  });
  if (!inputCheck.ok || !inputCheck.appUrl || !inputCheck.ownerSecret) {
    return { ok: false, error: inputCheck.error ?? "Invalid cloud configuration." };
  }

  const authRes = await strictExchangeOwnerSession({
    appUrl: inputCheck.appUrl,
    ownerSecret: inputCheck.ownerSecret,
    fetchImpl: options.fetchImpl,
    checkHealth: true,
    timeoutMs: options.timeoutMs,
  });

  if (!authRes.ok || authRes.mode === "failed") {
    return {
      ok: false,
      error: authRes.reason ?? "Could not verify connection to the server.",
    };
  }

  return { ok: true, mode: authRes.mode };
}

export async function resolveGoogleOAuthLaunchUrl(options: {
  origin: string;
  startPath?: string;
  ownerSecret?: string | null;
  fetchImpl: FetchLike;
  timeoutMs?: number;
}): Promise<OAuthLaunchUrlResult> {
  let validated: ValidatedUrl;
  try {
    validated = validateOnboardingAppUrl(options.origin);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid application origin.",
    };
  }

  const rawStartPath = options.startPath ?? "/api/accounts/oauth/start";
  if (
    typeof rawStartPath !== "string" ||
    !rawStartPath.startsWith("/") ||
    rawStartPath.startsWith("//") ||
    rawStartPath.includes("\\") ||
    /[\r\n\0]/.test(rawStartPath)
  ) {
    return { ok: false, error: "Invalid OAuth start path." };
  }

  let resolvedStart: URL;
  try {
    resolvedStart = new URL(rawStartPath, validated.origin);
  } catch {
    return { ok: false, error: "Invalid OAuth start path." };
  }

  if (
    resolvedStart.origin !== validated.origin ||
    resolvedStart.pathname !== "/api/accounts/oauth/start"
  ) {
    return { ok: false, error: "Invalid OAuth start path." };
  }

  const safeRelative = `${resolvedStart.pathname}${resolvedStart.search}`;
  const legacyFallbackUrl = `${validated.origin}/login?next=${encodeURIComponent(safeRelative)}`;
  const ownerSecret = typeof options.ownerSecret === "string" ? options.ownerSecret.trim() : "";

  if (!ownerSecret) {
    return { ok: true, url: legacyFallbackUrl, usedHandoff: false };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  let handoffRes: Response;
  try {
    handoffRes = await options.fetchImpl(`${validated.origin}/api/auth/desktop-handoff`, {
      method: "POST",
      credentials: "omit",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerSecret}`,
        origin: validated.origin,
      },
      body: JSON.stringify({ next: safeRelative }),
      signal: makeTimeoutSignal(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      error: redactOnboardingSecrets(
        err instanceof Error ? err.message : "Failed to prepare browser OAuth handoff.",
        [ownerSecret],
      ),
    };
  }

  if (isRedirectResponse(handoffRes)) {
    return {
      ok: false,
      status: handoffRes.status,
      error: "OAuth handoff endpoint attempted an unexpected redirect.",
    };
  }

  if (handoffRes.status === 404 || handoffRes.status === 405) {
    return {
      ok: true,
      url: legacyFallbackUrl,
      usedHandoff: false,
      status: handoffRes.status,
    };
  }

  if (handoffRes.status === 401 || handoffRes.status === 403) {
    return {
      ok: false,
      status: handoffRes.status,
      error: "Server rejected owner credentials for Google OAuth.",
    };
  }

  if (handoffRes.status === 429) {
    return {
      ok: false,
      status: 429,
      error: "Too many OAuth handoff requests. Wait a moment and try again.",
    };
  }

  if (!handoffRes.ok) {
    return {
      ok: false,
      status: handoffRes.status,
      error: `Server temporarily unavailable for Google OAuth (HTTP ${handoffRes.status}).`,
    };
  }

  const payload = await parseJsonStrict(handoffRes);
  const handoffPath = payload && typeof payload.handoffPath === "string" ? payload.handoffPath : "";
  if (
    !handoffPath.startsWith("/api/auth/desktop-handoff?") ||
    handoffPath.startsWith("//") ||
    handoffPath.includes("\\") ||
    /[\s\r\n\0]/.test(handoffPath)
  ) {
    return {
      ok: false,
      status: handoffRes.status,
      error: "Server returned an invalid OAuth handoff path.",
    };
  }

  let handoffUrl: URL;
  try {
    handoffUrl = new URL(handoffPath, validated.origin);
  } catch {
    return {
      ok: false,
      status: handoffRes.status,
      error: "Server returned an invalid OAuth handoff URL.",
    };
  }

  const ticket = handoffUrl.searchParams.get("ticket");
  if (
    handoffUrl.origin !== validated.origin ||
    handoffUrl.pathname !== "/api/auth/desktop-handoff" ||
    !ticket ||
    ticket.trim().length === 0
  ) {
    return {
      ok: false,
      status: handoffRes.status,
      error: "Server returned an invalid OAuth handoff URL.",
    };
  }

  return {
    ok: true,
    url: handoffUrl.toString(),
    usedHandoff: true,
    status: handoffRes.status,
  };
}
