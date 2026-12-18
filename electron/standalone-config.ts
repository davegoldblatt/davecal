import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type * as CredentialsModule from "./credentials";
import type {
  CommandRunner,
  CredentialSource,
  VaultReadStatus,
} from "./credentials";

export const KEYCHAIN_STANDALONE_CONFIG_ACCOUNT = "DAVECAL_STANDALONE_CONFIG";
export const STANDALONE_CONFIG_FILENAME = "standalone-config.json";
export const DEFAULT_LOCAL_PORT = 3141;
export const MIN_OWNER_SECRET_LENGTH = 20;

export type DesktopMode = "unconfigured" | "local" | "cloud";

export type StandaloneConfigSource =
  | CredentialSource
  | "standalone-keychain"
  | "standalone-file"
  | "generated";

export type StandaloneStorageBackend = "keychain" | "file" | "env" | "none";

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface LocalSecrets {
  ownerSecret: string;
  envelopeKey: string;
  cronSecret: string;
}

export interface LocalModeConfig {
  googleClientId: string | null;
  googleClientSecret: string | null;
  skipOAuth: boolean;
  preferredPort: number;
}

export interface CloudModeConfig {
  appUrl: string;
  origin: string;
  ownerSecret: string;
}

export interface StoredStandaloneConfigV1 {
  version: 1;
  mode: DesktopMode;
  localSecrets: LocalSecrets;
  local: LocalModeConfig;
  cloud: CloudModeConfig | null;
}

export interface StandaloneConfigOptions {
  env?: Record<string, string | undefined>;
  dotEnvPath?: string | null;
  userDataDir?: string;
  service?: string;
  securityBin?: string;
  timeoutMs?: number;
  runner?: CommandRunner;
  safeStorage?: SafeStorageAdapter;
  allowOnePasswordFallback?: boolean;
}

export interface ResolvedStandaloneConfig {
  ok: boolean;
  mode: DesktopMode;
  source: StandaloneConfigSource;
  storageBackend: StandaloneStorageBackend;
  vaultStatus: VaultReadStatus | "ok";
  recoveryRequired: boolean;
  reason: string | null;
  localSecrets: LocalSecrets | null;
  local: LocalModeConfig | null;
  cloud: CloudModeConfig | null;
  appUrl: string | null;
  origin: string | null;
  ownerSecret: string | null;
}

export interface SaveLocalModeInput {
  googleClientId?: string | null;
  googleClientSecret?: string | null;
  skipOAuth?: boolean;
  useBundledOAuth?: boolean;
  preferredPort?: number;
}

export interface SaveCloudModeInput {
  appUrl: string;
  ownerSecret: string;
}

export interface SaveStandaloneConfigResult {
  ok: boolean;
  status: VaultReadStatus | "ok";
  storageBackend: StandaloneStorageBackend;
  recoveryRequired: boolean;
  reason: string | null;
  config: ResolvedStandaloneConfig | null;
}

let credentialsModulePromise: Promise<typeof CredentialsModule> | null = null;
const operationQueues = new Map<string, Promise<unknown>>();
let fileWriteSequence = 0;

function loadCredentialsModule(): Promise<typeof CredentialsModule> {
  if (!credentialsModulePromise) {
    const ext = import.meta.url.endsWith(".mjs") ? ".mjs" : ".ts";
    const specifier = `./credentials${ext}`;
    credentialsModulePromise = import(/* webpackIgnore: true */ specifier) as Promise<
      typeof CredentialsModule
    >;
  }
  return credentialsModulePromise;
}

function enqueueSerialized<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = operationQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = next.then(
    () => {
      if (operationQueues.get(queueKey) === cleanup) {
        operationQueues.delete(queueKey);
      }
    },
    () => {
      if (operationQueues.get(queueKey) === cleanup) {
        operationQueues.delete(queueKey);
      }
    },
  );
  operationQueues.set(queueKey, cleanup);
  return next;
}

export function isPlaceholderSecret(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    (trimmed.startsWith("<") && trimmed.endsWith(">")) ||
    /YOUR_GOOGLE_CLIENT_/i.test(trimmed) ||
    /^(?:replace[-_ ]?me|changeme|placeholder|todo)$/i.test(trimmed)
  );
}

export function isValidEnvelopeKeyBase64(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    return Buffer.from(trimmed, "base64").length === 32;
  } catch {
    return false;
  }
}

export function generateLocalSecrets(): LocalSecrets {
  return {
    ownerSecret: randomBytes(32).toString("base64url"),
    // Standard base64 decoding to 32 raw bytes matches getRequiredEnvelopeKey() in src/server/vault/crypto.ts.
    envelopeKey: randomBytes(32).toString("base64"),
    cronSecret: randomBytes(32).toString("base64url"),
  };
}

function validatePort(port: number | undefined, fallback = DEFAULT_LOCAL_PORT): number {
  if (port === undefined) return fallback;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Preferred local port must be an integer between 1024 and 65535.");
  }
  return port;
}

function validateNonEmptyCredentialToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  if (/[\r\n\0\s]/.test(trimmed)) {
    throw new Error(`${label} must not contain whitespace or control characters.`);
  }
  if (isPlaceholderSecret(trimmed)) {
    throw new Error(`${label} cannot be a placeholder value.`);
  }
  return trimmed;
}

function validateOwnerSecretInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_OWNER_SECRET_LENGTH) {
    throw new Error(`Owner secret must be at least ${MIN_OWNER_SECRET_LENGTH} characters.`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Owner secret must not contain newlines or null bytes.");
  }
  if (isPlaceholderSecret(trimmed)) {
    throw new Error("Owner secret cannot be a placeholder value.");
  }
  return trimmed;
}

