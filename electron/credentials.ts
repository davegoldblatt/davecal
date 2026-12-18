import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export const KEYCHAIN_SERVICE = "com.davegoldblatt.davecal";
export const KEYCHAIN_APP_URL_ACCOUNT = "DAVECAL_APP_URL";
export const KEYCHAIN_APP_ORIGIN_ACCOUNT = "DAVECAL_APP_ORIGIN";
export const KEYCHAIN_OWNER_SECRET_ACCOUNT = "DAVECAL_OWNER_SECRET";
export const KEYCHAIN_DESKTOP_CONFIG_ACCOUNT = "DAVECAL_DESKTOP_CONFIG";

export const DEFAULT_APP_URL = "http://localhost:3141";
export const DEFAULT_SECURITY_BIN = "/usr/bin/security";
export const DEFAULT_OP_BIN = "/opt/homebrew/bin/op";
export const DEFAULT_OP_ACCOUNT = "my.1password.com";
export const DEFAULT_OP_VAULT = "Personal";
export const DEFAULT_OP_ITEM = "davecal";
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const SECURITY_LINE_MAX_BYTES = 4000;

export type VaultReadStatus =
  | "found"
  | "missing"
  | "denied"
  | "cancelled"
  | "timeout"
  | "error";

export type CredentialSource =
  | "env"
  | "keychain"
  | "keychain-legacy"
  | "onepassword"
  | "none";

