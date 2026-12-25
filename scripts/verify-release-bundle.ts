import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_OAUTH_FILENAME,
  resolveBundledGoogleOAuth,
} from "../electron/bundled-oauth";

export const RELEASE_ASSET_FILENAMES = ["davecal-arm64.dmg", "davecal-arm64.zip"] as const;
export const DEFAULT_SHA256_FILENAME = "SHA256SUMS.txt";

const BARE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_LINE_RE = /^([0-9a-f]{64})  ([^\s/\\]+)$/;

export interface StandaloneValidationResult {
  serverJsPath: string;
  pgliteWasmPath: string;
  pgliteDataPath: string;
  sampleStaticAssetUrlPath: string;
}

export interface SmokeTestOptions {
  executablePath: string;
  serverJsPath: string;
  cwd: string;
  sampleStaticAssetUrlPath?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  shutdownGraceMs?: number;
  extraEnv?: Record<string, string>;
}

export interface SmokeTestResult {
  port: number;
  health: {
    ok: true;
    db: "ok";
    driver: "pglite";
  };
}

function assertBareFilename(name: string): void {
  if (!name || name === "." || name === ".." || !BARE_FILENAME_RE.test(name)) {
    throw new Error(`Invalid release asset filename: "${name}"`);
  }
}

export async function computeSha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function writeSha256Sums(
  dir: string,
  filenames: readonly string[],
  outputFilename: string = DEFAULT_SHA256_FILENAME,
): Promise<string> {
  if (filenames.length === 0) {
    throw new Error("At least one filename is required to generate SHA256SUMS.txt.");
  }
  assertBareFilename(outputFilename);

  const lines: string[] = [];
  for (const filename of filenames) {
    assertBareFilename(filename);
    const fullPath = path.join(dir, filename);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`Release asset not found for checksum: ${fullPath}`);
    }
    const digest = await computeSha256File(fullPath);
    lines.push(`${digest}  ${filename}`);
  }

  const outPath = path.join(dir, outputFilename);
  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
  return outPath;
}