function isValidSecretToken(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.trim().length >= MIN_OWNER_SECRET_LENGTH &&
    !/[\r\n\0]/.test(raw.trim()) &&
    !isPlaceholderSecret(raw)
  );
}

function parseStoredStandaloneConfig(
  rawJson: string,
  validateAppUrl: typeof CredentialsModule.validateAppUrl,
): StoredStandaloneConfigV1 | null {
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
  if (record.version !== 1) return null;

  const mode = record.mode;
  if (mode !== "unconfigured" && mode !== "local" && mode !== "cloud") {
    return null;
  }

  const rawSecrets = record.localSecrets;
  if (!rawSecrets || typeof rawSecrets !== "object" || Array.isArray(rawSecrets)) {
    return null;
  }
  const secObj = rawSecrets as Record<string, unknown>;
  if (
    !isValidSecretToken(secObj.ownerSecret) ||
    !isValidSecretToken(secObj.cronSecret) ||
    typeof secObj.envelopeKey !== "string" ||
    !isValidEnvelopeKeyBase64(secObj.envelopeKey)
  ) {
    return null;
  }
  const localSecrets: LocalSecrets = {
    ownerSecret: secObj.ownerSecret.trim(),
    envelopeKey: secObj.envelopeKey.trim(),
    cronSecret: secObj.cronSecret.trim(),
  };

  const rawLocal = record.local;
  if (!rawLocal || typeof rawLocal !== "object" || Array.isArray(rawLocal)) {
    return null;
  }
  const localObj = rawLocal as Record<string, unknown>;
  const googleClientId =
    typeof localObj.googleClientId === "string" && localObj.googleClientId.trim().length > 0
      ? localObj.googleClientId.trim()
      : null;
  const googleClientSecret =
    typeof localObj.googleClientSecret === "string" && localObj.googleClientSecret.trim().length > 0
      ? localObj.googleClientSecret.trim()
      : null;
  if (
    (googleClientId && !googleClientSecret) ||
    (!googleClientId && googleClientSecret) ||
    (googleClientId && isPlaceholderSecret(googleClientId)) ||
    (googleClientSecret && isPlaceholderSecret(googleClientSecret))
  ) {
    return null;
  }
  const skipOAuth = Boolean(localObj.skipOAuth);
  const preferredPortRaw =
    typeof localObj.preferredPort === "number" ? localObj.preferredPort : DEFAULT_LOCAL_PORT;
  if (!Number.isInteger(preferredPortRaw) || preferredPortRaw < 1024 || preferredPortRaw > 65535) {
    return null;
  }
  const local: LocalModeConfig = {
    googleClientId,
    googleClientSecret,
    skipOAuth,
    preferredPort: preferredPortRaw,
  };

  let cloud: CloudModeConfig | null = null;
  if (record.cloud !== null && record.cloud !== undefined) {
    if (typeof record.cloud !== "object" || Array.isArray(record.cloud)) {
      return null;
    }
    const cloudObj = record.cloud as Record<string, unknown>;
    if (
      typeof cloudObj.appUrl !== "string" ||
      typeof cloudObj.origin !== "string" ||
      !isValidSecretToken(cloudObj.ownerSecret)
    ) {
      return null;
    }
    let validated: CredentialsModule.ValidatedAppUrl;
    try {
      validated = validateAppUrl(cloudObj.appUrl);
    } catch {
      return null;
    }
    if (cloudObj.origin.trim() !== validated.origin) {
      return null;
    }
    cloud = {
      appUrl: validated.url,
      origin: validated.origin,
      ownerSecret: cloudObj.ownerSecret.trim(),
    };
  }

  if (mode === "cloud" && !cloud) {
    return null;
  }

  return {
    version: 1,
    mode,
    localSecrets,
    local,
    cloud,
  };
}

function getFallbackConfigFilePath(userDataDir: string | undefined): string | null {
  const trimmed = userDataDir?.trim();
  if (!trimmed) return null;
  return path.join(trimmed, STANDALONE_CONFIG_FILENAME);
}

type FallbackFileReadResult =
  | { status: "missing" }
  | { status: "found"; config: StoredStandaloneConfigV1; sealed: boolean }
  | { status: "denied" | "error"; detail: string };

function readFallbackConfigFile(
  filePath: string | null,
  safeStorage: SafeStorageAdapter | undefined,
  validateAppUrl: typeof CredentialsModule.validateAppUrl,
): FallbackFileReadResult {
  if (!filePath || !existsSync(filePath)) {
    return { status: "missing" };
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      status: "error",
      detail: err instanceof Error ? err.message : "Unable to read standalone config file.",
    };
  }

  let outer: unknown;
  try {
    outer = JSON.parse(rawText);
  } catch {
    return { status: "error", detail: "Standalone config file contains invalid JSON." };
  }

  if (!outer || typeof outer !== "object" || Array.isArray(outer)) {
    return { status: "error", detail: "Standalone config file has an invalid structure." };
  }

  const outerRecord = outer as Record<string, unknown>;
  const isSealed = outerRecord.sealed === true;
  let payloadJson = rawText;

  if (isSealed) {
    if (typeof outerRecord.ciphertextBase64 !== "string" || !outerRecord.ciphertextBase64.trim()) {
      return { status: "error", detail: "Sealed standalone config file is malformed." };
    }
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      return {
        status: "denied",
        detail: "Encrypted standalone config cannot be decrypted while secure storage is unavailable.",
      };
    }
    try {
      const cipherBuf = Buffer.from(outerRecord.ciphertextBase64, "base64");
      payloadJson = safeStorage.decryptString(cipherBuf);
    } catch {
      return {
        status: "denied",
        detail: "Failed to decrypt sealed standalone config file.",
      };
    }
  }

  const parsed = parseStoredStandaloneConfig(payloadJson, validateAppUrl);
  if (!parsed) {
    return {
      status: "error",
      detail: "Standalone config file is malformed or missing required fields.",
    };
  }
  return { status: "found", config: parsed, sealed: isSealed };
}