export interface CommandExecutionOptions {
  stdin?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandRunner = (
  bin: string,
  args: string[],
  options?: CommandExecutionOptions,
) => Promise<CommandResult>;

export interface ValidatedAppUrl {
  url: string;
  origin: string;
  isLoopback: boolean;
}

export interface CredentialPair {
  appUrl: string;
  origin: string;
  ownerSecret: string;
}

export interface VaultLookupResult<T = string> {
  status: VaultReadStatus;
  value: T | null;
  detail: string | null;
}

export interface OnePasswordItemRead {
  itemId: string;
  title: string;
  rawItem: Record<string, unknown>;
  appUrl: string | null;
  appOrigin: string | null;
  ownerSecret: string | null;
}

export interface ResolveCredentialsOptions {
  env?: Record<string, string | undefined>;
  service?: string;
  securityBin?: string;
  opBin?: string;
  opAccount?: string;
  opVault?: string;
  opItem?: string;
  allowOnePasswordFallback?: boolean;
  backfillKeychain?: boolean;
  timeoutMs?: number;
  runner?: CommandRunner;
}

export interface ResolvedCredentialsResult {
  ok: boolean;
  source: CredentialSource;
  vaultStatus: VaultReadStatus | "ok";
  recoveryRequired: boolean;
  reason: string | null;
  appUrl: string;
  origin: string;
  ownerSecret: string | null;
  backfilledKeychain: boolean;
}

export interface SyncVaultResult {
  ok: boolean;
  status: VaultReadStatus | "ok";
  reason: string | null;
  pair: CredentialPair | null;
}

export interface SessionExchangeResult {
  authenticated: boolean;
  mode: "cookie" | "bearer-fallback" | "failed";
  status: number;
  reason: string | null;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const ALLOWED_READ_ENDPOINTS = new Set(["/api/bootstrap", "/api/deltas"]);

function isSafeKeychainToken(value: string): boolean {
  return value.length > 0 && !/[\s"'\r\n\0\\]/.test(value);
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function validateAppUrl(rawUrl: string): ValidatedAppUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("App URL is empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid app URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("App URL must not contain embedded credentials.");
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === "https:") {
    // Allowed for all valid hosts.
  } else if (parsed.protocol === "http:" && loopback) {
    // Loopback http is allowed strictly for local development servers.
  } else {
    throw new Error(
      `App URL must use https:// (http:// is allowed only for loopback): ${parsed.origin}`,
    );
  }
  const normalizedPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return {
    url: `${parsed.origin}${normalizedPath}`,
    origin: parsed.origin,
    isLoopback: loopback,
  };
}

export function redactSecrets(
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

export function runCommandSubprocess(
  bin: string,
  args: string[],
  options: CommandExecutionOptions = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";

    const child = spawn(bin, args, {
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err: Error) => {
      stderr += err.message;
      finish(null);
    });

    child.on("close", (code) => {
      finish(code);
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Process may close early on validation error; close handler finishes cleanly.
      });
      child.stdin.end(options.stdin, "utf8");
    }
  });
}

export function classifySecurityResult(result: CommandResult): VaultReadStatus {
  if (result.timedOut) return "timeout";
  const combined = `${result.stderr}\n${result.stdout}`;
  if (
    result.exitCode === 44 ||
    /could not be found|returned -25300|errSecItemNotFound/i.test(combined)
  ) {
    return "missing";
  }
  if (
    result.exitCode === 128 ||
    /returned -128|errSecUserCanceled|user cancel/i.test(combined)
  ) {
    return "cancelled";
  }
  if (
    result.exitCode === 36 ||
    result.exitCode === 51 ||
    /interaction is not allowed|returned -25308|returned -25293|errSecAuthFailed|denied/i.test(
      combined,
    )
  ) {
    return "denied";
  }
  return "error";
}

export function classifyOpResult(result: CommandResult): VaultReadStatus {
  if (result.timedOut) return "timeout";
  const combined = `${result.stderr}\n${result.stdout}`;
  if (/isn't an item|not found|could not find|no item/i.test(combined)) {
    return "missing";
  }
  if (/canceled|cancelled|aborted by user/i.test(combined)) {
    return "cancelled";
  }
  if (
    /not currently signed in|sign in|authentication|authorization|biometric|locked|session expired/i.test(
      combined,
    )
  ) {
    return "denied";
  }
  return "error";
}

export function buildKeychainWriteCommand(
  service: string,
  account: string,
  secretValue: string,
): string {
  if (!isSafeKeychainToken(service) || !isSafeKeychainToken(account)) {
    throw new Error("Keychain service and account names must be non-empty safe tokens.");
  }
  const hex = Buffer.from(secretValue, "utf8").toString("hex");
  const line = `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`;
  if (Buffer.byteLength(line, "utf8") >= SECURITY_LINE_MAX_BYTES) {
    throw new Error(
      `Keychain item "${account}" exceeds Apple security -i line buffer (${SECURITY_LINE_MAX_BYTES} bytes).`,
    );
  }
  return line;
}

export function resolveKeychainService(options?: {
  service?: string;
  env?: Record<string, string | undefined>;
}): string {
  const explicit = options?.service?.trim();
  if (explicit) {
    return explicit;
  }
  const env = options?.env ?? process.env;
  const fromEnv = env.DAVECAL_KEYCHAIN_SERVICE?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  return KEYCHAIN_SERVICE;
}

export async function readKeychainPassword(
  account: string,
  options: {
    service?: string;
    env?: Record<string, string | undefined>;
    securityBin?: string;
    timeoutMs?: number;
    runner?: CommandRunner;
  } = {},
): Promise<VaultLookupResult<string>> {
  const service = resolveKeychainService(options);
  const securityBin = options.securityBin ?? DEFAULT_SECURITY_BIN;
  const runner = options.runner ?? runCommandSubprocess;
  if (!isSafeKeychainToken(service) || !isSafeKeychainToken(account)) {
    return { status: "error", value: null, detail: "Invalid Keychain service or account." };
  }
  const result = await runner(
    securityBin,
    ["find-generic-password", "-s", service, "-a", account, "-w"],
    { timeoutMs: options.timeoutMs },
  );
  if (result.exitCode === 0 && !result.timedOut) {
    const trimmed = result.stdout.replace(/\r?\n$/, "");
    if (!trimmed) {
      return { status: "error", value: null, detail: `Keychain item ${account} is empty.` };
    }
    return { status: "found", value: trimmed, detail: null };
  }
  const status = classifySecurityResult(result);
  return {
    status,
    value: null,
    detail: result.stderr.trim() || `Keychain lookup for ${account} exited with ${result.exitCode}.`,
  };
}

export async function writeKeychainPassword(
  account: string,
  secretValue: string,
  options: {
    service?: string;
    env?: Record<string, string | undefined>;
    securityBin?: string;
    timeoutMs?: number;
    runner?: CommandRunner;
  } = {},
): Promise<{ ok: boolean; status: VaultReadStatus | "ok"; detail: string | null }> {
  const service = resolveKeychainService(options);
  const securityBin = options.securityBin ?? DEFAULT_SECURITY_BIN;
  const runner = options.runner ?? runCommandSubprocess;
  let commandLine: string;
  try {
    commandLine = buildKeychainWriteCommand(service, account, secretValue);
  } catch (err) {
    return {
      ok: false,
      status: "error",
      detail: err instanceof Error ? err.message : "Failed preparing Keychain command.",
    };
  }
  const result = await runner(securityBin, ["-i"], {
    stdin: commandLine,
    timeoutMs: options.timeoutMs,
  });
  const combined = `${result.stderr}\n${result.stdout}`;
  if (result.exitCode === 0 && !result.timedOut && !/returned -\d+/i.test(combined)) {
    return { ok: true, status: "ok", detail: null };
  }
  return {
    ok: false,
    status: classifySecurityResult(result),
    detail: redactSecrets(
      result.stderr.trim() || `Keychain write for ${account} failed (${result.exitCode}).`,
      [secretValue],
    ),
  };
}

interface RawOpField {
  id?: string;
  label?: string;
  type?: string;
  value?: unknown;
}

function extractOpFieldValue(fields: RawOpField[], candidates: string[]): string | null {
  const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()));
  for (const field of fields) {
    const label = typeof field.label === "string" ? field.label.trim().toLowerCase() : "";
    const id = typeof field.id === "string" ? field.id.trim().toLowerCase() : "";
    if (lowerCandidates.has(label) || lowerCandidates.has(id)) {
      if (typeof field.value === "string" && field.value.trim().length > 0) {
        return field.value.trim();
      }
    }
  }
  return null;
}

export function parseOnePasswordItemJson(rawJson: string): OnePasswordItemRead | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const itemId = typeof record.id === "string" ? record.id : "";
  const title = typeof record.title === "string" ? record.title : "";
  if (!itemId) return null;

  const fields = Array.isArray(record.fields)
    ? (record.fields as RawOpField[])
    : [];
  const urls = Array.isArray(record.urls)
    ? (record.urls as Array<{ href?: unknown }>)
    : [];
  const primaryHref =
    urls.find((u) => typeof u?.href === "string" && u.href.trim().length > 0)?.href ?? null;

  const appUrl =
    extractOpFieldValue(fields, [KEYCHAIN_APP_URL_ACCOUNT, "appUrl", "app_url", "url"]) ??
    (typeof primaryHref === "string" ? primaryHref.trim() : null);
  const appOrigin = extractOpFieldValue(fields, [
    KEYCHAIN_APP_ORIGIN_ACCOUNT,
    "appOrigin",
    "app_origin",
  ]);
  const ownerSecret = extractOpFieldValue(fields, [
    KEYCHAIN_OWNER_SECRET_ACCOUNT,
    "ownerSecret",
    "owner_secret",
    "credential",
    "password",
    "secret",
  ]);

  return {
    itemId,
    title,
    rawItem: record,
    appUrl,
    appOrigin,
    ownerSecret,
  };
}

