import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const DEFAULT_PREFERRED_PORT = 3141;
export const DEFAULT_BIND_HOST = "127.0.0.1" as const;
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_HEALTH_POLL_INTERVAL_MS = 200;
export const DEFAULT_HEALTH_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_STOP_GRACE_MS = 4_000;
export const DEFAULT_SYNC_INTERVAL_MS = 3 * 60 * 1000;
export const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
export const MAX_DIAGNOSTIC_LOG_BYTES = 16_384;
export const MIN_EMBEDDED_OWNER_SECRET_LENGTH = 20;

const ALLOWED_PARENT_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const PARENT_WATCH_BOOTSTRAP = [
  'const net = require("node:net");',
  'const { pathToFileURL } = require("node:url");',
  "const origListen = net.Server.prototype.listen;",
  "net.Server.prototype.listen = function davecalListenHook(...args) {",
  '  this.once("listening", () => {',
  "    const addr = this.address();",
  '    if (addr && typeof addr === "object" && typeof process.send === "function") {',
  '      try { process.send({ type: "davecal:listening", address: addr.address, port: addr.port }); } catch {}',
  "    }",
  "  });",
  "  return origListen.apply(this, args);",
  "};",
  "let parentGoneTriggered = false;",
  "const onParentGone = () => {",
  "  if (parentGoneTriggered) return;",
  "  parentGoneTriggered = true;",
  '  try { process.kill(process.pid, "SIGTERM"); } catch {}',
  "  setTimeout(() => process.exit(0), 1500).unref();",
  "};",
  "process.stdin.resume();",
  'process.stdin.once("end", onParentGone);',
  'process.stdin.once("close", onParentGone);',
  "import(pathToFileURL(process.argv[1]).href).catch((err) => {",
  "  console.error(err);",
  "  process.exit(1);",
  "});",
].join("\n");

export type EmbeddedServerState =
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "crashed";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface EmbeddedServerRuntimeConfig {
  standaloneDir: string;
  userDataDir: string;
  ownerSecret: string;
  envelopeKey: string;
  cronSecret: string;
  preferredPort?: number;
  googleClientId?: string | null;
  googleClientSecret?: string | null;
  googleOAuthClientType?: "desktop" | "web" | null;
}

export interface EmbeddedServerSupervisorOptions extends EmbeddedServerRuntimeConfig {
  nodeExecPath?: string;
  baseEnv?: Record<string, string | undefined>;
  startupTimeoutMs?: number;
  healthPollIntervalMs?: number;
  healthRequestTimeoutMs?: number;
  stopGraceMs?: number;
  syncIntervalMs?: number;
  syncTimeoutMs?: number;
  fetchImpl?: FetchLike;
  onUnexpectedExit?: (status: EmbeddedServerStatus) => void;
}

export interface EmbeddedServerStartResult {
  pid: number;
  port: number;
  preferredPort: number;
  usedFallbackPort: boolean;
  bindHost: typeof DEFAULT_BIND_HOST;
  origin: string;
  oauthRedirectUri: string;
  pgliteDir: string;
  hasGoogleOAuth: boolean;
}

export interface EmbeddedServerStatus {
  state: EmbeddedServerState;
  pid: number | null;
  port: number | null;
  preferredPort: number;
  usedFallbackPort: boolean;
  bindHost: typeof DEFAULT_BIND_HOST;
  origin: string | null;
  oauthRedirectUri: string | null;
  pgliteDir: string;
  hasGoogleOAuth: boolean;
  lastError: string | null;
  lastSyncAt: string | null;
  lastSyncOk: boolean | null;
}

export interface BackgroundSyncResult {
  ok: boolean;
  skipped: boolean;
  status: number | null;
  syncedAt: string | null;
  partialErrorCount: number;
  error: string | null;
}

export interface EmbeddedServerSupervisor {
  start(override?: Partial<EmbeddedServerRuntimeConfig>): Promise<EmbeddedServerStartResult>;
  restart(override?: Partial<EmbeddedServerRuntimeConfig>): Promise<EmbeddedServerStartResult>;
  stop(): Promise<void>;
  triggerBackgroundSync(): Promise<BackgroundSyncResult>;
  getStatus(): EmbeddedServerStatus;
}

interface BuildEnvParams {
  baseEnv?: Record<string, string | undefined>;
  port: number;
  origin: string;
  oauthRedirectUri: string;
  pgliteDir: string;
  ownerSecret: string;
  envelopeKey: string;
  cronSecret: string;
  googleClientId?: string | null;
  googleClientSecret?: string | null;
  googleOAuthClientType?: "desktop" | "web" | null;
}