function writeFallbackConfigFileAtomic(
  filePath: string,
  config: StoredStandaloneConfigV1,
  safeStorage: SafeStorageAdapter | undefined,
  requireSealed = false,
): { ok: true } | { ok: false; detail: string } {
  const dir = path.dirname(filePath);
  const serializedPlain = JSON.stringify(config);
  let serializedOut = serializedPlain;

  let encryptionAvailable = false;
  if (safeStorage) {
    try {
      encryptionAvailable = Boolean(safeStorage.isEncryptionAvailable());
    } catch {
      encryptionAvailable = false;
    }
  }

  if (requireSealed && !encryptionAvailable) {
    return {
      ok: false,
      detail:
        "Refusing to overwrite sealed standalone config with plaintext while secure storage is unavailable.",
    };
  }

  if (safeStorage && encryptionAvailable) {
    try {
      const encrypted = safeStorage.encryptString(serializedPlain);
      serializedOut = JSON.stringify({
        version: 1,
        sealed: true,
        ciphertextBase64: encrypted.toString("base64"),
      });
    } catch {
      if (requireSealed) {
        return {
          ok: false,
          detail:
            "Refusing to overwrite sealed standalone config with plaintext after secure storage encryption failed.",
        };
      }
      // Initial creation or previously unsealed file falls back to 0600 JSON.
      serializedOut = serializedPlain;
    }
  }

  const tmpPath = `${filePath}.tmp-${process.pid}-${++fileWriteSequence}`;
  let renamed = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, serializedOut, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    renamed = true;
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : "Failed writing standalone config file.",
    };
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}

function toResolvedFromStored(
  stored: StoredStandaloneConfigV1,
  source: StandaloneConfigSource,
  storageBackend: StandaloneStorageBackend,
  expectedOrigin: string | null,
): ResolvedStandaloneConfig {
  if (expectedOrigin) {
    if (stored.mode !== "cloud" || !stored.cloud || stored.cloud.origin !== expectedOrigin) {
      return {
        ok: false,
        mode: stored.mode,
        source,
        storageBackend,
        vaultStatus: "error",
        recoveryRequired: true,
        reason: `Stored desktop configuration does not match requested origin "${expectedOrigin}".`,
        localSecrets: null,
        local: null,
        cloud: null,
        appUrl: null,
        origin: null,
        ownerSecret: null,
      };
    }
  }

  if (stored.mode === "cloud" && stored.cloud) {
    return {
      ok: true,
      mode: "cloud",
      source,
      storageBackend,
      vaultStatus: "ok",
      recoveryRequired: false,
      reason: null,
      localSecrets: stored.localSecrets,
      local: stored.local,
      cloud: stored.cloud,
      appUrl: stored.cloud.appUrl,
      origin: stored.cloud.origin,
      ownerSecret: stored.cloud.ownerSecret,
    };
  }

  const localOrigin = `http://localhost:${stored.local.preferredPort}`;
  return {
    ok: true,
    mode: stored.mode,
    source,
    storageBackend,
    vaultStatus: "ok",
    recoveryRequired: false,
    reason: null,
    localSecrets: stored.localSecrets,
    local: stored.local,
    cloud: stored.cloud,
    appUrl: localOrigin,
    origin: localOrigin,
    ownerSecret: stored.localSecrets.ownerSecret,
  };
}

function buildRecoveryFailure(params: {
  source: StandaloneConfigSource;
  storageBackend: StandaloneStorageBackend;
  vaultStatus: VaultReadStatus;
  reason: string;
}): ResolvedStandaloneConfig {
  return {
    ok: false,
    mode: "unconfigured",
    source: params.source,
    storageBackend: params.storageBackend,
    vaultStatus: params.vaultStatus,
    recoveryRequired: true,
    reason: params.reason,
    localSecrets: null,
    local: null,
    cloud: null,
    appUrl: null,
    origin: null,
    ownerSecret: null,
  };
}

async function resolveEnvConstraints(
  creds: typeof CredentialsModule,
  effectiveEnv: Record<string, string | undefined>,
): Promise<
  | { kind: "none" }
  | { kind: "complete-env"; resolved: ResolvedStandaloneConfig }
  | { kind: "expected-origin"; expectedOrigin: string }
  | { kind: "error"; resolved: ResolvedStandaloneConfig }