export async function readOnePasswordItem(
  options: {
    opBin?: string;
    opAccount?: string;
    opVault?: string;
    opItem?: string;
    timeoutMs?: number;
    runner?: CommandRunner;
  } = {},
): Promise<VaultLookupResult<OnePasswordItemRead>> {
  const opBin = options.opBin ?? DEFAULT_OP_BIN;
  const opAccount = options.opAccount ?? DEFAULT_OP_ACCOUNT;
  const opVault = options.opVault ?? DEFAULT_OP_VAULT;
  const opItem = options.opItem ?? DEFAULT_OP_ITEM;
  const runner = options.runner ?? runCommandSubprocess;

  const args = [
    "item",
    "get",
    opItem,
    "--account",
    opAccount,
    "--vault",
    opVault,
    "--format",
    "json",
    "--reveal",
  ];

  const result = await runner(opBin, args, { timeoutMs: options.timeoutMs });
  if (result.exitCode === 0 && !result.timedOut) {
    const item = parseOnePasswordItemJson(result.stdout);
    if (!item) {
      return {
        status: "error",
        value: null,
        detail: "1Password returned invalid item JSON.",
      };
    }
    return { status: "found", value: item, detail: null };
  }

  return {
    status: classifyOpResult(result),
    value: null,
    detail: result.stderr.trim() || `1Password lookup exited with ${result.exitCode}.`,
  };
}

function buildUpdatedOpItemTemplate(
  baseItem: Record<string, unknown>,
  pair: CredentialPair,
): Record<string, unknown> {
  const cloned: Record<string, unknown> = structuredClone(baseItem);
  const existingFields = Array.isArray(cloned.fields)
    ? (cloned.fields as Array<Record<string, unknown>>)
    : [];

  const upsertField = (label: string, type: string, value: string) => {
    const idx = existingFields.findIndex(
      (f) =>
        (typeof f.label === "string" && f.label.toLowerCase() === label.toLowerCase()) ||
        (typeof f.id === "string" && f.id.toLowerCase() === label.toLowerCase()),
    );
    if (idx >= 0) {
      existingFields[idx] = { ...existingFields[idx], label, value };
    } else {
      existingFields.push({ id: label, label, type, value });
    }
  };

  upsertField(KEYCHAIN_APP_URL_ACCOUNT, "URL", pair.appUrl);
  upsertField(KEYCHAIN_APP_ORIGIN_ACCOUNT, "STRING", pair.origin);
  upsertField(KEYCHAIN_OWNER_SECRET_ACCOUNT, "CONCEALED", pair.ownerSecret);
  cloned.fields = existingFields;
  return cloned;
}

export function hasPasskeyOrNonCredentialCategory(rawItem: Record<string, unknown>): boolean {
  const category = typeof rawItem.category === "string" ? rawItem.category.toUpperCase() : "";
  if (category && category !== "API_CREDENTIAL" && category !== "SECURE_NOTE") {
    return true;
  }
  const fields = Array.isArray(rawItem.fields) ? (rawItem.fields as RawOpField[]) : [];
  for (const field of fields) {
    const type = typeof field.type === "string" ? field.type.toUpperCase() : "";
    const label = typeof field.label === "string" ? field.label.toLowerCase() : "";
    const id = typeof field.id === "string" ? field.id.toLowerCase() : "";
    if (type.includes("PASSKEY") || label.includes("passkey") || id.includes("passkey")) {
      return true;
    }
  }
  return false;
}

