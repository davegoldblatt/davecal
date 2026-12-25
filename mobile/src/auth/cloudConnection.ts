import type * as ExpoWebBrowser from "expo-web-browser";
import { compareChangeSeq } from "@/client/cache/seq";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  PatchAccountRequest,
  SubCalendarRecord,
} from "@/types/calendar";
import { WritebackError, type WritebackHttpStatus } from "../engine/errors";

const DEFAULT_CLOUD_TIMEOUT_MS = 12_000;
const MIN_OWNER_SECRET_LENGTH = 20;

export type CloudRequestInit = RequestInit & {
  redirect?: "follow" | "error" | "manual";
};

export type CloudFetchLike = (input: string, init?: CloudRequestInit) => Promise<Response>;

export interface CloudBrowserAdapter {
  openBrowserAsync(url: string): Promise<{ type: string }>;
}

export interface AppStateSubscriptionLike {
  remove(): void;
}

export interface CloudAppStateAdapter {
  addEventListener(
    type: "change",
    listener: (nextState: string) => void,
  ): AppStateSubscriptionLike;
}

export class CloudAuthRejectedError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403,
  ) {
    super(message);
    this.name = "CloudAuthRejectedError";
  }
}

export class CloudOriginMismatchError extends Error {
  constructor(
    message: string,
    readonly expectedCanonicalOrigin: string,
  ) {
    super(message);
    this.name = "CloudOriginMismatchError";
  }
}

export class CloudConnectionError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CloudConnectionError";
  }
}

function getDefaultCloudFetch(): CloudFetchLike {
  if (typeof (globalThis as { __DEV__?: unknown }).__DEV__ === "boolean") {
    try {
      const expoFetch = require("expo/fetch") as { fetch?: CloudFetchLike };
      if (typeof expoFetch.fetch === "function") {
        return expoFetch.fetch;
      }
    } catch {
      // Fall back to ambient fetch.
    }
  }
  return fetch;
}

export function createDefaultCloudBrowserAdapter(): CloudBrowserAdapter {
  const mod = require("expo-web-browser") as typeof ExpoWebBrowser;
  return {
    async openBrowserAsync(url: string): Promise<{ type: string }> {
      return mod.openBrowserAsync(url);
    },
  };
}

export function createDefaultCloudAppStateAdapter(): CloudAppStateAdapter {
  const rn = require("react-native") as {
    AppState: {
      addEventListener(
        type: "change",
        listener: (nextState: string) => void,
      ): AppStateSubscriptionLike;
    };
  };
  return {
    addEventListener(type: "change", listener: (nextState: string) => void) {
      return rn.AppState.addEventListener(type, listener);
    },
  };
}

export function redactCloudSecrets(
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

export interface CanonicalCloudOriginResult {
  origin: string;
  isLoopback: boolean;
}

export function validateCanonicalCloudOrigin(
  rawUrl: unknown,
): { ok: true; value: CanonicalCloudOriginResult } | { ok: false; error: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "Server URL is required." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Server URL is required." };
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    return { ok: false, error: "Server URL must not contain whitespace." };
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, error: "Enter the base Server Origin only (without query or #fragment)." };
  }

  // Inspect raw scheme + authority BEFORE URL parser coerces shorthand IPs like 127.1 -> 127.0.0.1.
  const rawMatch = /^(https?):\/\/([^/?#]+)(\/.*)?$/i.exec(trimmed);
  if (!rawMatch) {
    return {
      ok: false,
      error: "Server URL must start with https:// (or http://localhost / http://127.0.0.1 for local dev).",
    };
  }
  const rawScheme = rawMatch[1].toLowerCase();
  const rawAuthority = rawMatch[2];
  const rawPath = rawMatch[3] ?? "";

  if (rawAuthority.includes("@")) {
    return { ok: false, error: "Server URL must not include a username or password." };
  }
  if (rawPath !== "" && rawPath !== "/") {
    return {
      ok: false,
      error: "Enter the root Server Origin only (for example, https://calendar.example.com).",
    };
  }

  const hostPortMatch = /^([A-Za-z0-9.-]+)(?::(\d+))?$/.exec(rawAuthority);
  if (!hostPortMatch) {
    return { ok: false, error: "Enter a valid Server URL hostname." };
  }
  const rawHostname = hostPortMatch[1].toLowerCase();
  const rawPort = hostPortMatch[2];
  if (rawPort !== undefined) {
    const portNum = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: "Server URL port must be between 1 and 65535." };
    }
  }

  const isLoopback = rawHostname === "localhost" || rawHostname === "127.0.0.1";
  if (rawScheme === "http" && !isLoopback) {
    return {
      ok: false,
      error: "Remote Cloud servers must use https:// (http:// is allowed only for localhost or 127.0.0.1).",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid Server URL." };
  }
  if (parsed.username || parsed.password || parsed.hostname.toLowerCase() !== rawHostname) {
    return { ok: false, error: "Enter a canonical Server URL hostname." };
  }

  return {
    ok: true,
    value: {
      origin: parsed.origin,
      isLoopback,
    },
  };
}