> {
  const envUrlRaw = effectiveEnv.DAVECAL_APP_URL?.trim() || "";
  const envOriginRaw = effectiveEnv.DAVECAL_APP_ORIGIN?.trim() || "";
  const envSecretRaw = effectiveEnv.DAVECAL_OWNER_SECRET?.trim() || "";

  if (!envUrlRaw && !envOriginRaw && !envSecretRaw) {
    return { kind: "none" };
  }

  let validatedUrl: CredentialsModule.ValidatedAppUrl | null = null;
  if (envUrlRaw) {
    try {
      validatedUrl = creds.validateAppUrl(envUrlRaw);
    } catch (err) {
      return {
        kind: "error",
        resolved: buildRecoveryFailure({
          source: "env",
          storageBackend: "env",
          vaultStatus: "error",
          reason: err instanceof Error ? err.message : "Invalid DAVECAL_APP_URL.",
        }),
      };
    }
  }

  let validatedOrigin: string | null = null;
  if (envOriginRaw) {
    try {
      const parsedOrigin = creds.validateAppUrl(envOriginRaw);
      if (parsedOrigin.url !== parsedOrigin.origin) {
        throw new Error(`DAVECAL_APP_ORIGIN must be an origin without path: ${envOriginRaw}`);
      }
      validatedOrigin = parsedOrigin.origin;
    } catch (err) {
      return {
        kind: "error",
        resolved: buildRecoveryFailure({
          source: "env",
          storageBackend: "env",
          vaultStatus: "error",
          reason: err instanceof Error ? err.message : "Invalid DAVECAL_APP_ORIGIN.",
        }),
      };
    }
  }

  if (validatedUrl && validatedOrigin && validatedUrl.origin !== validatedOrigin) {
    return {
      kind: "error",
      resolved: buildRecoveryFailure({
        source: "env",
        storageBackend: "env",
        vaultStatus: "error",
        reason: `DAVECAL_APP_ORIGIN (${validatedOrigin}) does not match DAVECAL_APP_URL (${validatedUrl.origin}).`,
      }),
    };
  }

  if (envSecretRaw) {
    const target = validatedUrl ?? creds.validateAppUrl(creds.DEFAULT_APP_URL);
    if (validatedOrigin && validatedOrigin !== target.origin) {
      return {
        kind: "error",
        resolved: buildRecoveryFailure({
          source: "env",
          storageBackend: "env",
          vaultStatus: "error",
          reason: `DAVECAL_APP_ORIGIN (${validatedOrigin}) does not match target origin (${target.origin}).`,
        }),
      };
    }
    return {
      kind: "complete-env",
      resolved: {
        ok: true,
        mode: "cloud",
        source: "env",
        storageBackend: "env",
        vaultStatus: "ok",
        recoveryRequired: false,
        reason: null,
        localSecrets: null,
        local: null,
        cloud: {
          appUrl: target.url,
          origin: target.origin,
          ownerSecret: envSecretRaw,
        },
        appUrl: target.url,
        origin: target.origin,
        ownerSecret: envSecretRaw,
      },
    };
  }

  return {
    kind: "expected-origin",
    expectedOrigin: validatedUrl ? validatedUrl.origin : validatedOrigin!,
  };
}

type ExistingAuthoritativeState =
  | {
      status: "found";
      backend: "file" | "keychain";
      config: StoredStandaloneConfigV1;
      sealedFile: boolean;
    }
  | {
      status: "missing";
      legacyCloud: CloudModeConfig | null;
    }
  | {
      status: "recovery";
      backend: "file" | "keychain";
      vaultStatus: VaultReadStatus;
      reason: string;
    };

async function loadAuthoritativeStateForMutation(
  creds: typeof CredentialsModule,
  options: StandaloneConfigOptions,
  effectiveEnv: Record<string, string | undefined>,
  service: string,
): Promise<ExistingAuthoritativeState> {
  const filePath = getFallbackConfigFilePath(options.userDataDir);
  const fileRes = readFallbackConfigFile(filePath, options.safeStorage, creds.validateAppUrl);
  if (fileRes.status === "found") {
    return {
      status: "found",
      backend: "file",
      config: fileRes.config,
      sealedFile: fileRes.sealed,
    };
  }
  if (fileRes.status === "denied" || fileRes.status === "error") {
    return {
      status: "recovery",
      backend: "file",
      vaultStatus: fileRes.status,
      reason: fileRes.detail,
    };
  }

  const kcOpts = {
    service,
    env: effectiveEnv,
    securityBin: options.securityBin,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
  };

  const kcStandalone = await creds.readKeychainPassword(
    KEYCHAIN_STANDALONE_CONFIG_ACCOUNT,
    kcOpts,
  );
  if (
    kcStandalone.status === "cancelled" ||
    kcStandalone.status === "denied" ||
    kcStandalone.status === "timeout" ||
    kcStandalone.status === "error"
  ) {
    return {
      status: "recovery",
      backend: "keychain",
      vaultStatus: kcStandalone.status,
      reason: kcStandalone.detail ?? `Keychain lookup failed (${kcStandalone.status}).`,
    };
  }

  if (kcStandalone.status === "found" && kcStandalone.value) {
    const parsed = parseStoredStandaloneConfig(kcStandalone.value, creds.validateAppUrl);
    if (!parsed) {
      return {
        status: "recovery",
        backend: "keychain",
        vaultStatus: "error",
        reason: "Stored standalone desktop config in Keychain is malformed.",
      };
    }
    return { status: "found", backend: "keychain", config: parsed, sealedFile: false };
  }

  // Standalone config absent in Keychain: check legacy desktop Keychain items before creating fresh state.
  const legacy = await creds.resolveDesktopCredentials({
    env: {},
    service,
    securityBin: options.securityBin,
    timeoutMs: options.timeoutMs,
    runner: options.runner,
    allowOnePasswordFallback: false,
    backfillKeychain: false,
  });

  if (legacy.ok && legacy.ownerSecret) {
    // Only inherit legacy cloud pair when its ownerSecret passes v1 standalone validation.
    const validLegacyCloud = isValidSecretToken(legacy.ownerSecret)
      ? {
          appUrl: legacy.appUrl,
          origin: legacy.origin,
          ownerSecret: legacy.ownerSecret.trim(),
        }
      : null;
    return {
      status: "missing",
      legacyCloud: validLegacyCloud,
    };
  }

  if (legacy.vaultStatus !== "missing") {
    return {
      status: "recovery",
      backend: "keychain",
      vaultStatus: legacy.vaultStatus === "ok" ? "error" : legacy.vaultStatus,
      reason: legacy.reason ?? `Legacy Keychain lookup failed (${legacy.vaultStatus}).`,
    };
  }

  return { status: "missing", legacyCloud: null };
}