export async function writeOnePasswordCredentials(
  pair: CredentialPair,
  options: {
    opBin?: string;
    opAccount?: string;
    opVault?: string;
    opItem?: string;
    timeoutMs?: number;
    runner?: CommandRunner;
  } = {},
): Promise<{ ok: boolean; status: VaultReadStatus | "ok"; detail: string | null }> {
  const opBin = options.opBin ?? DEFAULT_OP_BIN;
  const opAccount = options.opAccount ?? DEFAULT_OP_ACCOUNT;
  const opVault = options.opVault ?? DEFAULT_OP_VAULT;
  const opItem = options.opItem ?? DEFAULT_OP_ITEM;
  const runner = options.runner ?? runCommandSubprocess;

  const existing = await readOnePasswordItem(options);
  if (existing.status === "found" && existing.value) {
    if (
      existing.value.title.trim().toLowerCase() !== opItem.trim().toLowerCase() ||
      hasPasskeyOrNonCredentialCategory(existing.value.rawItem)
    ) {
      return {
        ok: false,
        status: "error",
        detail:
          "Refusing 1Password template write: target item is not a dedicated API Credential item or contains a passkey.",
      };
    }
    const template = buildUpdatedOpItemTemplate(existing.value.rawItem, pair);
    const result = await runner(
      opBin,
      [
        "item",
        "edit",
        existing.value.itemId,
        "--account",
        opAccount,
        "--vault",
        opVault,
      ],
      {
        stdin: JSON.stringify(template),
        timeoutMs: options.timeoutMs,
      },
    );
    if (result.exitCode === 0 && !result.timedOut) {
      return { ok: true, status: "ok", detail: null };
    }
    return {
      ok: false,
      status: classifyOpResult(result),
      detail: redactSecrets(
        result.stderr.trim() || `1Password item edit exited with ${result.exitCode}.`,
        [pair.ownerSecret],
      ),
    };
  }

  if (existing.status !== "missing") {
    return {
      ok: false,
      status: existing.status,
      detail:
        existing.detail ??
        `Refusing to overwrite 1Password item while status is "${existing.status}".`,
    };
  }

  const newTemplate = {
    title: opItem,
    category: "API_CREDENTIAL",
    fields: [
      { id: KEYCHAIN_APP_URL_ACCOUNT, label: KEYCHAIN_APP_URL_ACCOUNT, type: "URL", value: pair.appUrl },
      {
        id: KEYCHAIN_APP_ORIGIN_ACCOUNT,
        label: KEYCHAIN_APP_ORIGIN_ACCOUNT,
        type: "STRING",
        value: pair.origin,
      },
      {
        id: KEYCHAIN_OWNER_SECRET_ACCOUNT,
        label: KEYCHAIN_OWNER_SECRET_ACCOUNT,
        type: "CONCEALED",
        value: pair.ownerSecret,
      },
    ],
  };

  const createRes = await runner(
    opBin,
    ["item", "create", "--account", opAccount, "--vault", opVault, "-"],
    {
      stdin: JSON.stringify(newTemplate),
      timeoutMs: options.timeoutMs,
    },
  );
  if (createRes.exitCode === 0 && !createRes.timedOut) {
    return { ok: true, status: "ok", detail: null };
  }
  return {
    ok: false,
    status: classifyOpResult(createRes),
    detail: redactSecrets(
      createRes.stderr.trim() || `1Password item create exited with ${createRes.exitCode}.`,
      [pair.ownerSecret],
    ),
  };
}

export async function writeKeychainCredentialPair(
  pair: CredentialPair,
  options: {
    service?: string;
    env?: Record<string, string | undefined>;
    securityBin?: string;
    timeoutMs?: number;
    runner?: CommandRunner;
  } = {},
): Promise<{ ok: boolean; status: VaultReadStatus | "ok"; detail: string | null }> {
  // Store origin, URL, and secret atomically in one Keychain item so an interrupted update never mixes them.
  const payload = JSON.stringify({
    version: 1,
    appUrl: pair.appUrl,
    origin: pair.origin,
    ownerSecret: pair.ownerSecret,
  });
  return writeKeychainPassword(KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, payload, options);
}

function validateBoundStoredPair(
  rawUrl: string | null,
  rawOrigin: string | null,
  rawSecret: string | null,
  expectedEnvOrigin: string | null,
): { ok: true; pair: CredentialPair } | { ok: false; reason: string } {
  if (!rawSecret) {
    return { ok: false, reason: "missing_secret" };
  }
  if (!rawUrl || !rawOrigin) {
    return { ok: false, reason: "partial_or_unbound_credential" };
  }
  let validated: ValidatedAppUrl;
  try {
    validated = validateAppUrl(rawUrl);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "invalid_stored_url",
    };
  }
  if (rawOrigin.trim() !== validated.origin) {
    return {
      ok: false,
      reason: `Stored origin "${rawOrigin.trim()}" does not match stored URL origin "${validated.origin}".`,
    };
  }
  if (expectedEnvOrigin && validated.origin !== expectedEnvOrigin) {
    return {
      ok: false,
      reason: `Stored origin "${validated.origin}" does not match configured DAVECAL_APP_URL origin "${expectedEnvOrigin}".`,
    };
  }
  return {
    ok: true,
    pair: {
      appUrl: validated.url,
      origin: validated.origin,
      ownerSecret: rawSecret,
    },
  };
}

function parseLegacyDesktopConfig(rawJson: string): {
  appUrl: string | null;
  origin: string | null;
  ownerSecret: string | null;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const appUrl = typeof obj.appUrl === "string" ? obj.appUrl.trim() : null;
  const origin = typeof obj.origin === "string" ? obj.origin.trim() : null;
  const ownerSecret = typeof obj.ownerSecret === "string" ? obj.ownerSecret.trim() : null;
  return { appUrl, origin, ownerSecret };
}