export function resolveDefaultStandaloneDir(options: {
  isPackaged: boolean;
  resourcesPath?: string;
  projectRoot: string;
}): string {
  if (options.isPackaged) {
    if (!options.resourcesPath) {
      throw new Error("resourcesPath is required when resolving packaged standalone directory.");
    }
    return path.join(options.resourcesPath, "standalone");
  }
  return path.join(path.resolve(options.projectRoot), ".next", "davecal-standalone");
}

export function redactDiagnosticText(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let out = text;
  const uniqueSecrets = Array.from(
    new Set(
      secrets
        .filter((s): s is string => typeof s === "string" && s.length >= 4)
        .sort((a, b) => b.length - a.length),
    ),
  );
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{12,}/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9_-]{16,}/g, "[REDACTED]");
  return out;
}

export function buildEmbeddedServerEnv(params: BuildEnvParams): Record<string, string> {
  const sourceEnv = params.baseEnv ?? process.env;
  const childEnv: Record<string, string> = {};

  for (const key of ALLOWED_PARENT_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      childEnv[key] = val;
    }
  }

  childEnv.ELECTRON_RUN_AS_NODE = "1";
  childEnv.NODE_ENV = "production";
  childEnv.NEXT_TELEMETRY_DISABLED = "1";
  childEnv.NODE_OPTIONS = "";
  childEnv.HOSTNAME = DEFAULT_BIND_HOST;
  childEnv.PORT = String(params.port);
  childEnv.DATABASE_URL = "";
  childEnv.DAVECAL_PGLITE_DIR = params.pgliteDir;
  childEnv.DAVECAL_DISABLE_LOCAL_VAULT = "1";
  childEnv.DAVECAL_APP_ORIGIN = `${params.origin},http://${DEFAULT_BIND_HOST}:${params.port}`;
  childEnv.DAVECAL_OWNER_SECRET = params.ownerSecret;
  childEnv.DAVECAL_ENVELOPE_KEY = params.envelopeKey;
  childEnv.CRON_SECRET = params.cronSecret;
  childEnv.GOOGLE_REDIRECT_URI = params.oauthRedirectUri;

  const clientId = params.googleClientId?.trim();
  const clientSecret = params.googleClientSecret?.trim();
  if (clientId && clientSecret) {
    childEnv.GOOGLE_CLIENT_ID = clientId;
    childEnv.GOOGLE_CLIENT_SECRET = clientSecret;
    if (params.googleOAuthClientType === "desktop") {
      childEnv.DAVECAL_GOOGLE_OAUTH_CLIENT_TYPE = "desktop";
    }
  }

  return childEnv;
}

function canBindPort(
  host: string,
  port: number,
  options?: { ignoreUnsupportedFamily?: boolean },
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        resolve(false);
        return;
      }
      if (
        options?.ignoreUnsupportedFamily &&
        (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")
      ) {
        resolve(true);
        return;
      }
      reject(err);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen({ host, port, exclusive: true });
  });
}

function allocateEphemeralIpv4Port(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.once("listening", () => {
      const addr = server.address();
      const allocatedPort = addr && typeof addr === "object" ? addr.port : 0;
      server.close(() => {
        if (!allocatedPort) {
          reject(new Error("Failed to allocate an ephemeral loopback port."));
          return;
        }
        resolve(allocatedPort);
      });
    });
    server.listen({ host: DEFAULT_BIND_HOST, port: 0, exclusive: true });
  });
}

export async function findAvailableLoopbackPort(
  preferredPort: number = DEFAULT_PREFERRED_PORT,
): Promise<{ port: number; usedFallbackPort: boolean }> {
  const validPreferred =
    Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535
      ? preferredPort
      : DEFAULT_PREFERRED_PORT;

  const ipv4Free = await canBindPort(DEFAULT_BIND_HOST, validPreferred);
  const ipv6Free = ipv4Free
    ? await canBindPort("::1", validPreferred, { ignoreUnsupportedFamily: true })
    : false;

  if (ipv4Free && ipv6Free) {
    return { port: validPreferred, usedFallbackPort: false };
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = await allocateEphemeralIpv4Port();
    const candidateIpv6Free = await canBindPort("::1", candidate, {
      ignoreUnsupportedFamily: true,
    });
    if (candidateIpv6Free) {
      return { port: candidate, usedFallbackPort: true };
    }
  }

  throw new Error("Unable to find an available loopback port on 127.0.0.1 and ::1.");
}

function appendBoundedRingBuffer(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  const buf = Buffer.from(combined, "utf8");
  if (buf.length <= maxBytes) {
    return combined;
  }
  return buf.subarray(buf.length - maxBytes).toString("utf8");
}

function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">");
}