async function persistAuthoritativeConfig(
  creds: typeof CredentialsModule,
  config: StoredStandaloneConfigV1,
  preferredBackend: "file" | "keychain" | "initial",
  options: StandaloneConfigOptions,
  effectiveEnv: Record<string, string | undefined>,
  service: string,
  requireSealedFile = false,
): Promise<
  | { ok: true; backend: "file" | "keychain" }
  | { ok: false; backend: "file" | "keychain"; status: VaultReadStatus; detail: string }
> {
  const filePath = getFallbackConfigFilePath(options.userDataDir);

  if (preferredBackend === "file") {
    if (!filePath) {
      return {
        ok: false,
        backend: "file",
        status: "error",
        detail: "userDataDir is required to update fallback standalone config file.",
      };
    }
    const writeRes = writeFallbackConfigFileAtomic(
      filePath,
      config,
      options.safeStorage,
      requireSealedFile,
    );
    if (!writeRes.ok) {
      return { ok: false, backend: "file", status: "error", detail: writeRes.detail };
    }
    return { ok: true, backend: "file" };
  }

  const kcWrite = await creds.writeKeychainPassword(
    KEYCHAIN_STANDALONE_CONFIG_ACCOUNT,
    JSON.stringify(config),
    {
      service,
      env: effectiveEnv,
      securityBin: options.securityBin,
      timeoutMs: options.timeoutMs,
      runner: options.runner,
    },
  );
  if (kcWrite.ok) {
    return { ok: true, backend: "keychain" };
  }

  // Only fall back to creating the 0600 file when no authoritative Keychain record existed yet.
  if (preferredBackend === "initial" && filePath) {
    const writeRes = writeFallbackConfigFileAtomic(filePath, config, options.safeStorage);
    if (writeRes.ok) {
      return { ok: true, backend: "file" };
    }
    return {
      ok: false,
      backend: "file",
      status: "error",
      detail: `Keychain write failed (${kcWrite.detail ?? kcWrite.status}) and fallback file write failed (${writeRes.detail}).`,
    };
  }

  return {
    ok: false,
    backend: "keychain",
    status: kcWrite.status === "ok" ? "error" : kcWrite.status,
    detail: kcWrite.detail ?? `Keychain write failed (${kcWrite.status}).`,
  };
}