export function validateCloudOwnerSecret(
  rawSecret: unknown,
): { ok: true; ownerSecret: string } | { ok: false; error: string } {
  if (typeof rawSecret !== "string") {
    return { ok: false, error: "Owner Secret is required." };
  }
  const trimmed = rawSecret.trim();
  if (trimmed.length < MIN_OWNER_SECRET_LENGTH) {
    return {
      ok: false,
      error: `Owner Secret must be at least ${MIN_OWNER_SECRET_LENGTH} characters.`,
    };
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    return { ok: false, error: "Owner Secret must not contain whitespace." };
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("placeholder") ||
    lower.includes("changeme") ||
    lower.startsWith("your-") ||
    lower.startsWith("your_") ||
    /^x{6,}$/.test(lower)
  ) {
    return { ok: false, error: "Replace placeholder text with your real Owner Secret." };
  }
  return { ok: true, ownerSecret: trimmed };
}

function isRedirectStatus(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

export async function requestCloudJson<T>(params: {
  origin: string;
  path: string;
  ownerSecret: string;
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<T> {
  const originCheck = validateCanonicalCloudOrigin(params.origin);
  if (!originCheck.ok) {
    throw new CloudConnectionError(originCheck.error);
  }
  const secretCheck = validateCloudOwnerSecret(params.ownerSecret);
  if (!secretCheck.ok) {
    throw new CloudConnectionError(secretCheck.error);
  }

  const canonicalOrigin = originCheck.value.origin;
  const ownerSecret = secretCheck.ownerSecret;
  const fetchFn = params.fetchImpl ?? getDefaultCloudFetch();
  const timeoutMs = params.timeoutMs ?? DEFAULT_CLOUD_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let rawText = "";
  try {
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${ownerSecret}`,
    };
    if (params.method && params.method !== "GET") {
      headers.origin = canonicalOrigin;
    }
    if (params.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (params.headers) {
      for (const [k, v] of Object.entries(params.headers)) {
        if (typeof v === "string" && v.length > 0) {
          headers[k] = v;
        }
      }
    }

    response = await fetchFn(`${canonicalOrigin}${params.path}`, {
      method: params.method ?? "GET",
      credentials: "omit",
      redirect: "manual",
      headers,
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
      signal: controller.signal,
    });

    if (isRedirectStatus(response)) {
      throw new CloudConnectionError(
        `Server attempted an unexpected HTTP redirect (${response.status}). Check your exact canonical Server URL.`,
        response.status,
      );
    }

    if (typeof response.url === "string" && response.url.length > 0) {
      try {
        const finalOrigin = new URL(response.url).origin;
        if (finalOrigin !== canonicalOrigin) {
          throw new CloudConnectionError(
            `Response arrived from unexpected origin ${finalOrigin} instead of ${canonicalOrigin}.`,
            response.status,
          );
        }
      } catch (err) {
        if (err instanceof CloudConnectionError) throw err;
      }
    }

    // Cloud Bearer Owner Secret authentication rejects strictly with HTTP 401 (`src/server/auth/request.ts`).
    // HTTP 403 on writeback routes denotes account/calendar/Google permission errors and must NEVER wipe the snapshot.
    if (response.status === 401) {
      throw new CloudAuthRejectedError(
        "Owner Secret was rejected by the Cloud server.",
        401,
      );
    }

    if (response.status === 429) {
      throw new CloudConnectionError(
        "Cloud server rate-limited this request (HTTP 429). Wait a moment and retry.",
        429,
      );
    }

    // Keep AbortController timer active until the response body finishes streaming.
    rawText = await response.text();
  } catch (err) {
    if (err instanceof CloudAuthRejectedError || err instanceof CloudConnectionError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : "Network request failed.";
    throw new CloudConnectionError(
      redactCloudSecrets(`Unable to reach ${canonicalOrigin}: ${rawMsg}`, [ownerSecret]),
    );
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as {
            error?: unknown;
            code?: unknown;
            currentEvent?: unknown;
            masterRestored?: unknown;
          })
        : null;
    const rawErrText =
      errObj && typeof errObj.error === "string"
        ? errObj.error
        : `Cloud server returned HTTP ${response.status}.`;
    const safeErrText = redactCloudSecrets(rawErrText, [ownerSecret]);

    const status = response.status;
    const isWritebackStatus =
      status === 400 || status === 403 || status === 404 || status === 409 || status === 502;
    const errCode =
      errObj && typeof errObj.code === "string" && errObj.code.length > 0
        ? errObj.code
        : status === 409
          ? "ETAG_CONFLICT"
          : null;

    if (isWritebackStatus && errCode !== null) {
      const currentEvent =
        errObj?.currentEvent &&
        typeof errObj.currentEvent === "object" &&
        typeof (errObj.currentEvent as { id?: unknown }).id === "string"
          ? (errObj.currentEvent as CalendarEventRecord)
          : undefined;
      const masterRestored =
        typeof errObj?.masterRestored === "boolean" ? errObj.masterRestored : undefined;
      throw new WritebackError(status as WritebackHttpStatus, errCode, safeErrText, {
        currentEvent,
        masterRestored,
      });
    }

    throw new CloudConnectionError(safeErrText, response.status);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudConnectionError(
      "Target URL did not return a valid JSON payload.",
      response.status,
    );
  }

  return parsed as T;
}

function assertBootstrapResponseShape(payload: unknown): BootstrapResponse {
  if (!payload || typeof payload !== "object") {
    throw new CloudConnectionError("Invalid /api/bootstrap response.");
  }
  const candidate = payload as Partial<BootstrapResponse>;
  if (
    !Array.isArray(candidate.accounts) ||
    !Array.isArray(candidate.calendars) ||
    !Array.isArray(candidate.events) ||
    typeof candidate.cursor !== "string" ||
    !/^\d+$/.test(candidate.cursor)
  ) {
    throw new CloudConnectionError(
      "Target URL did not return a valid davecal /api/bootstrap payload.",
    );
  }
  return {
    accounts: candidate.accounts as AccountRecord[],
    calendars: candidate.calendars as SubCalendarRecord[],
    events: candidate.events as CalendarEventRecord[],
    cursor: candidate.cursor,
    serverTimeIso:
      typeof candidate.serverTimeIso === "string"
        ? candidate.serverTimeIso
        : new Date().toISOString(),
  };
}

function assertDeltasResponseShape(payload: unknown): DeltasResponse {
  if (!payload || typeof payload !== "object") {
    throw new CloudConnectionError("Invalid /api/deltas response.");
  }
  const candidate = payload as Partial<DeltasResponse>;
  if (
    !Array.isArray(candidate.accounts) ||
    !Array.isArray(candidate.calendars) ||
    !Array.isArray(candidate.events) ||
    !Array.isArray(candidate.deletedEventIds) ||
    typeof candidate.cursor !== "string" ||
    !/^\d+$/.test(candidate.cursor) ||
    typeof candidate.resetRequired !== "boolean"
  ) {
    throw new CloudConnectionError("Target URL did not return a valid /api/deltas payload.");
  }
  return {
    accounts: candidate.accounts as AccountRecord[],
    calendars: candidate.calendars as SubCalendarRecord[],
    events: candidate.events as CalendarEventRecord[],
    deletedEventIds: candidate.deletedEventIds as string[],
    cursor: candidate.cursor,
    resetRequired: candidate.resetRequired,
    serverTimeIso:
      typeof candidate.serverTimeIso === "string"
        ? candidate.serverTimeIso
        : new Date().toISOString(),
  };
}

export async function probeCloudBootstrap(params: {
  origin: string;
  ownerSecret: string;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<{ origin: string; bootstrap: BootstrapResponse }> {
  const originCheck = validateCanonicalCloudOrigin(params.origin);
  if (!originCheck.ok) {
    throw new CloudConnectionError(originCheck.error);
  }
  const raw = await requestCloudJson<unknown>({
    origin: originCheck.value.origin,
    path: "/api/bootstrap",
    ownerSecret: params.ownerSecret,
    method: "GET",
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  return {
    origin: originCheck.value.origin,
    bootstrap: assertBootstrapResponseShape(raw),
  };
}

export async function fetchCloudDeltas(params: {
  origin: string;
  ownerSecret: string;
  sinceCursor: string;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<DeltasResponse> {
  if (!/^\d+$/.test(params.sinceCursor)) {
    throw new CloudConnectionError("Invalid Cloud delta cursor.");
  }
  const raw = await requestCloudJson<unknown>({
    origin: params.origin,
    path: `/api/deltas?since=${encodeURIComponent(params.sinceCursor)}`,
    ownerSecret: params.ownerSecret,
    method: "GET",
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  return assertDeltasResponseShape(raw);
}

export async function listCloudAccounts(params: {
  origin: string;
  ownerSecret: string;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<{ accounts: AccountRecord[]; calendars: SubCalendarRecord[] }> {
  const raw = await requestCloudJson<{
    accounts?: unknown;
    calendars?: unknown;
  }>({
    origin: params.origin,
    path: "/api/accounts",
    ownerSecret: params.ownerSecret,
    method: "GET",
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.calendars)) {
    throw new CloudConnectionError("Cloud server returned an invalid /api/accounts payload.");
  }
  return {
    accounts: raw.accounts as AccountRecord[],
    calendars: raw.calendars as SubCalendarRecord[],
  };
}

export async function patchCloudAccount(params: {
  origin: string;
  ownerSecret: string;
  accountId: string;
  patch: PatchAccountRequest;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<{ account: AccountRecord; calendars: SubCalendarRecord[] }> {
  const raw = await requestCloudJson<{
    account?: unknown;
    calendars?: unknown;
  }>({
    origin: params.origin,
    path: `/api/accounts/${encodeURIComponent(params.accountId)}`,
    ownerSecret: params.ownerSecret,
    method: "PATCH",
    body: params.patch as Record<string, unknown>,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  if (!raw.account || typeof raw.account !== "object" || !Array.isArray(raw.calendars)) {
    throw new CloudConnectionError("Cloud server returned an invalid account update payload.");
  }
  return {
    account: raw.account as AccountRecord,
    calendars: raw.calendars as SubCalendarRecord[],
  };
}

export async function deleteCloudAccount(params: {
  origin: string;
  ownerSecret: string;
  accountId: string;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<{ deleted: boolean; accountId: string }> {
  const raw = await requestCloudJson<{ deleted?: unknown; accountId?: unknown }>({
    origin: params.origin,
    path: `/api/accounts/${encodeURIComponent(params.accountId)}`,
    ownerSecret: params.ownerSecret,
    method: "DELETE",
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  return {
    deleted: Boolean(raw.deleted),
    accountId: typeof raw.accountId === "string" ? raw.accountId : params.accountId,
  };
}

export interface MintedCloudHandoffLaunch {
  launchUrl: string;
  ticket: string;
  expiresAt: string | null;
}

export async function mintCloudOAuthHandoffLaunch(params: {
  origin: string;
  ownerSecret: string;
  loginHint?: string;
  fetchImpl?: CloudFetchLike;
  timeoutMs?: number;
}): Promise<MintedCloudHandoffLaunch> {
  const originCheck = validateCanonicalCloudOrigin(params.origin);
  if (!originCheck.ok) {
    throw new CloudConnectionError(originCheck.error);
  }
  const canonicalOrigin = originCheck.value.origin;
  const nextPath =
    params.loginHint && params.loginHint.trim().length > 0
      ? `/api/accounts/oauth/start?login_hint=${encodeURIComponent(params.loginHint.trim())}`
      : "/api/accounts/oauth/start";

  const payload = await requestCloudJson<{
    ticket?: unknown;
    handoffPath?: unknown;
    handoffUrl?: unknown;
    oauthCallbackOrigin?: unknown;
    expiresAt?: unknown;
  }>({
    origin: canonicalOrigin,
    path: "/api/auth/desktop-handoff",
    ownerSecret: params.ownerSecret,
    method: "POST",
    body: { next: nextPath },
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });

  // Verify effective OAuth callback origin and handoff URL origin BEFORE opening the browser
  // so SameSite cookies issued on ticket redemption match Google's OAuth redirect target.
  if (typeof payload.oauthCallbackOrigin === "string" && payload.oauthCallbackOrigin.trim()) {
    let callbackOrigin: string;
    try {
      callbackOrigin = new URL(payload.oauthCallbackOrigin.trim()).origin;
    } catch {
      throw new CloudConnectionError("Server returned a malformed oauthCallbackOrigin.");
    }
    if (callbackOrigin !== canonicalOrigin) {
      throw new CloudOriginMismatchError(
        `Server Google OAuth callback is configured for ${callbackOrigin}, which differs from ${canonicalOrigin}. Connect using ${callbackOrigin} so browser OAuth cookies match.`,
        callbackOrigin,
      );
    }
  }

  if (typeof payload.handoffUrl === "string" && payload.handoffUrl.trim()) {
    let serverHandoffOrigin: string;
    try {
      serverHandoffOrigin = new URL(payload.handoffUrl.trim()).origin;
    } catch {
      throw new CloudConnectionError("Server returned a malformed handoffUrl.");
    }
    if (serverHandoffOrigin !== canonicalOrigin) {
      throw new CloudOriginMismatchError(
        `Server issued handoff URL for ${serverHandoffOrigin} instead of ${canonicalOrigin}. Connect using ${serverHandoffOrigin}.`,
        serverHandoffOrigin,
      );
    }
  }

  let ticket = typeof payload.ticket === "string" ? payload.ticket.trim() : "";
  if (!ticket && typeof payload.handoffPath === "string") {
    const handoffPath = payload.handoffPath.trim();
    if (
      handoffPath.startsWith("/api/auth/desktop-handoff?") &&
      !handoffPath.startsWith("//") &&
      !handoffPath.includes("\\")
    ) {
      try {
        const resolved = new URL(handoffPath, canonicalOrigin);
        if (resolved.origin === canonicalOrigin && resolved.pathname === "/api/auth/desktop-handoff") {
          ticket = resolved.searchParams.get("ticket")?.trim() ?? "";
        }
      } catch {
        ticket = "";
      }
    }
  }

  if (!ticket || /[\s\r\n\0]/.test(ticket)) {
    throw new CloudConnectionError("Server did not return a valid single-use handoff ticket.");
  }
  if (ticket.includes(params.ownerSecret.trim())) {
    throw new CloudConnectionError("Refusing handoff ticket that leaked the Owner Secret.");
  }

  const launchUrl = `${canonicalOrigin}/api/auth/desktop-handoff?ticket=${encodeURIComponent(ticket)}`;
  if (launchUrl.includes(params.ownerSecret.trim())) {
    throw new CloudConnectionError("Refusing handoff URL containing Owner Secret.");
  }

  return {
    launchUrl,
    ticket,
    expiresAt: typeof payload.expiresAt === "string" ? payload.expiresAt : null,
  };
}

export interface CloudAccountDiffResult {
  hasChanges: boolean;
  addedAccounts: AccountRecord[];
  errorClearedAccounts: AccountRecord[];
  updatedAccounts: AccountRecord[];
  latestAccounts: AccountRecord[];
  latestCalendars: SubCalendarRecord[];
}

export function diffCloudAccountSnapshots(
  beforeAccounts: readonly AccountRecord[],
  afterAccounts: readonly AccountRecord[],
  afterCalendars: readonly SubCalendarRecord[],
): CloudAccountDiffResult {
  const beforeById = new Map(beforeAccounts.map((a) => [a.id, a]));
  const addedAccounts: AccountRecord[] = [];
  const errorClearedAccounts: AccountRecord[] = [];
  const updatedAccounts: AccountRecord[] = [];

  for (const after of afterAccounts) {
    const before = beforeById.get(after.id);
    if (!before) {
      addedAccounts.push(after);
      continue;
    }
    const clearedError = before.syncError !== null && after.syncError === null;
    const seqAdvanced = compareChangeSeq(after.changeSeq, before.changeSeq) > 0;
    const timestampChanged = after.updatedAt !== before.updatedAt;
    const syncErrorChanged = after.syncError !== before.syncError;

    if (clearedError) {
      errorClearedAccounts.push(after);
    }
    if (clearedError || seqAdvanced || timestampChanged || syncErrorChanged) {
      updatedAccounts.push(after);
    }
  }

  return {
    hasChanges: addedAccounts.length > 0 || updatedAccounts.length > 0,
    addedAccounts,
    errorClearedAccounts,
    updatedAccounts,
    latestAccounts: [...afterAccounts],
    latestCalendars: [...afterCalendars],
  };
}

export type CloudHandoffTriggerSource = "browser_settled" | "app_active" | "settle_retry";

export interface ConnectCloudAccountViaHandoffResult extends CloudAccountDiffResult {
  launchUrl: string;
  browserResultType: string;
  detectedBy: CloudHandoffTriggerSource | null;
}

export async function connectCloudAccountViaHandoff(params: {
  origin: string;
  ownerSecret: string;
  loginHint?: string;
  baselineAccounts?: readonly AccountRecord[];
  fetchImpl?: CloudFetchLike;
  browserAdapter?: CloudBrowserAdapter;
  appStateAdapter?: CloudAppStateAdapter;
  settleRetryDelayMs?: number;
  isCancelled?: () => boolean;
  onDetected?: (diff: CloudAccountDiffResult, trigger: CloudHandoffTriggerSource) => Promise<void> | void;
}): Promise<ConnectCloudAccountViaHandoffResult> {
  const browser = params.browserAdapter ?? createDefaultCloudBrowserAdapter();
  const appState = params.appStateAdapter ?? createDefaultCloudAppStateAdapter();
  const settleRetryDelayMs = params.settleRetryDelayMs ?? 600;

  const baselineAccounts =
    params.baselineAccounts !== undefined
      ? [...params.baselineAccounts]
      : (
          await listCloudAccounts({
            origin: params.origin,
            ownerSecret: params.ownerSecret,
            fetchImpl: params.fetchImpl,
          })
        ).accounts;

  const handoff = await mintCloudOAuthHandoffLaunch({
    origin: params.origin,
    ownerSecret: params.ownerSecret,
    loginHint: params.loginHint,
    fetchImpl: params.fetchImpl,
  });

  let latestDiff: CloudAccountDiffResult = {
    hasChanges: false,
    addedAccounts: [],
    errorClearedAccounts: [],
    updatedAccounts: [],
    latestAccounts: [...baselineAccounts],
    latestCalendars: [],
  };
  let detectedBy: CloudHandoffTriggerSource | null = null;
  let inflightCheck: Promise<void> | null = null;
  let pendingTrailingTrigger: CloudHandoffTriggerSource | null = null;

  const runSingleCheck = async (trigger: CloudHandoffTriggerSource): Promise<void> => {
    if (params.isCancelled?.()) {
      return;
    }
    const fresh = await listCloudAccounts({
      origin: params.origin,
      ownerSecret: params.ownerSecret,
      fetchImpl: params.fetchImpl,
    });
    if (params.isCancelled?.()) {
      return;
    }
    const diff = diffCloudAccountSnapshots(baselineAccounts, fresh.accounts, fresh.calendars);
    latestDiff = diff;
    if (diff.hasChanges && detectedBy === null) {
      detectedBy = trigger;
      await params.onDetected?.(diff, trigger);
    }
  };

  const triggerCoalescedRefresh = async (trigger: CloudHandoffTriggerSource): Promise<void> => {
    if (inflightCheck) {
      pendingTrailingTrigger = trigger;
      await inflightCheck;
      return;
    }
    inflightCheck = (async () => {
      let nextTrigger: CloudHandoffTriggerSource | null = trigger;
      while (nextTrigger !== null && !params.isCancelled?.()) {
        const current = nextTrigger;
        pendingTrailingTrigger = null;
        await runSingleCheck(current);
        nextTrigger = !latestDiff.hasChanges ? pendingTrailingTrigger : null;
      }
    })().finally(() => {
      inflightCheck = null;
    });
    await inflightCheck;
  };

  let appStateSub: AppStateSubscriptionLike | null = null;
  let browserResultType = "cancel";

  try {
    appStateSub = appState.addEventListener("change", (nextState: string) => {
      if (nextState === "active" && !params.isCancelled?.()) {
        void triggerCoalescedRefresh("app_active").catch(() => {});
      }
    });

    const browserResult = await browser.openBrowserAsync(handoff.launchUrl);
    browserResultType = browserResult.type;

    // SFSafariViewController dismissal on iOS often leaves AppState at "active" without a background transition;
    // always check immediately when openBrowserAsync settles.
    await triggerCoalescedRefresh("browser_settled");

    if (!latestDiff.hasChanges && settleRetryDelayMs > 0 && !params.isCancelled?.()) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, settleRetryDelayMs);
      });
      if (!latestDiff.hasChanges && !params.isCancelled?.()) {
        await triggerCoalescedRefresh("settle_retry");
      }
    }
  } finally {
    appStateSub?.remove();
  }

  return {
    ...latestDiff,
    launchUrl: handoff.launchUrl,
    browserResultType,
    detectedBy,
  };
}