function parseDesktopDotEnv(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      map.set(
        key,
        rawVal.slice(1, -1).replace(/\\([\\"$])/g, (_m, ch: string) => ch),
      );
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      map.set(key, rawVal.slice(1, -1));
    } else {
      map.set(key, rawVal);
    }
  }
  return map;
}

export function resolveEffectiveDesktopEnv(options?: {
  baseEnv?: Record<string, string | undefined>;
  dotEnvPath?: string | null;
}): Record<string, string | undefined> {
  const baseEnv = options?.baseEnv ?? process.env;
  if (
    baseEnv.DAVECAL_OWNER_SECRET?.trim() ||
    baseEnv.DAVECAL_APP_URL?.trim() ||
    baseEnv.DAVECAL_APP_ORIGIN?.trim()
  ) {
    return baseEnv;
  }

  const dotEnvPath = options?.dotEnvPath;
  if (!dotEnvPath || !existsSync(dotEnvPath)) {
    return baseEnv;
  }

  let parsed: Map<string, string>;
  try {
    parsed = parseDesktopDotEnv(readFileSync(dotEnvPath, "utf8"));
  } catch {
    return baseEnv;
  }

  const fileSecret = parsed.get("DAVECAL_OWNER_SECRET")?.trim() || "";
  const fileUrl = parsed.get("DAVECAL_APP_URL")?.trim() || "";
  const fileOrigin = parsed.get("DAVECAL_APP_ORIGIN")?.trim() || "";

  if (!fileSecret && !fileUrl && !fileOrigin) {
    return baseEnv;
  }

  return {
    ...baseEnv,
    ...(fileSecret ? { DAVECAL_OWNER_SECRET: fileSecret } : {}),
    ...(fileUrl ? { DAVECAL_APP_URL: fileUrl } : {}),
    ...(fileOrigin ? { DAVECAL_APP_ORIGIN: fileOrigin } : {}),
  };
}

export async function resolveDesktopCredentials(
  options: ResolveCredentialsOptions = {},
): Promise<ResolvedCredentialsResult> {
  const env = options.env ?? process.env;
  const envUrlRaw = env.DAVECAL_APP_URL?.trim() || "";
  const envSecretRaw = env.DAVECAL_OWNER_SECRET?.trim() || "";
  const envOriginRaw = env.DAVECAL_APP_ORIGIN?.trim() || "";

  let envValidatedUrl: ValidatedAppUrl | null = null;
  if (envUrlRaw) {
    try {
      envValidatedUrl = validateAppUrl(envUrlRaw);
    } catch (err) {
      return {
        ok: false,
        source: "env",
        vaultStatus: "error",
        recoveryRequired: true,
        reason: err instanceof Error ? err.message : "Invalid DAVECAL_APP_URL",
        appUrl: DEFAULT_APP_URL,
        origin: new URL(DEFAULT_APP_URL).origin,
        ownerSecret: null,
        backfilledKeychain: false,
      };
    }
  }

  let envValidatedOrigin: string | null = null;
  if (envOriginRaw) {
    try {
      const parsedOrigin = validateAppUrl(envOriginRaw);
      if (parsedOrigin.url !== parsedOrigin.origin) {
        throw new Error(`DAVECAL_APP_ORIGIN must be an origin without path: ${envOriginRaw}`);
      }
      envValidatedOrigin = parsedOrigin.origin;
    } catch (err) {
      return {
        ok: false,
        source: "env",
        vaultStatus: "error",
        recoveryRequired: true,
        reason: err instanceof Error ? err.message : "Invalid DAVECAL_APP_ORIGIN",
        appUrl: envValidatedUrl?.url ?? DEFAULT_APP_URL,
        origin: envValidatedUrl?.origin ?? new URL(DEFAULT_APP_URL).origin,
        ownerSecret: null,
        backfilledKeychain: false,
      };
    }
  }

  if (envValidatedOrigin && envValidatedUrl && envValidatedOrigin !== envValidatedUrl.origin) {
    return {
      ok: false,
      source: "env",
      vaultStatus: "error",
      recoveryRequired: true,
      reason: `DAVECAL_APP_ORIGIN (${envValidatedOrigin}) does not match DAVECAL_APP_URL (${envValidatedUrl.origin}).`,
      appUrl: envValidatedUrl.url,
      origin: envValidatedUrl.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }

  // Complete env pair (or explicit env secret bound to DEFAULT_APP_URL when no URL override is set).
  if (envSecretRaw) {
    const targetUrl = envValidatedUrl ?? validateAppUrl(DEFAULT_APP_URL);
    if (envValidatedOrigin && envValidatedOrigin !== targetUrl.origin) {
      return {
        ok: false,
        source: "env",
        vaultStatus: "error",
        recoveryRequired: true,
        reason: `DAVECAL_APP_ORIGIN (${envValidatedOrigin}) does not match target origin (${targetUrl.origin}).`,
        appUrl: targetUrl.url,
        origin: targetUrl.origin,
        ownerSecret: null,
        backfilledKeychain: false,
      };
    }
    return {
      ok: true,
      source: "env",
      vaultStatus: "ok",
      recoveryRequired: false,
      reason: null,
      appUrl: targetUrl.url,
      origin: targetUrl.origin,
      ownerSecret: envSecretRaw,
      backfilledKeychain: false,
    };
  }

  const fallbackTarget = envValidatedUrl ?? validateAppUrl(envValidatedOrigin ?? DEFAULT_APP_URL);
  const expectedOrigin = envValidatedUrl ? envValidatedUrl.origin : envValidatedOrigin;

  const vaultOpts = {
    service: resolveKeychainService({ service: options.service, env }),
    env,
    securityBin: options.securityBin,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
  };

  // 1. Prefer the atomic bound desktop config item in macOS Keychain.
  const kcAtomic = await readKeychainPassword(KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, vaultOpts);
  if (
    kcAtomic.status === "cancelled" ||
    kcAtomic.status === "denied" ||
    kcAtomic.status === "timeout" ||
    kcAtomic.status === "error"
  ) {
    return {
      ok: false,
      source: "keychain",
      vaultStatus: kcAtomic.status,
      recoveryRequired: true,
      reason: kcAtomic.detail ?? `Keychain lookup failed (${kcAtomic.status}).`,
      appUrl: fallbackTarget.url,
      origin: fallbackTarget.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }
  if (kcAtomic.status === "found" && kcAtomic.value) {
    const parsedAtomic = parseLegacyDesktopConfig(kcAtomic.value);
    if (!parsedAtomic) {
      return {
        ok: false,
        source: "keychain",
        vaultStatus: "error",
        recoveryRequired: true,
        reason: "Keychain desktop config JSON is malformed.",
        appUrl: fallbackTarget.url,
        origin: fallbackTarget.origin,
        ownerSecret: null,
        backfilledKeychain: false,
      };
    }
    const check = validateBoundStoredPair(
      parsedAtomic.appUrl,
      parsedAtomic.origin,
      parsedAtomic.ownerSecret,
      expectedOrigin,
    );
    if (!check.ok) {
      return {
        ok: false,
        source: "keychain",
        vaultStatus: "error",
        recoveryRequired: true,
        reason: check.reason,
        appUrl: fallbackTarget.url,
        origin: fallbackTarget.origin,
        ownerSecret: null,
        backfilledKeychain: false,
      };
    }
    return {
      ok: true,
      source: "keychain",
      vaultStatus: "ok",
      recoveryRequired: false,
      reason: null,
      appUrl: check.pair.appUrl,
      origin: check.pair.origin,
      ownerSecret: check.pair.ownerSecret,
      backfilledKeychain: false,
    };
  }

  // 2. Fallback to individual Keychain items (`DAVECAL_OWNER_SECRET`, optional URL/origin).
  const [kcSecret, kcUrl, kcOrigin] = await Promise.all([
    readKeychainPassword(KEYCHAIN_OWNER_SECRET_ACCOUNT, vaultOpts),
    readKeychainPassword(KEYCHAIN_APP_URL_ACCOUNT, vaultOpts),
    readKeychainPassword(KEYCHAIN_APP_ORIGIN_ACCOUNT, vaultOpts),
  ]);

  const blockingStatus = [kcSecret, kcUrl, kcOrigin].find(
    (res) =>
      res.status === "cancelled" ||
      res.status === "denied" ||
      res.status === "timeout" ||
      res.status === "error",
  );
  if (blockingStatus) {
    return {
      ok: false,
      source: "keychain",
      vaultStatus: blockingStatus.status,
      recoveryRequired: true,
      reason: blockingStatus.detail ?? `Keychain lookup failed (${blockingStatus.status}).`,
      appUrl: fallbackTarget.url,
      origin: fallbackTarget.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }

  if (kcSecret.status === "missing" && (kcUrl.status === "found" || kcOrigin.status === "found")) {
    return {
      ok: false,
      source: "keychain-legacy",
      vaultStatus: "error",
      recoveryRequired: true,
      reason: "partial_or_unbound_credential",
      appUrl: fallbackTarget.url,
      origin: fallbackTarget.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }

  if (kcSecret.status === "found" && kcSecret.value) {
    const hasExplicitUrlOrOrigin = kcUrl.status === "found" || kcOrigin.status === "found";
    const defaultPair = validateAppUrl(DEFAULT_APP_URL);
    if (!hasExplicitUrlOrOrigin && (!expectedOrigin || expectedOrigin === defaultPair.origin)) {
      // `vault.ts init` provisions DAVECAL_OWNER_SECRET alone for loopback default localhost:3141.
      return {
        ok: true,
        source: "keychain-legacy",
        vaultStatus: "ok",
        recoveryRequired: false,
        reason: null,
        appUrl: defaultPair.url,
        origin: defaultPair.origin,
        ownerSecret: kcSecret.value,
        backfilledKeychain: false,
      };
    }
    const check = validateBoundStoredPair(
      kcUrl.value,
      kcOrigin.value,
      kcSecret.value,
      expectedOrigin,
    );
    if (check.ok) {
      return {
        ok: true,
        source: "keychain-legacy",
        vaultStatus: "ok",
        recoveryRequired: false,
        reason: null,
        appUrl: check.pair.appUrl,
        origin: check.pair.origin,
        ownerSecret: check.pair.ownerSecret,
        backfilledKeychain: false,
      };
    }
    return {
      ok: false,
      source: "keychain-legacy",
      vaultStatus: "error",
      recoveryRequired: true,
      reason: check.reason,
      appUrl: fallbackTarget.url,
      origin: fallbackTarget.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }

  // 3. Fallback to 1Password only when Keychain entries are genuinely missing.
  if (options.allowOnePasswordFallback !== false) {
    const opResult = await readOnePasswordItem({
      opBin: options.opBin,
      opAccount: options.opAccount ?? env.DAVECAL_OP_ACCOUNT,
      opVault: options.opVault ?? env.DAVECAL_OP_VAULT,
      opItem: options.opItem ?? env.DAVECAL_OP_ITEM,
      timeoutMs: options.timeoutMs,
      runner: options.runner,
    });
    if (opResult.status === "found" && opResult.value) {
      const effectiveUrl =
        opResult.value.appUrl ?? (!expectedOrigin ? DEFAULT_APP_URL : null);
      const effectiveOrigin =
        opResult.value.appOrigin ??
        (effectiveUrl
          ? (() => {
              try {
                return validateAppUrl(effectiveUrl).origin;
              } catch {
                return null;
              }
            })()
          : null);
      const check = validateBoundStoredPair(
        effectiveUrl,
        effectiveOrigin,
        opResult.value.ownerSecret,
        expectedOrigin,
      );
      if (!check.ok) {
        return {
          ok: false,
          source: "onepassword",
          vaultStatus: "error",
          recoveryRequired: true,
          reason: check.reason,
          appUrl: fallbackTarget.url,
          origin: fallbackTarget.origin,
          ownerSecret: null,
          backfilledKeychain: false,
        };
      }
      let backfilledKeychain = false;
      if (options.backfillKeychain !== false) {
        const writeRes = await writeKeychainCredentialPair(check.pair, vaultOpts);
        backfilledKeychain = writeRes.ok;
      }
      return {
        ok: true,
        source: "onepassword",
        vaultStatus: "ok",
        recoveryRequired: false,
        reason: null,
        appUrl: check.pair.appUrl,
        origin: check.pair.origin,
        ownerSecret: check.pair.ownerSecret,
        backfilledKeychain,
      };
    }

    return {
      ok: false,
      source: "onepassword",
      vaultStatus: opResult.status,
      recoveryRequired: true,
      reason:
        opResult.detail ??
        `Credentials missing from Keychain and unavailable in 1Password (${opResult.status}).`,
      appUrl: fallbackTarget.url,
      origin: fallbackTarget.origin,
      ownerSecret: null,
      backfilledKeychain: false,
    };
  }

  return {
    ok: false,
    source: "none",
    vaultStatus: "missing",
    recoveryRequired: true,
    reason: "Owner credentials were not found in macOS Keychain.",
    appUrl: fallbackTarget.url,
    origin: fallbackTarget.origin,
    ownerSecret: null,
    backfilledKeychain: false,
  };
}

export async function syncKeychainFromOnePassword(
  options: Omit<ResolveCredentialsOptions, "allowOnePasswordFallback" | "backfillKeychain"> = {},
): Promise<SyncVaultResult> {
  const opResult = await readOnePasswordItem({
    opBin: options.opBin,
    opAccount: options.opAccount,
    opVault: options.opVault,
    opItem: options.opItem,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
  });
  if (opResult.status !== "found" || !opResult.value) {
    return {
      ok: false,
      status: opResult.status,
      reason: opResult.detail ?? `1Password read failed (${opResult.status}).`,
      pair: null,
    };
  }
  const effectiveUrl = opResult.value.appUrl ?? DEFAULT_APP_URL;
  const effectiveOrigin =
    opResult.value.appOrigin ??
    (() => {
      try {
        return validateAppUrl(effectiveUrl).origin;
      } catch {
        return null;
      }
    })();
  const check = validateBoundStoredPair(
    effectiveUrl,
    effectiveOrigin,
    opResult.value.ownerSecret,
    null,
  );
  if (!check.ok) {
    return { ok: false, status: "error", reason: check.reason, pair: null };
  }

  const writeRes = await writeKeychainCredentialPair(check.pair, options);
  if (!writeRes.ok) {
    return {
      ok: false,
      status: writeRes.status,
      reason: writeRes.detail ?? "Keychain write failed.",
      pair: null,
    };
  }
  return { ok: true, status: "ok", reason: null, pair: check.pair };
}

export async function syncOnePasswordFromKeychain(
  options: Omit<ResolveCredentialsOptions, "allowOnePasswordFallback" | "backfillKeychain"> = {},
): Promise<SyncVaultResult> {
  const kcAtomic = await readKeychainPassword(KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, options);
  if (
    kcAtomic.status === "cancelled" ||
    kcAtomic.status === "denied" ||
    kcAtomic.status === "timeout" ||
    kcAtomic.status === "error"
  ) {
    return {
      ok: false,
      status: kcAtomic.status,
      reason: kcAtomic.detail ?? `Keychain read failed (${kcAtomic.status}).`,
      pair: null,
    };
  }

  let pair: CredentialPair | null = null;
  if (kcAtomic.status === "found" && kcAtomic.value) {
    const parsed = parseLegacyDesktopConfig(kcAtomic.value);
    if (!parsed) {
      return { ok: false, status: "error", reason: "Keychain desktop config JSON is malformed.", pair: null };
    }
    const check = validateBoundStoredPair(parsed.appUrl, parsed.origin, parsed.ownerSecret, null);
    if (!check.ok) {
      return { ok: false, status: "error", reason: check.reason, pair: null };
    }
    pair = check.pair;
  } else {
    const [kcSecret, kcUrl, kcOrigin] = await Promise.all([
      readKeychainPassword(KEYCHAIN_OWNER_SECRET_ACCOUNT, options),
      readKeychainPassword(KEYCHAIN_APP_URL_ACCOUNT, options),
      readKeychainPassword(KEYCHAIN_APP_ORIGIN_ACCOUNT, options),
    ]);
    const failed = [kcSecret, kcUrl, kcOrigin].find((r) => r.status !== "found");
    if (failed) {
      return {
        ok: false,
        status: failed.status,
        reason: failed.detail ?? `Keychain read failed (${failed.status}).`,
        pair: null,
      };
    }
    const check = validateBoundStoredPair(kcUrl.value, kcOrigin.value, kcSecret.value, null);
    if (!check.ok) {
      return { ok: false, status: "error", reason: check.reason, pair: null };
    }
    pair = check.pair;
  }

  const writeRes = await writeOnePasswordCredentials(pair, options);
  if (!writeRes.ok) {
    return {
      ok: false,
      status: writeRes.status,
      reason: writeRes.detail ?? "1Password write failed.",
      pair: null,
    };
  }
  return { ok: true, status: "ok", reason: null, pair };
}

export async function exchangeOwnerSession(options: {
  appUrl: string;
  ownerSecret: string;
  fetchImpl: FetchLike;
  verifyPath?: string;
}): Promise<SessionExchangeResult> {
  const validated = validateAppUrl(options.appUrl);
  const loginUrl = `${validated.origin}/api/auth/login`;
  const verifyPath = options.verifyPath ?? "/api/auth/session";

  let loginResponse: Response;
  try {
    loginResponse = await options.fetchImpl(loginUrl, {
      method: "POST",
      credentials: "include",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        origin: validated.origin,
      },
      body: JSON.stringify({ secret: options.ownerSecret }),
    });
  } catch (err) {
    return {
      authenticated: false,
      mode: "failed",
      status: 0,
      reason: redactSecrets(
        err instanceof Error ? err.message : "Login request rejected or redirected.",
        [options.ownerSecret],
      ),
    };
  }

  if (
    loginResponse.type === "opaqueredirect" ||
    (loginResponse.status >= 300 && loginResponse.status < 400)
  ) {
    return {
      authenticated: false,
      mode: "failed",
      status: loginResponse.status,
      reason: "Login request attempted an unexpected redirect.",
    };
  }

  if (loginResponse.status === 401 || loginResponse.status === 403) {
    return {
      authenticated: false,
      mode: "failed",
      status: loginResponse.status,
      reason: "Owner secret was rejected by server.",
    };
  }

  if (loginResponse.status === 404) {
    return {
      authenticated: false,
      mode: "bearer-fallback",
      status: 404,
      reason: "Login endpoint not available; using scoped bearer fallback on read endpoints.",
    };
  }

  if (!loginResponse.ok) {
    return {
      authenticated: false,
      mode: "failed",
      status: loginResponse.status,
      reason: `Login failed with HTTP ${loginResponse.status}.`,
    };
  }

  // Verify the server-issued session cookie works in this Electron session without Bearer.
  let verifyResponse: Response;
  try {
    verifyResponse = await options.fetchImpl(`${validated.origin}${verifyPath}`, {
      method: "GET",
      credentials: "include",
      redirect: "manual",
    });
  } catch (err) {
    return {
      authenticated: false,
      mode: "failed",
      status: 0,
      reason: redactSecrets(
        err instanceof Error ? err.message : "Session verification failed.",
        [options.ownerSecret],
      ),
    };
  }

  if (
    verifyResponse.type === "opaqueredirect" ||
    (verifyResponse.status >= 300 && verifyResponse.status < 400)
  ) {
    return {
      authenticated: false,
      mode: "failed",
      status: verifyResponse.status,
      reason: "Session verification attempted an unexpected redirect.",
    };
  }

  if (!verifyResponse.ok) {
    return {
      authenticated: false,
      mode: "failed",
      status: verifyResponse.status,
      reason: `Session cookie verification failed with HTTP ${verifyResponse.status}.`,
    };
  }

  try {
    const text = await verifyResponse.text();
    if (text.trim().length > 0) {
      const payload = JSON.parse(text) as { authenticated?: unknown; authMethod?: unknown };
      if (payload.authenticated === false) {
        return {
          authenticated: false,
          mode: "failed",
          status: verifyResponse.status,
          reason: "Session endpoint reported unauthenticated.",
        };
      }
      if (typeof payload.authMethod === "string" && payload.authMethod !== "cookie") {
        return {
          authenticated: false,
          mode: "failed",
          status: verifyResponse.status,
          reason: `Expected cookie session authMethod, got "${payload.authMethod}".`,
        };
      }
    }
  } catch {
    // Non-JSON 2xx response from custom verifyPath is still accepted when HTTP status is 2xx.
  }

  return {
    authenticated: true,
    mode: "cookie",
    status: verifyResponse.status,
    reason: null,
  };
}

export async function fetchProtectedReadEndpoint(options: {
  appUrl: string;
  endpointPath: string;
  queryString?: string;
  ownerSecret: string | null;
  authMode: "cookie" | "bearer-fallback";
  fetchImpl: FetchLike;
}): Promise<Response> {
  const validated = validateAppUrl(options.appUrl);
  if (!ALLOWED_READ_ENDPOINTS.has(options.endpointPath)) {
    throw new Error(`Disallowed Electron polling endpoint: ${options.endpointPath}`);
  }
  const suffix = options.queryString ? `?${options.queryString.replace(/^\?/, "")}` : "";
  const targetUrl = new URL(`${validated.origin}${options.endpointPath}${suffix}`);
  if (targetUrl.origin !== validated.origin) {
    throw new Error("Target URL origin mismatch.");
  }

  const headers: Record<string, string> = {};
  if (options.authMode === "bearer-fallback" && options.ownerSecret) {
    headers.authorization = `Bearer ${options.ownerSecret}`;
  }

  const response = await options.fetchImpl(targetUrl.toString(), {
    method: "GET",
    credentials: "include",
    redirect: "manual",
    headers,
  });

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw new Error(`Unexpected redirect (${response.status}) on ${options.endpointPath}.`);
  }

  return response;
}