export async function resolveStandaloneDesktopConfig(
  options: StandaloneConfigOptions = {},
): Promise<ResolvedStandaloneConfig> {
  const creds = await loadCredentialsModule();
  const effectiveEnv = creds.resolveEffectiveDesktopEnv({
    baseEnv: options.env ?? process.env,
    dotEnvPath: options.dotEnvPath,
  });
  const service = creds.resolveKeychainService({
    service: options.service,
    env: effectiveEnv,
  });
  const queueKey = service;

  return enqueueSerialized(queueKey, async () => {
    // 1. Explicit env overrides or unpackaged dev .env.local.
    const envCheck = await resolveEnvConstraints(creds, effectiveEnv);
    if (envCheck.kind === "complete-env" || envCheck.kind === "error") {
      return envCheck.resolved;
    }
    const expectedOrigin = envCheck.kind === "expected-origin" ? envCheck.expectedOrigin : null;

    // 2. Authoritative fallback file (<userDataDir>/standalone-config.json) when present.
    const filePath = getFallbackConfigFilePath(options.userDataDir);
    const fileRes = readFallbackConfigFile(filePath, options.safeStorage, creds.validateAppUrl);
    if (fileRes.status === "found") {
      return toResolvedFromStored(fileRes.config, "standalone-file", "file", expectedOrigin);
    }
    if (fileRes.status === "denied" || fileRes.status === "error") {
      return buildRecoveryFailure({
        source: "standalone-file",
        storageBackend: "file",
        vaultStatus: fileRes.status,
        reason: fileRes.detail,
      });
    }

    // 3. Stored DAVECAL_STANDALONE_CONFIG in Keychain.
    const kcOpts = {
      service,
      env: effectiveEnv,
      securityBin: options.securityBin,
      timeoutMs: options.timeoutMs,
      runner: options.runner,
    };
    const kcStandalone = await creds.readKeychainPassword(
      KEYCHAIN_STANDALONE_CONFIG_ACCOUNT,
      kcOpts,
    );
    if (
      kcStandalone.status === "cancelled" ||
      kcStandalone.status === "denied" ||
      kcStandalone.status === "timeout" ||
      kcStandalone.status === "error"
    ) {
      return buildRecoveryFailure({
        source: "standalone-keychain",
        storageBackend: "keychain",
        vaultStatus: kcStandalone.status,
        reason: kcStandalone.detail ?? `Keychain lookup failed (${kcStandalone.status}).`,
      });
    }
    if (kcStandalone.status === "found" && kcStandalone.value) {
      const parsed = parseStoredStandaloneConfig(kcStandalone.value, creds.validateAppUrl);
      if (!parsed) {
        return buildRecoveryFailure({
          source: "standalone-keychain",
          storageBackend: "keychain",
          vaultStatus: "error",
          reason: "Stored standalone desktop config in Keychain is malformed.",
        });
      }
      return toResolvedFromStored(parsed, "standalone-keychain", "keychain", expectedOrigin);
    }

    // 4. Existing legacy Keychain credentials -> automatically map to "cloud" mode (zero onboarding).
    const legacy = await creds.resolveDesktopCredentials({
      env: effectiveEnv,
      service,
      securityBin: options.securityBin,
      timeoutMs: options.timeoutMs,
      runner: options.runner,
      allowOnePasswordFallback: options.allowOnePasswordFallback ?? false,
      backfillKeychain: false,
    });
    if (legacy.ok && legacy.ownerSecret) {
      return {
        ok: true,
        mode: "cloud",
        source: legacy.source,
        storageBackend: "keychain",
        vaultStatus: "ok",
        recoveryRequired: false,
        reason: null,
        localSecrets: null,
        local: null,
        cloud: {
          appUrl: legacy.appUrl,
          origin: legacy.origin,
          ownerSecret: legacy.ownerSecret,
        },
        appUrl: legacy.appUrl,
        origin: legacy.origin,
        ownerSecret: legacy.ownerSecret,
      };
    }

    if (legacy.vaultStatus !== "missing") {
      return buildRecoveryFailure({
        source: legacy.source,
        storageBackend: "keychain",
        vaultStatus: legacy.vaultStatus === "ok" ? "error" : legacy.vaultStatus,
        reason: legacy.reason ?? `Keychain credential lookup failed (${legacy.vaultStatus}).`,
      });
    }

    if (expectedOrigin) {
      return buildRecoveryFailure({
        source: "none",
        storageBackend: "keychain",
        vaultStatus: "missing",
        reason: `Owner credentials for "${expectedOrigin}" were not found in macOS Keychain.`,
      });
    }

    // 5. Truly fresh installation: auto-generate and persist stable 256-bit local secrets.
    const initialConfig: StoredStandaloneConfigV1 = {
      version: 1,
      mode: "unconfigured",
      localSecrets: generateLocalSecrets(),
      local: {
        googleClientId: null,
        googleClientSecret: null,
        skipOAuth: false,
        preferredPort: DEFAULT_LOCAL_PORT,
      },
      cloud: null,
    };

    const persisted = await persistAuthoritativeConfig(
      creds,
      initialConfig,
      "initial",
      options,
      effectiveEnv,
      service,
    );
    if (!persisted.ok) {
      return buildRecoveryFailure({
        source: "generated",
        storageBackend: persisted.backend,
        vaultStatus: persisted.status,
        reason: `Unable to persist initial local secrets: ${persisted.detail}`,
      });
    }

    return toResolvedFromStored(initialConfig, "generated", persisted.backend, null);
  });
}

export async function saveLocalModeConfig(
  input: SaveLocalModeInput,
  options: StandaloneConfigOptions = {},
): Promise<SaveStandaloneConfigResult> {
  const creds = await loadCredentialsModule();
  const effectiveEnv = creds.resolveEffectiveDesktopEnv({
    baseEnv: options.env ?? process.env,
    dotEnvPath: options.dotEnvPath,
  });
  const service = creds.resolveKeychainService({
    service: options.service,
    env: effectiveEnv,
  });
  const queueKey = service;

  let validatedPort: number | undefined;
  let validatedClientId: string | null = null;
  let validatedClientSecret: string | null = null;
  let skipOAuth = Boolean(input.skipOAuth);
  const useBundledOAuth = Boolean(input.useBundledOAuth);

  try {
    if (input.preferredPort !== undefined) {
      validatedPort = validatePort(input.preferredPort);
    }
    const rawId = typeof input.googleClientId === "string" ? input.googleClientId.trim() : "";
    const rawSecret =
      typeof input.googleClientSecret === "string" ? input.googleClientSecret.trim() : "";

    if ((skipOAuth || useBundledOAuth) && !rawId && !rawSecret) {
      validatedClientId = null;
      validatedClientSecret = null;
      if (useBundledOAuth) {
        skipOAuth = false;
      }
    } else if (!rawId && !rawSecret) {
      throw new Error(
        "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required unless skipOAuth is enabled.",
      );
    } else if (!rawId || !rawSecret) {
      throw new Error("Both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be provided together.");
    } else {
      validatedClientId = validateNonEmptyCredentialToken(rawId, "GOOGLE_CLIENT_ID");
      validatedClientSecret = validateNonEmptyCredentialToken(rawSecret, "GOOGLE_CLIENT_SECRET");
      skipOAuth = false;
    }
  } catch (err) {
    return {
      ok: false,
      status: "error",
      storageBackend: "none",
      recoveryRequired: false,
      reason: err instanceof Error ? err.message : "Invalid local mode configuration.",
      config: null,
    };
  }

  return enqueueSerialized(queueKey, async () => {
    const existing = await loadAuthoritativeStateForMutation(creds, options, effectiveEnv, service);
    if (existing.status === "recovery") {
      return {
        ok: false,
        status: existing.vaultStatus,
        storageBackend: existing.backend,
        recoveryRequired: true,
        reason: existing.reason,
        config: null,
      };
    }

    const baseSecrets =
      existing.status === "found" ? existing.config.localSecrets : generateLocalSecrets();
    const basePort =
      existing.status === "found" ? existing.config.local.preferredPort : DEFAULT_LOCAL_PORT;
    const preservedCloud =
      existing.status === "found" ? existing.config.cloud : existing.legacyCloud;

    const nextStored: StoredStandaloneConfigV1 = {
      version: 1,
      mode: "local",
      localSecrets: baseSecrets,
      local: {
        googleClientId: validatedClientId,
        googleClientSecret: validatedClientSecret,
        skipOAuth,
        preferredPort: validatedPort ?? basePort,
      },
      cloud: preservedCloud,
    };

    const preferredBackend = existing.status === "found" ? existing.backend : "initial";
    const requireSealedFile = existing.status === "found" && existing.sealedFile;
    const persisted = await persistAuthoritativeConfig(
      creds,
      nextStored,
      preferredBackend,
      options,
      effectiveEnv,
      service,
      requireSealedFile,
    );
    if (!persisted.ok) {
      return {
        ok: false,
        status: persisted.status,
        storageBackend: persisted.backend,
        recoveryRequired: true,
        reason: persisted.detail,
        config: null,
      };
    }

    const source = persisted.backend === "file" ? "standalone-file" : "standalone-keychain";
    return {
      ok: true,
      status: "ok",
      storageBackend: persisted.backend,
      recoveryRequired: false,
      reason: null,
      config: toResolvedFromStored(nextStored, source, persisted.backend, null),
    };
  });
}