export async function verifySha256Sums(
  dir: string,
  sumsFilename: string = DEFAULT_SHA256_FILENAME,
  expectedFilenames?: readonly string[],
): Promise<string[]> {
  assertBareFilename(sumsFilename);
  const sumsPath = path.join(dir, sumsFilename);
  if (!fs.existsSync(sumsPath) || !fs.statSync(sumsPath).isFile()) {
    throw new Error(`Checksum manifest not found: ${sumsPath}`);
  }

  const raw = fs.readFileSync(sumsPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error(`Checksum manifest is empty: ${sumsPath}`);
  }

  const seen = new Set<string>();
  const verified: string[] = [];

  for (const line of lines) {
    const match = SHA256_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line: "${line}"`);
    }
    const [, expectedHex, filename] = match;
    assertBareFilename(filename);
    if (seen.has(filename)) {
      throw new Error(`Duplicate filename in ${sumsFilename}: "${filename}"`);
    }
    seen.add(filename);

    const filePath = path.join(dir, filename);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`Checksum target missing: ${filePath}`);
    }
    const actualHex = await computeSha256File(filePath);
    if (actualHex !== expectedHex) {
      throw new Error(
        `SHA-256 mismatch for ${filename}: expected ${expectedHex}, got ${actualHex}`,
      );
    }
    verified.push(filename);
  }

  if (expectedFilenames) {
    for (const req of expectedFilenames) {
      assertBareFilename(req);
      if (!seen.has(req)) {
        throw new Error(`Checksum manifest ${sumsFilename} is missing required asset: ${req}`);
      }
    }
    if (seen.size !== expectedFilenames.length) {
      throw new Error(
        `Checksum manifest ${sumsFilename} has ${seen.size} entries; expected exactly ${expectedFilenames.length}.`,
      );
    }
  }

  return verified;
}

function findFirstRegularFile(rootDir: string): string | null {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isFile()) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return null;
}

function findLeakedEnvFiles(standaloneDir: string): string[] {
  const leaks: string[] = [];
  const stack = [standaloneDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".next") continue;
        stack.push(fullPath);
        continue;
      }
      if (
        (entry.name === ".env" || entry.name.startsWith(".env.")) &&
        entry.name !== ".env.example"
      ) {
        leaks.push(path.relative(standaloneDir, fullPath));
      }
    }
  }
  return leaks;
}

export function validateStandaloneDir(standaloneDir: string): StandaloneValidationResult {
  if (!fs.existsSync(standaloneDir) || !fs.statSync(standaloneDir).isDirectory()) {
    throw new Error(`Standalone directory not found: ${standaloneDir}`);
  }

  const leakedEnvFiles = findLeakedEnvFiles(standaloneDir);
  if (leakedEnvFiles.length > 0) {
    throw new Error(
      `Packaged standalone bundle contains forbidden environment file(s): ${leakedEnvFiles.join(", ")}`,
    );
  }

  const serverJsPath = path.join(standaloneDir, "server.js");
  if (!fs.existsSync(serverJsPath) || !fs.statSync(serverJsPath).isFile()) {
    throw new Error(`Missing standalone server.js at ${serverJsPath}`);
  }

  const pgliteDistDir = path.join(standaloneDir, "node_modules", "@electric-sql", "pglite", "dist");
  const pgliteWasmPath = path.join(pgliteDistDir, "postgres.wasm");
  const pgliteDataPath = path.join(pgliteDistDir, "postgres.data");
  for (const requiredFile of [pgliteWasmPath, pgliteDataPath]) {
    if (!fs.existsSync(requiredFile) || fs.statSync(requiredFile).size === 0) {
      throw new Error(`Missing or empty PGlite runtime file: ${requiredFile}`);
    }
  }

  const staticDir = path.join(standaloneDir, ".next", "static");
  if (!fs.existsSync(staticDir) || !fs.statSync(staticDir).isDirectory()) {
    throw new Error(`Missing .next/static directory in standalone bundle: ${staticDir}`);
  }

  const firstStaticFile = findFirstRegularFile(staticDir);
  if (!firstStaticFile) {
    throw new Error(`Standalone .next/static directory is empty: ${staticDir}`);
  }

  const relStaticPosix = path.relative(staticDir, firstStaticFile).split(path.sep).join("/");
  return {
    serverJsPath,
    pgliteWasmPath,
    pgliteDataPath,
    sampleStaticAssetUrlPath: `/_next/static/${relStaticPosix}`,
  };
}

export function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral loopback port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function stopChildProcess(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const waitForExit = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  let timer: NodeJS.Timeout | null = null;
  const timedOut = await Promise.race([
    waitForExit.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), graceMs);
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (timedOut && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await waitForExit;
  }
}

function appendTail(current: string, chunk: string, maxLen = 4096): string {
  const combined = current + chunk;
  return combined.length > maxLen ? combined.slice(-maxLen) : combined;
}

export async function smokeTestStandaloneServer(
  options: SmokeTestOptions,
): Promise<SmokeTestResult> {
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 4_000;
  const shutdownGraceMs = options.shutdownGraceMs ?? 4_000;
  const port = await allocateLoopbackPort();
  const tmpPgliteDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-smoke-pglite-"));

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.DATABASE_URL;
  delete childEnv.NODE_PATH;
  delete childEnv.NODE_OPTIONS;
  Object.assign(childEnv, {
    ELECTRON_RUN_AS_NODE: "1",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    DAVECAL_PGLITE_DIR: tmpPgliteDir,
    DAVECAL_DISABLE_LOCAL_VAULT: "1",
    NODE_ENV: "production",
    ...options.extraEnv,
  });

  let outputTail = "";
  let exitedEarlyError: Error | null = null;

  const child = spawn(options.executablePath, [options.serverJsPath], {
    cwd: options.cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (buf: Buffer) => {
    outputTail = appendTail(outputTail, buf.toString("utf8"));
  });
  child.stderr?.on("data", (buf: Buffer) => {
    outputTail = appendTail(outputTail, buf.toString("utf8"));
  });
  child.once("error", (err) => {
    exitedEarlyError = new Error(`Failed spawning standalone server: ${err.message}`);
  });
  child.once("exit", (code, signal) => {
    exitedEarlyError = new Error(
      `Standalone server exited before passing smoke check (code=${code}, signal=${signal}). Output:\n${outputTail}`,
    );
  });

  try {
    const deadline = Date.now() + startupTimeoutMs;
    const healthUrl = `http://127.0.0.1:${port}/api/health`;
    let verifiedHealth: SmokeTestResult["health"] | null = null;
    let lastError = "No response received yet";

    while (Date.now() < deadline) {
      if (exitedEarlyError) {
        throw exitedEarlyError;
      }

      const remainingMs = Math.max(100, deadline - Date.now());
      const reqTimeout = Math.min(requestTimeoutMs, remainingMs);

      try {
        const res = await fetch(healthUrl, {
          signal: AbortSignal.timeout(reqTimeout),
        });
        const bodyText = await res.text();
        if (res.status === 200) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(bodyText);
          } catch {
            throw new Error(`GET /api/health returned HTTP 200 with non-JSON body: ${bodyText.slice(0, 200)}`);
          }
          const payload = parsed as { ok?: unknown; db?: unknown; driver?: unknown };
          if (payload.ok !== true || payload.db !== "ok" || payload.driver !== "pglite") {
            throw new Error(
              `GET /api/health returned unexpected payload (expected ok=true, db="ok", driver="pglite"): ${bodyText.slice(0, 200)}`,
            );
          }
          verifiedHealth = { ok: true, db: "ok", driver: "pglite" };
          break;
        }
        lastError = `HTTP ${res.status}: ${bodyText.slice(0, 200)}`;
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.includes("returned HTTP 200 with non-JSON") ||
            err.message.includes("returned unexpected payload"))
        ) {
          throw err;
        }
        lastError = err instanceof Error ? err.message : String(err);
      }

      if (exitedEarlyError) {
        throw exitedEarlyError;
      }

      const sleepMs = Math.min(200, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
    }

    if (!verifiedHealth) {
      throw new Error(
        `Timed out waiting ${startupTimeoutMs}ms for ${healthUrl} (last error: ${lastError}). Output:\n${outputTail}`,
      );
    }

    if (options.sampleStaticAssetUrlPath) {
      const assetUrl = `http://127.0.0.1:${port}${options.sampleStaticAssetUrlPath}`;
      const assetRes = await fetch(assetUrl, {
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const assetBytes = await assetRes.arrayBuffer();
      if (assetRes.status !== 200 || assetBytes.byteLength === 0) {
        throw new Error(
          `Expected non-empty HTTP 200 for static asset ${assetUrl}, got status=${assetRes.status} bytes=${assetBytes.byteLength}`,
        );
      }
    }

    return { port, health: verifiedHealth };
  } finally {
    await stopChildProcess(child, shutdownGraceMs);
    fs.rmSync(tmpPgliteDir, { recursive: true, force: true });
  }
}