function validateEnvelopeKeyBase64(keyBase64: string): void {
  const decoded = Buffer.from(keyBase64.trim(), "base64");
  if (decoded.length !== 32) {
    throw new Error(
      `envelopeKey must decode to exactly 32 bytes (got ${decoded.length}).`,
    );
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeRuntimeConfig(
  base: EmbeddedServerRuntimeConfig,
  override?: Partial<EmbeddedServerRuntimeConfig>,
): {
  standaloneDir: string;
  serverScriptPath: string;
  userDataDir: string;
  pgliteDir: string;
  ownerSecret: string;
  envelopeKey: string;
  cronSecret: string;
  preferredPort: number;
  googleClientId: string | null;
  googleClientSecret: string | null;
  googleOAuthClientType: "desktop" | "web" | null;
  hasGoogleOAuth: boolean;
} {
  const standaloneDir = path.resolve((override?.standaloneDir ?? base.standaloneDir).trim());
  const serverScriptPath = path.join(standaloneDir, "server.js");
  if (!fs.existsSync(serverScriptPath)) {
    throw new Error(`Embedded server entry not found: ${serverScriptPath}`);
  }

  const userDataDir = path.resolve((override?.userDataDir ?? base.userDataDir).trim());
  if (!userDataDir) {
    throw new Error("userDataDir is required for embedded server.");
  }
  const pgliteDir = path.join(userDataDir, "pglite");

  const ownerSecret = (override?.ownerSecret ?? base.ownerSecret).trim();
  if (
    ownerSecret.length < MIN_EMBEDDED_OWNER_SECRET_LENGTH ||
    isPlaceholderSecret(ownerSecret)
  ) {
    throw new Error(
      `ownerSecret must be at least ${MIN_EMBEDDED_OWNER_SECRET_LENGTH} characters and not a placeholder.`,
    );
  }

  const envelopeKey = (override?.envelopeKey ?? base.envelopeKey).trim();
  if (!envelopeKey) {
    throw new Error("envelopeKey is required for embedded server.");
  }
  validateEnvelopeKeyBase64(envelopeKey);

  const cronSecret = (override?.cronSecret ?? base.cronSecret).trim();
  if (!cronSecret) {
    throw new Error("cronSecret is required for embedded server.");
  }

  const preferredPortRaw = override?.preferredPort ?? base.preferredPort ?? DEFAULT_PREFERRED_PORT;
  const preferredPort =
    Number.isInteger(preferredPortRaw) && preferredPortRaw >= 1024 && preferredPortRaw <= 65535
      ? preferredPortRaw
      : DEFAULT_PREFERRED_PORT;

  const googleClientId =
    (override && "googleClientId" in override ? override.googleClientId : base.googleClientId)?.trim() ||
    null;
  const googleClientSecret =
    (override && "googleClientSecret" in override
      ? override.googleClientSecret
      : base.googleClientSecret)?.trim() || null;
  const rawClientType =
    override && "googleOAuthClientType" in override
      ? override.googleOAuthClientType
      : base.googleOAuthClientType;
  const googleOAuthClientType: "desktop" | "web" | null =
    googleClientId && googleClientSecret
      ? rawClientType === "desktop"
        ? "desktop"
        : rawClientType === "web"
          ? "web"
          : null
      : null;

  return {
    standaloneDir,
    serverScriptPath,
    userDataDir,
    pgliteDir,
    ownerSecret,
    envelopeKey,
    cronSecret,
    preferredPort,
    googleClientId,
    googleClientSecret,
    googleOAuthClientType,
    hasGoogleOAuth: Boolean(googleClientId && googleClientSecret),
  };
}

function isSameRuntimeConfig(
  a: ReturnType<typeof normalizeRuntimeConfig> | null,
  b: ReturnType<typeof normalizeRuntimeConfig>,
): boolean {
  if (!a) return false;
  return (
    a.standaloneDir === b.standaloneDir &&
    a.userDataDir === b.userDataDir &&
    a.ownerSecret === b.ownerSecret &&
    a.envelopeKey === b.envelopeKey &&
    a.cronSecret === b.cronSecret &&
    a.preferredPort === b.preferredPort &&
    a.googleClientId === b.googleClientId &&
    a.googleClientSecret === b.googleClientSecret &&
    a.googleOAuthClientType === b.googleOAuthClientType
  );
}

interface ChildLifecycleHandle {
  runId: number;
  child: ChildProcess;
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null }>;
  isExited: () => boolean;
  getDiagnostics: () => string;
  listeningPromise: Promise<{ address: string; port: number }>;
  isListeningConfirmed: () => boolean;
  terminate: (graceMs: number) => Promise<void>;
}

export function createEmbeddedServerSupervisor(
  options: EmbeddedServerSupervisorOptions,
): EmbeddedServerSupervisor {
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const baseEnv = options.baseEnv;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const healthPollIntervalMs = options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
  const healthRequestTimeoutMs =
    options.healthRequestTimeoutMs ?? DEFAULT_HEALTH_REQUEST_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
  const syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const fetchImpl: FetchLike = options.fetchImpl ?? fetch;
  const onUnexpectedExit = options.onUnexpectedExit;

  let storedBaseConfig: EmbeddedServerRuntimeConfig = {
    standaloneDir: options.standaloneDir,
    userDataDir: options.userDataDir,
    ownerSecret: options.ownerSecret,
    envelopeKey: options.envelopeKey,
    cronSecret: options.cronSecret,
    preferredPort: options.preferredPort ?? DEFAULT_PREFERRED_PORT,
    googleClientId: options.googleClientId ?? null,
    googleClientSecret: options.googleClientSecret ?? null,
    googleOAuthClientType: options.googleOAuthClientType ?? null,
  };

  let state: EmbeddedServerState = "stopped";
  let activeHandle: ChildLifecycleHandle | null = null;
  let activeConfig: ReturnType<typeof normalizeRuntimeConfig> | null = null;
  let activePort: number | null = null;
  let activeUsedFallbackPort = false;
  let activeOrigin: string | null = null;
  let activeOAuthRedirectUri: string | null = null;
  let lastError: string | null = null;
  let lastSyncAt: string | null = null;
  let lastSyncOk: boolean | null = null;

  let runCounter = 0;
  let stopRequestSeq = 0;
  let operationAbortController = new AbortController();
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  let inFlightSync: Promise<BackgroundSyncResult> | null = null;
  let lifecycleChain: Promise<unknown> = Promise.resolve();

  function getActiveSecrets(cfg?: {
    ownerSecret?: string;
    envelopeKey?: string;
    cronSecret?: string;
    googleClientId?: string | null;
    googleClientSecret?: string | null;
  }): Array<string | null | undefined> {
    const src = cfg ?? activeConfig ?? storedBaseConfig;
    return [
      src.ownerSecret,
      src.envelopeKey,
      src.cronSecret,
      src.googleClientSecret,
      src.googleClientId,
    ];
  }

  function clearSyncTimer(): void {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function clearActiveEndpoints(): void {
    activePort = null;
    activeUsedFallbackPort = false;
    activeOrigin = null;
    activeOAuthRedirectUri = null;
  }

  function snapshotStatus(): EmbeddedServerStatus {
    const pgliteDir =
      activeConfig?.pgliteDir ?? path.join(path.resolve(storedBaseConfig.userDataDir), "pglite");
    const preferredPort =
      activeConfig?.preferredPort ?? storedBaseConfig.preferredPort ?? DEFAULT_PREFERRED_PORT;
    const hasGoogleOAuth =
      activeConfig?.hasGoogleOAuth ??
      Boolean(storedBaseConfig.googleClientId?.trim() && storedBaseConfig.googleClientSecret?.trim());

    return {
      state,
      pid: activeHandle && !activeHandle.isExited() ? (activeHandle.child.pid ?? null) : null,
      port: activePort,
      preferredPort,
      usedFallbackPort: activeUsedFallbackPort,
      bindHost: DEFAULT_BIND_HOST,
      origin: activeOrigin,
      oauthRedirectUri: activeOAuthRedirectUri,
      pgliteDir,
      hasGoogleOAuth,
      lastError,
      lastSyncAt,
      lastSyncOk,
    };
  }

  function spawnManagedChild(
    runId: number,
    cfg: ReturnType<typeof normalizeRuntimeConfig>,
    port: number,
    origin: string,
    oauthRedirectUri: string,
  ): ChildLifecycleHandle {
    const childEnv = buildEmbeddedServerEnv({
      baseEnv,
      port,
      origin,
      oauthRedirectUri,
      pgliteDir: cfg.pgliteDir,
      ownerSecret: cfg.ownerSecret,
      envelopeKey: cfg.envelopeKey,
      cronSecret: cfg.cronSecret,
      googleClientId: cfg.googleClientId,
      googleClientSecret: cfg.googleClientSecret,
      googleOAuthClientType: cfg.googleOAuthClientType,
    });

    const child = spawn(nodeExecPath, ["-e", PARENT_WATCH_BOOTSTRAP, cfg.serverScriptPath], {
      cwd: cfg.standaloneDir,
      env: childEnv as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits before stdin closes.
    });

    let diagnosticLog = "";
    const secretsForChild = getActiveSecrets(cfg);
    const appendDiag = (chunk: string) => {
      // Redact before ring-buffer truncation so a secret split across the truncation
      // boundary can never survive with its leading bytes chopped off.
      const safeChunk = redactDiagnosticText(chunk, secretsForChild);
      diagnosticLog = appendBoundedRingBuffer(diagnosticLog, safeChunk, MAX_DIAGNOSTIC_LOG_BYTES);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", appendDiag);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", appendDiag);

    let exited = false;
    let listeningConfirmed = false;
    let resolveListening!: (value: { address: string; port: number }) => void;
    let rejectListening!: (err: Error) => void;
    let listeningSettled = false;

    const listeningPromise = new Promise<{ address: string; port: number }>((resolve, reject) => {
      resolveListening = resolve;
      rejectListening = reject;
    });
    // Prevent unhandled rejection when caller aborts or catches exit directly.
    listeningPromise.catch(() => {});

    child.on("message", (msg: unknown) => {
      if (
        !listeningSettled &&
        msg &&
        typeof msg === "object" &&
        (msg as { type?: unknown }).type === "davecal:listening"
      ) {
        const record = msg as { address?: unknown; port?: unknown };
        if (typeof record.address === "string" && typeof record.port === "number") {
          if (record.address === DEFAULT_BIND_HOST && record.port === port) {
            listeningSettled = true;
            listeningConfirmed = true;
            resolveListening({ address: record.address, port: record.port });
          } else if (record.port === port) {
            listeningSettled = true;
            rejectListening(
              new Error(
                `Embedded server bound unexpected address ${record.address}:${record.port} (expected ${DEFAULT_BIND_HOST}:${port}).`,
              ),
            );
          }
        }
      }
    });

    let resolveExit!: (res: {
      code: number | null;
      signal: NodeJS.Signals | null;
      spawnError: Error | null;
    }) => void;
    let exitSettled = false;
    let capturedSpawnError: Error | null = null;

    const finishExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnError: Error | null,
    ) => {
      if (exitSettled) return;
      exitSettled = true;
      exited = true;
      if (!listeningSettled) {
        listeningSettled = true;
        rejectListening(
          spawnError ??
            new Error(`Embedded server exited before listening (code=${code}, signal=${signal}).`),
        );
      }
      resolveExit({ code, signal, spawnError });
    };

    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      spawnError: Error | null;
    }>((resolve) => {
      resolveExit = resolve;
    });

    child.once("error", (err: Error) => {
      capturedSpawnError = err;
      appendDiag(`\n[spawn error] ${err.message}\n`);
      finishExit(null, null, err);
    });

    child.once("close", (code, signal) => {
      finishExit(code, signal, capturedSpawnError);
    });

    const terminate = async (graceMs: number): Promise<void> => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        await exitPromise;
        return;
      }

      // Keep stdin open during intentional SIGTERM shutdown so the child gets the full
      // stopGraceMs window to flush PGlite writes instead of tripping the 1.5s parent-death watchdog.
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already be gone.
      }

      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const escalationPromise = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already dead.
            }
          }
          resolve();
        }, graceMs);
        killTimer.unref();
      });

      await Promise.race([exitPromise.then(() => {}), escalationPromise]);
      if (killTimer) {
        clearTimeout(killTimer);
      }
      await exitPromise;
    };

    return {
      runId,
      child,
      exitPromise,
      isExited: () => exited,
      getDiagnostics: () => redactDiagnosticText(diagnosticLog.trim(), getActiveSecrets(cfg)),
      listeningPromise,
      isListeningConfirmed: () => listeningConfirmed,
      terminate,
    };
  }

  async function waitForHealthReady(
    handle: ChildLifecycleHandle,
    port: number,
    cfg: ReturnType<typeof normalizeRuntimeConfig>,
    signal: AbortSignal,
  ): Promise<void> {
    const deadlineMs = Date.now() + startupTimeoutMs;

    const listeningWait = await Promise.race([
      handle.listeningPromise.then(
        (info) => ({ kind: "listening" as const, info }),
        (err: Error) => ({ kind: "listening_error" as const, err }),
      ),
      handle.exitPromise.then((exit) => ({ kind: "exited" as const, exit })),
      sleepWithAbort(startupTimeoutMs, signal).then(() => ({ kind: "timeout_or_abort" as const })),
    ]);

    if (signal.aborted) {
      throw new Error("Embedded server startup was cancelled.");
    }
    if (listeningWait.kind === "exited") {
      const diag = handle.getDiagnostics();
      const detail = listeningWait.exit.spawnError
        ? listeningWait.exit.spawnError.message
        : `code=${listeningWait.exit.code} signal=${listeningWait.exit.signal}`;
      throw new Error(
        redactDiagnosticText(
          `Embedded server exited before listening (${detail})${diag ? `: ${diag}` : ""}`,
          getActiveSecrets(cfg),
        ),
      );
    }
    if (listeningWait.kind === "listening_error") {
      const diag = handle.getDiagnostics();
      throw new Error(
        redactDiagnosticText(
          `${listeningWait.err.message}${diag ? `: ${diag}` : ""}`,
          getActiveSecrets(cfg),
        ),
      );
    }
    if (listeningWait.kind === "timeout_or_abort") {
      const diag = handle.getDiagnostics();
      throw new Error(
        redactDiagnosticText(
          `Embedded server did not bind ${DEFAULT_BIND_HOST}:${port} within ${startupTimeoutMs}ms${diag ? `: ${diag}` : ""}`,
          getActiveSecrets(cfg),
        ),
      );
    }

    if (
      listeningWait.info.address !== DEFAULT_BIND_HOST ||
      listeningWait.info.port !== port
    ) {
      throw new Error(
        `Embedded server bound unexpected endpoint ${listeningWait.info.address}:${listeningWait.info.port} (expected ${DEFAULT_BIND_HOST}:${port}).`,
      );
    }

    const healthUrl = `http://${DEFAULT_BIND_HOST}:${port}/api/health`;
    let lastHealthReason = "No health response received.";

    while (Date.now() < deadlineMs) {
      if (signal.aborted) {
        throw new Error("Embedded server startup was cancelled.");
      }
      if (handle.isExited()) {
        const diag = handle.getDiagnostics();
        throw new Error(
          redactDiagnosticText(
            `Embedded server exited during health check${diag ? `: ${diag}` : ""}`,
            getActiveSecrets(cfg),
          ),
        );
      }

      const remainingMs = Math.max(50, deadlineMs - Date.now());
      const reqTimeoutMs = Math.min(healthRequestTimeoutMs, remainingMs);
      const reqController = new AbortController();
      const onParentAbort = () => reqController.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const reqTimer = setTimeout(() => reqController.abort(), reqTimeoutMs);
      reqTimer.unref();

      try {
        const res = await fetchImpl(healthUrl, {
          method: "GET",
          redirect: "manual",
          signal: reqController.signal,
          headers: { accept: "application/json" },
        });
        if (res.status >= 300 && res.status < 400) {
          lastHealthReason = `Unexpected redirect status ${res.status} from /api/health.`;
        } else if (res.status === 200) {
          const payload = (await res.json().catch(() => null)) as {
            ok?: unknown;
            db?: unknown;
            driver?: unknown;
          } | null;
          if (
            !handle.isExited() &&
            handle.isListeningConfirmed() &&
            payload &&
            payload.ok === true &&
            payload.db === "ok" &&
            payload.driver === "pglite"
          ) {
            return;
          }
          lastHealthReason = `Health payload did not confirm ok pglite driver (driver=${String(payload?.driver ?? "unknown")}).`;
        } else {
          lastHealthReason = `Health endpoint returned HTTP ${res.status}.`;
        }
      } catch (err) {
        if (signal.aborted) {
          throw new Error("Embedded server startup was cancelled.");
        }
        lastHealthReason = err instanceof Error ? err.message : "Health probe failed.";
      } finally {
        clearTimeout(reqTimer);
        signal.removeEventListener("abort", onParentAbort);
      }

      if (handle.isExited()) {
        const diag = handle.getDiagnostics();
        throw new Error(
          redactDiagnosticText(
            `Embedded server exited during health check${diag ? `: ${diag}` : ""}`,
            getActiveSecrets(cfg),
          ),
        );
      }

      await Promise.race([
        handle.exitPromise.then(() => {}),
        sleepWithAbort(healthPollIntervalMs, signal),
      ]);
    }

    const diag = handle.getDiagnostics();
    throw new Error(
      redactDiagnosticText(
        `Embedded server failed health check within ${startupTimeoutMs}ms (${lastHealthReason})${diag ? ` | logs: ${diag}` : ""}`,
        getActiveSecrets(cfg),
      ),
    );
  }

  function schedulePeriodicSync(): void {
    clearSyncTimer();
    if (
      state !== "running" ||
      !activeConfig?.hasGoogleOAuth ||
      syncIntervalMs <= 0
    ) {
      return;
    }
    syncTimer = setInterval(() => {
      void triggerBackgroundSync();
    }, syncIntervalMs);
    syncTimer.unref();
  }

  async function performStopInternal(): Promise<void> {
    clearSyncTimer();
    operationAbortController.abort();
    operationAbortController = new AbortController();

    const handleToStop = activeHandle;
    activeHandle = null;

    if (handleToStop) {
      state = "stopping";
      await handleToStop.terminate(stopGraceMs);
    }

    clearActiveEndpoints();
    state = "stopped";
  }

  async function performStartInternal(
    override: Partial<EmbeddedServerRuntimeConfig> | undefined,
    capturedStopSeq: number,
    forceRestart: boolean,
  ): Promise<EmbeddedServerStartResult> {
    if (capturedStopSeq !== stopRequestSeq) {
      throw new Error("Embedded server startup was cancelled.");
    }

    // Validate candidate config before mutating storedBaseConfig so a rejected restart
    // never poisons subsequent retries with invalid overrides.
    const cfg = normalizeRuntimeConfig(storedBaseConfig, override);
    if (override) {
      storedBaseConfig = {
        ...storedBaseConfig,
        ...override,
      };
    }

    const pgliteDirChanged = activeConfig !== null && activeConfig.pgliteDir !== cfg.pgliteDir;
    if (pgliteDirChanged) {
      lastSyncAt = null;
      lastSyncOk = null;
    }

    if (
      !forceRestart &&
      state === "running" &&
      activeHandle &&
      !activeHandle.isExited() &&
      activePort !== null &&
      activeOrigin !== null &&
      activeOAuthRedirectUri !== null &&
      isSameRuntimeConfig(activeConfig, cfg)
    ) {
      return {
        pid: activeHandle.child.pid ?? 0,
        port: activePort,
        preferredPort: cfg.preferredPort,
        usedFallbackPort: activeUsedFallbackPort,
        bindHost: DEFAULT_BIND_HOST,
        origin: activeOrigin,
        oauthRedirectUri: activeOAuthRedirectUri,
        pgliteDir: cfg.pgliteDir,
        hasGoogleOAuth: cfg.hasGoogleOAuth,
      };
    }

    if (activeHandle) {
      await performStopInternal();
      if (capturedStopSeq !== stopRequestSeq) {
        throw new Error("Embedded server startup was cancelled.");
      }
    }

    fs.mkdirSync(cfg.pgliteDir, { recursive: true });

    const { port, usedFallbackPort } = await findAvailableLoopbackPort(cfg.preferredPort);
    if (capturedStopSeq !== stopRequestSeq) {
      throw new Error("Embedded server startup was cancelled.");
    }

    const origin = `http://localhost:${port}`;
    const oauthRedirectUri = `${origin}/api/accounts/oauth/callback`;
    const runId = ++runCounter;

    operationAbortController.abort();
    operationAbortController = new AbortController();
    const startSignal = operationAbortController.signal;

    state = "starting";
    lastError = null;
    activeConfig = cfg;

    const handle = spawnManagedChild(runId, cfg, port, origin, oauthRedirectUri);
    activeHandle = handle;

    try {
      await waitForHealthReady(handle, port, cfg, startSignal);
      if (capturedStopSeq !== stopRequestSeq || startSignal.aborted || activeHandle !== handle) {
        throw new Error("Embedded server startup was cancelled.");
      }
    } catch (err) {
      const redactedMsg = redactDiagnosticText(
        err instanceof Error ? err.message : String(err),
        getActiveSecrets(cfg),
      );
      await handle.terminate(stopGraceMs);
      if (activeHandle === handle) {
        activeHandle = null;
      }
      clearActiveEndpoints();
      if (capturedStopSeq !== stopRequestSeq) {
        state = "stopped";
      } else {
        state = "crashed";
        lastError = redactedMsg;
      }
      throw new Error(redactedMsg);
    }

    activePort = port;
    activeUsedFallbackPort = usedFallbackPort;
    activeOrigin = origin;
    activeOAuthRedirectUri = oauthRedirectUri;
    state = "running";
    lastError = null;

    // Monitor unexpected exit after startup succeeds.
    void handle.exitPromise.then(({ code, signal, spawnError }) => {
      if (activeHandle !== handle || state !== "running") {
        return;
      }
      clearSyncTimer();
      operationAbortController.abort();
      operationAbortController = new AbortController();
      activeHandle = null;
      clearActiveEndpoints();
      const diag = handle.getDiagnostics();
      const reason = spawnError
        ? spawnError.message
        : `Embedded server exited unexpectedly (code=${code}, signal=${signal})`;
      lastError = redactDiagnosticText(
        diag ? `${reason}: ${diag}` : reason,
        getActiveSecrets(cfg),
      );
      state = "crashed";
      if (onUnexpectedExit) {
        try {
          onUnexpectedExit(snapshotStatus());
        } catch {
          // Caller callback errors must not crash the supervisor.
        }
      }
    });

    schedulePeriodicSync();

    return {
      pid: handle.child.pid ?? 0,
      port,
      preferredPort: cfg.preferredPort,
      usedFallbackPort,
      bindHost: DEFAULT_BIND_HOST,
      origin,
      oauthRedirectUri,
      pgliteDir: cfg.pgliteDir,
      hasGoogleOAuth: cfg.hasGoogleOAuth,
    };
  }

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = lifecycleChain.then(fn, fn);
    lifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function triggerBackgroundSync(): Promise<BackgroundSyncResult> {
    if (inFlightSync) {
      return inFlightSync;
    }

    if (
      state !== "running" ||
      !activeHandle ||
      activeHandle.isExited() ||
      activePort === null ||
      !activeConfig
    ) {
      return {
        ok: false,
        skipped: true,
        status: null,
        syncedAt: null,
        partialErrorCount: 0,
        error: "Embedded server is not running.",
      };
    }

    if (!activeConfig.hasGoogleOAuth) {
      return {
        ok: true,
        skipped: true,
        status: null,
        syncedAt: null,
        partialErrorCount: 0,
        error: null,
      };
    }

    const syncRunId = activeHandle.runId;
    const syncPort = activePort;
    const syncConfig = activeConfig;
    const lifecycleSignal = operationAbortController.signal;

    let syncPromise: Promise<BackgroundSyncResult> | null = null;
    syncPromise = (async (): Promise<BackgroundSyncResult> => {
      const reqController = new AbortController();
      const onLifecycleAbort = () => reqController.abort();
      if (lifecycleSignal.aborted) {
        reqController.abort();
      } else {
        lifecycleSignal.addEventListener("abort", onLifecycleAbort, { once: true });
      }
      const timeoutTimer = setTimeout(() => reqController.abort(), syncTimeoutMs);
      timeoutTimer.unref();

      try {
        const res = await fetchImpl(
          `http://${DEFAULT_BIND_HOST}:${syncPort}/api/sync/cron`,
          {
            method: "GET",
            redirect: "manual",
            signal: reqController.signal,
            headers: {
              authorization: `Bearer ${syncConfig.cronSecret}`,
              accept: "application/json",
            },
          },
        );

        const isCurrentRun = () =>
          activeHandle?.runId === syncRunId && state === "running";

        if (res.status >= 300 && res.status < 400) {
          const error = `Unexpected redirect (${res.status}) from background sync endpoint.`;
          if (isCurrentRun()) {
            lastSyncOk = false;
          }
          return {
            ok: false,
            skipped: false,
            status: res.status,
            syncedAt: null,
            partialErrorCount: 0,
            error,
          };
        }

        const body = (await res.json().catch(() => null)) as {
          ok?: unknown;
          syncedAt?: unknown;
          results?: Array<{ status?: unknown }>;
        } | null;

        const results = Array.isArray(body?.results) ? body.results : [];
        const partialErrorCount = results.filter((r) => r?.status === "partial_error").length;
        const ok = res.status === 200 && body?.ok === true && partialErrorCount === 0;
        const syncedAt =
          typeof body?.syncedAt === "string" ? body.syncedAt : new Date().toISOString();

        if (isCurrentRun()) {
          if (ok) {
            lastSyncAt = syncedAt;
          }
          lastSyncOk = ok;
        }

        return {
          ok,
          skipped: false,
          status: res.status,
          syncedAt: ok ? syncedAt : null,
          partialErrorCount,
          error: ok
            ? null
            : res.status !== 200
              ? `Background sync returned HTTP ${res.status}.`
              : `Background sync completed with ${partialErrorCount || 1} account error(s).`,
        };
      } catch (err) {
        const message = redactDiagnosticText(
          err instanceof Error ? err.message : "Background sync request failed.",
          getActiveSecrets(syncConfig),
        );
        if (activeHandle?.runId === syncRunId && state === "running") {
          lastSyncOk = false;
        }
        return {
          ok: false,
          skipped: false,
          status: null,
          syncedAt: null,
          partialErrorCount: 0,
          error: message,
        };
      } finally {
        clearTimeout(timeoutTimer);
        lifecycleSignal.removeEventListener("abort", onLifecycleAbort);
        if (inFlightSync === syncPromise) {
          inFlightSync = null;
        }
      }
    })();

    inFlightSync = syncPromise;
    return syncPromise;
  }

  return {
    start(override?: Partial<EmbeddedServerRuntimeConfig>): Promise<EmbeddedServerStartResult> {
      const capturedStopSeq = stopRequestSeq;
      return enqueue(() => performStartInternal(override, capturedStopSeq, false));
    },
    restart(override?: Partial<EmbeddedServerRuntimeConfig>): Promise<EmbeddedServerStartResult> {
      const capturedStopSeq = stopRequestSeq;
      return enqueue(() => performStartInternal(override, capturedStopSeq, true));
    },
    stop(): Promise<void> {
      // Signal cancellation synchronously so an in-progress start() or sync aborts immediately
      // instead of blocking the lifecycle queue until startupTimeoutMs expires.
      stopRequestSeq += 1;
      clearSyncTimer();
      operationAbortController.abort();
      return enqueue(() => performStopInternal());
    },
    triggerBackgroundSync,
    getStatus: snapshotStatus,
  };
}