export async function clearLocalCustomOAuthConfig(
  input: { preferredPort?: number } = {},
  options: StandaloneConfigOptions = {},
): Promise<SaveStandaloneConfigResult> {
  const creds = await loadCredentialsModule();
  const effectiveEnv = creds.resolveEffectiveDesktopEnv({
    baseEnv: options.env ?? process.env,
    dotEnvPath: options.dotEnvPath,
  });
  const service = creds.resolveKeychainService({
    service: options.service,
    env: effectiveEnv,
  });
  const queueKey = service;

  let validatedPort: number | undefined;
  try {
    if (input.preferredPort !== undefined) {
      validatedPort = validatePort(input.preferredPort);
    }
  } catch (err) {
    return {
      ok: false,
      status: "error",
      storageBackend: "none",
      recoveryRequired: false,
      reason: err instanceof Error ? err.message : "Invalid local port.",
      config: null,
    };
  }

  return enqueueSerialized(queueKey, async () => {
    const existing = await loadAuthoritativeStateForMutation(creds, options, effectiveEnv, service);
    if (existing.status === "recovery") {
      return {
        ok: false,
        status: existing.vaultStatus,
        storageBackend: existing.backend,
        recoveryRequired: true,
        reason: existing.reason,
        config: null,
      };
    }

    const baseSecrets =
      existing.status === "found" ? existing.config.localSecrets : generateLocalSecrets();
    const baseMode: DesktopMode =
      existing.status === "found"
        ? existing.config.mode
        : existing.legacyCloud
          ? "cloud"
          : "unconfigured";
    const basePort =
      existing.status === "found" ? existing.config.local.preferredPort : DEFAULT_LOCAL_PORT;
    const preservedCloud =
      existing.status === "found" ? existing.config.cloud : existing.legacyCloud;

    const nextStored: StoredStandaloneConfigV1 = {
      version: 1,
      mode: baseMode,
      localSecrets: baseSecrets,
      local: {
        googleClientId: null,
        googleClientSecret: null,
        skipOAuth: false,
        preferredPort: validatedPort ?? basePort,
      },
      cloud: preservedCloud,
    };

    const preferredBackend = existing.status === "found" ? existing.backend : "initial";
    const requireSealedFile = existing.status === "found" && existing.sealedFile;
    const persisted = await persistAuthoritativeConfig(
      creds,
      nextStored,
      preferredBackend,
      options,
      effectiveEnv,
      service,
      requireSealedFile,
    );
    if (!persisted.ok) {
      return {
        ok: false,
        status: persisted.status,
        storageBackend: persisted.backend,
        recoveryRequired: true,
        reason: persisted.detail,
        config: null,
      };
    }

    const source = persisted.backend === "file" ? "standalone-file" : "standalone-keychain";
    return {
      ok: true,
      status: "ok",
      storageBackend: persisted.backend,
      recoveryRequired: false,
      reason: null,
      config: toResolvedFromStored(nextStored, source, persisted.backend, null),
    };
  });
}