function detachDmgMount(mountPoint: string): void {
  try {
    execFileSync("/usr/bin/hdiutil", ["detach", mountPoint, "-quiet"], { stdio: "ignore" });
  } catch {
    try {
      execFileSync("/usr/bin/hdiutil", ["detach", mountPoint, "-force", "-quiet"], {
        stdio: "ignore",
      });
    } catch {
      // Best-effort cleanup if already detached.
    }
  }
}

export function validateBundledOAuthInAppBundle(
  appBundlePath: string,
  options: { required?: boolean } = {},
): boolean {
  const resourcesDir = path.join(appBundlePath, "Contents", "Resources");
  const bundledPath = path.join(resourcesDir, BUNDLED_OAUTH_FILENAME);
  if (!fs.existsSync(bundledPath)) {
    if (options.required) {
      throw new Error(
        `Missing required bundled OAuth resource inside mounted bundle: Contents/Resources/${BUNDLED_OAUTH_FILENAME}`,
      );
    }
    return false;
  }

  const stat = fs.lstatSync(bundledPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Invalid bundled OAuth resource inside mounted bundle (must be a regular non-symlink file): Contents/Resources/${BUNDLED_OAUTH_FILENAME}`,
    );
  }

  // Explicitly pass env: {} so host environment variables cannot mask a malformed packaged JSON file.
  const resolved = resolveBundledGoogleOAuth({
    isPackaged: true,
    resourcesPath: resourcesDir,
    env: {},
  });
  if (!resolved.available || resolved.source !== "resource") {
    throw new Error(
      `Mounted bundle Contents/Resources/${BUNDLED_OAUTH_FILENAME} failed strict validation.`,
    );
  }
  return true;
}

export async function verifyReleaseDirectory(
  releaseDir: string,
  options: { requireBundledOAuth?: boolean } = {},
): Promise<{
  sumsPath: string;
  health: SmokeTestResult["health"];
  hasBundledOAuth: boolean;
}> {
  if (process.platform !== "darwin") {
    throw new Error("verifyReleaseDirectory requires macOS (hdiutil) to mount and verify .dmg bundles.");
  }

  const resolvedReleaseDir = path.resolve(releaseDir);
  const dmgPath = path.join(resolvedReleaseDir, "davecal-arm64.dmg");
  const zipPath = path.join(resolvedReleaseDir, "davecal-arm64.zip");

  for (const asset of [dmgPath, zipPath]) {
    if (!fs.existsSync(asset) || !fs.statSync(asset).isFile()) {
      throw new Error(`Missing release archive: ${asset}`);
    }
  }

  execFileSync("/usr/bin/hdiutil", ["verify", dmgPath], { stdio: "inherit" });
  execFileSync("/usr/bin/unzip", ["-tqq", zipPath], { stdio: "inherit" });

  // Mount outside the repository checkout so Node cannot fall back to repo node_modules.
  const mountRoot = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-dmg-mount-"));
  const mountPoint = path.join(mountRoot, "vol");
  fs.mkdirSync(mountPoint, { recursive: true });
  let mounted = false;

  try {
    execFileSync(
      "/usr/bin/hdiutil",
      ["attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, dmgPath],
      { stdio: "inherit" },
    );
    mounted = true;

    const appBundlePath = path.join(mountPoint, "davecal.app");
    const executablePath = path.join(appBundlePath, "Contents", "MacOS", "davecal");
    const standaloneDir = path.join(appBundlePath, "Contents", "Resources", "standalone");

    if (!fs.existsSync(executablePath)) {
      throw new Error(`Packaged Electron binary missing in mounted DMG: ${executablePath}`);
    }

    const validated = validateStandaloneDir(standaloneDir);
    const hasBundledOAuth = validateBundledOAuthInAppBundle(appBundlePath, {
      required: options.requireBundledOAuth,
    });
    const smoke = await smokeTestStandaloneServer({
      executablePath,
      serverJsPath: validated.serverJsPath,
      cwd: standaloneDir,
      sampleStaticAssetUrlPath: validated.sampleStaticAssetUrlPath,
    });

    const sumsPath = await writeSha256Sums(resolvedReleaseDir, RELEASE_ASSET_FILENAMES);
    await verifySha256Sums(resolvedReleaseDir, DEFAULT_SHA256_FILENAME, RELEASE_ASSET_FILENAMES);

    console.log(
      `Verified mounted DMG standalone server (driver=${smoke.health.driver}, bundledOAuth=${hasBundledOAuth}, static=${validated.sampleStaticAssetUrlPath}) and ${sumsPath}.`,
    );
    return { sumsPath, health: smoke.health, hasBundledOAuth };
  } finally {
    if (mounted) {
      detachDmgMount(mountPoint);
    }
    fs.rmSync(mountRoot, { recursive: true, force: true });
  }
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  const cliArgs = process.argv.slice(2);
  let targetDir = "release";
  let requireBundledOAuth = false;
  let writeCombinedSumsOnly = false;
  let verifyCombinedSumsOnly = false;

  for (const arg of cliArgs) {
    if (arg === "--require-bundled-oauth") {
      requireBundledOAuth = true;
    } else if (arg === "--write-combined-sums") {
      writeCombinedSumsOnly = true;
    } else if (arg === "--verify-combined-sums") {
      verifyCombinedSumsOnly = true;
    } else if (!arg.startsWith("-")) {
      targetDir = arg;
    } else {
      console.error(`Unknown flag: ${arg}`);
      process.exit(1);
    }
  }

  const COMBINED_BINARY_ASSETS = [
    "davecal-arm64.dmg",
    "davecal-arm64.zip",
    "davecal-ios-simulator-arm64.tar.gz",
    "davecal-ios-unsigned.ipa",
  ] as const;

  if (writeCombinedSumsOnly) {
    (async () => {
      const resolvedDir = path.resolve(targetDir);
      const outPath = await writeSha256Sums(
        resolvedDir,
        COMBINED_BINARY_ASSETS,
        DEFAULT_SHA256_FILENAME,
      );
      await verifySha256Sums(
        resolvedDir,
        DEFAULT_SHA256_FILENAME,
        COMBINED_BINARY_ASSETS,
      );
      console.log(`Generated and verified 4-asset ${outPath}.`);
    })().catch((err) => {
      console.error("Combined checksum generation failed:", err);
      process.exit(1);
    });
  } else if (verifyCombinedSumsOnly) {
    verifySha256Sums(
      path.resolve(targetDir),
      DEFAULT_SHA256_FILENAME,
      COMBINED_BINARY_ASSETS,
    )
      .then((verified) => {
        console.log(`Verified combined SHA256SUMS.txt (${verified.join(", ")}).`);
      })
      .catch((err) => {
        console.error("Combined checksum verification failed:", err);
        process.exit(1);
      });
  } else {
    verifyReleaseDirectory(targetDir, { requireBundledOAuth }).catch((err) => {
      console.error("Release bundle verification failed:", err);
      process.exit(1);
    });
  }
}