export async function restoreUnconfiguredModeConfig(
  options: StandaloneConfigOptions = {},
): Promise<SaveStandaloneConfigResult> {
  const creds = await loadCredentialsModule();
  const effectiveEnv = creds.resolveEffectiveDesktopEnv({
    baseEnv: options.env ?? process.env,
    dotEnvPath: options.dotEnvPath,
  });
  const service = creds.resolveKeychainService({
    service: options.service,
    env: effectiveEnv,
  });
  const queueKey = service;

  return enqueueSerialized(queueKey, async () => {
    const existing = await loadAuthoritativeStateForMutation(creds, options, effectiveEnv, service);
    if (existing.status === "recovery") {
      return {
        ok: false,
        status: existing.vaultStatus,
        storageBackend: existing.backend,
        recoveryRequired: true,
        reason: existing.reason,
        config: null,
      };
    }

    const baseSecrets =
      existing.status === "found" ? existing.config.localSecrets : generateLocalSecrets();
    const baseLocal: LocalModeConfig =
      existing.status === "found"
        ? existing.config.local
        : {
            googleClientId: null,
            googleClientSecret: null,
            skipOAuth: false,
            preferredPort: DEFAULT_LOCAL_PORT,
          };
    const preservedCloud =
      existing.status === "found" ? existing.config.cloud : existing.legacyCloud;

    const nextStored: StoredStandaloneConfigV1 = {
      version: 1,
      mode: "unconfigured",
      localSecrets: baseSecrets,
      local: baseLocal,
      cloud: preservedCloud,
    };

    const preferredBackend = existing.status === "found" ? existing.backend : "initial";
    const requireSealedFile = existing.status === "found" && existing.sealedFile;
    const persisted = await persistAuthoritativeConfig(
      creds,
      nextStored,
      preferredBackend,
      options,
      effectiveEnv,
      service,
      requireSealedFile,
    );
    if (!persisted.ok) {
      return {
        ok: false,
        status: persisted.status,
        storageBackend: persisted.backend,
        recoveryRequired: true,
        reason: persisted.detail,
        config: null,
      };
    }

    const source = persisted.backend === "file" ? "standalone-file" : "standalone-keychain";
    return {
      ok: true,
      status: "ok",
      storageBackend: persisted.backend,
      recoveryRequired: false,
      reason: null,
      config: toResolvedFromStored(nextStored, source, persisted.backend, null),
    };
  });
}

export async function saveCloudModeConfig(
  input: SaveCloudModeInput,
  options: StandaloneConfigOptions = {},
): Promise<SaveStandaloneConfigResult> {
  const creds = await loadCredentialsModule();
  const effectiveEnv = creds.resolveEffectiveDesktopEnv({
    baseEnv: options.env ?? process.env,
    dotEnvPath: options.dotEnvPath,
  });
  const service = creds.resolveKeychainService({
    service: options.service,
    env: effectiveEnv,
  });
  const queueKey = service;

  let validatedUrl: CredentialsModule.ValidatedAppUrl;
  let validatedSecret: string;
  try {
    validatedUrl = creds.validateAppUrl(input.appUrl);
    validatedSecret = validateOwnerSecretInput(input.ownerSecret);
  } catch (err) {
    return {
      ok: false,
      status: "error",
      storageBackend: "none",
      recoveryRequired: false,
      reason: err instanceof Error ? err.message : "Invalid cloud mode configuration.",
      config: null,
    };
  }

  return enqueueSerialized(queueKey, async () => {
    const existing = await loadAuthoritativeStateForMutation(creds, options, effectiveEnv, service);
    if (existing.status === "recovery") {
      return {
        ok: false,
        status: existing.vaultStatus,
        storageBackend: existing.backend,
        recoveryRequired: true,
        reason: existing.reason,
        config: null,
      };
    }

    const baseSecrets =
      existing.status === "found" ? existing.config.localSecrets : generateLocalSecrets();
    const preservedLocal: LocalModeConfig =
      existing.status === "found"
        ? existing.config.local
        : {
            googleClientId: null,
            googleClientSecret: null,
            skipOAuth: false,
            preferredPort: DEFAULT_LOCAL_PORT,
          };

    const nextStored: StoredStandaloneConfigV1 = {
      version: 1,
      mode: "cloud",
      localSecrets: baseSecrets,
      local: preservedLocal,
      cloud: {
        appUrl: validatedUrl.url,
        origin: validatedUrl.origin,
        ownerSecret: validatedSecret,
      },
    };

    const preferredBackend = existing.status === "found" ? existing.backend : "initial";
    const requireSealedFile = existing.status === "found" && existing.sealedFile;
    const persisted = await persistAuthoritativeConfig(
      creds,
      nextStored,
      preferredBackend,
      options,
      effectiveEnv,
      service,
      requireSealedFile,
    );
    if (!persisted.ok) {
      return {
        ok: false,
        status: persisted.status,
        storageBackend: persisted.backend,
        recoveryRequired: true,
        reason: persisted.detail,
        config: null,
      };
    }

    const source = persisted.backend === "file" ? "standalone-file" : "standalone-keychain";
    return {
      ok: true,
      status: "ok",
      storageBackend: persisted.backend,
      recoveryRequired: false,
      reason: null,
      config: toResolvedFromStored(nextStored, source, persisted.backend, null),
    };
  });
}

export function buildLocalEmbeddedServerEnv(params: {
  localSecrets: LocalSecrets;
  local: LocalModeConfig;
  port: number;
  userDataDir: string;
}): Record<string, string> {
  const port = validatePort(params.port);
  const userDataDir = params.userDataDir.trim();
  if (!userDataDir) {
    throw new Error("userDataDir is required for local embedded server environment.");
  }
  const hasGoogleOAuth =
    !params.local.skipOAuth &&
    Boolean(params.local.googleClientId) &&
    Boolean(params.local.googleClientSecret);

  return {
    DAVECAL_PGLITE_DIR: path.join(userDataDir, "pglite"),
    DAVECAL_DISABLE_LOCAL_VAULT: "1",
    DATABASE_URL: "",
    GOOGLE_REDIRECT_URI: "",
    DAVECAL_APP_ORIGIN: `http://localhost:${port}`,
    DAVECAL_OWNER_SECRET: params.localSecrets.ownerSecret,
    DAVECAL_ENVELOPE_KEY: params.localSecrets.envelopeKey,
    CRON_SECRET: params.localSecrets.cronSecret,
    GOOGLE_CLIENT_ID: hasGoogleOAuth ? params.local.googleClientId! : "",
    GOOGLE_CLIENT_SECRET: hasGoogleOAuth ? params.local.googleClientSecret! : "",
  };
}
