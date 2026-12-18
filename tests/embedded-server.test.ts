import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileElectronTypeScript } from "../electron/compile.mjs";
import {
  buildEmbeddedServerEnv,
  createEmbeddedServerSupervisor,
  DEFAULT_BIND_HOST,
  findAvailableLoopbackPort,
  redactDiagnosticText,
  resolveDefaultStandaloneDir,
} from "../electron/embedded-server";

const TEST_OWNER_SECRET = "local-owner-secret-value-0123456789";
const TEST_ENVELOPE_KEY = Buffer.alloc(32, 7).toString("base64");
const TEST_CRON_SECRET = "local-cron-secret-value-0123456789";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeServerFixture(dir: string, scriptBody: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const serverPath = path.join(dir, "server.js");
  fs.writeFileSync(serverPath, scriptBody, "utf8");
  return serverPath;
}

function listenOnHostPort(host: string, port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.once("listening", () => resolve(server));
    server.listen({ host, port, exclusive: true });
  });
}

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("buildEmbeddedServerEnv enforces allowlist, loopback isolation, PGlite storage, and OAuth redirect contract", () => {
  const env = buildEmbeddedServerEnv({
    baseEnv: {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-home",
      TZ: "America/Los_Angeles",
      DATABASE_URL: "postgres://should-not-leak@db.example/prod",
      VERCEL: "1",
      VERCEL_URL: "example.test",
      GOOGLE_REDIRECT_URI: "https://wrong.example/callback",
      GOOGLE_CLIENT_ID: "leaked-parent-client-id",
      GOOGLE_CLIENT_SECRET: "leaked-parent-client-secret",
      NODE_OPTIONS: "--inspect=9229",
      UNRELATED_CLOUD_SECRET: "must-not-propagate",
    },
    port: 3141,
    origin: "http://localhost:3141",
    oauthRedirectUri: "http://localhost:3141/api/accounts/oauth/callback",
    pgliteDir: "/tmp/davecal-userdata/pglite",
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    googleClientId: null,
    googleClientSecret: null,
  });

  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.HOSTNAME, DEFAULT_BIND_HOST);
  assert.equal(env.PORT, "3141");
  assert.equal(env.DATABASE_URL, "");
  assert.equal(env.DAVECAL_PGLITE_DIR, "/tmp/davecal-userdata/pglite");
  assert.equal(env.DAVECAL_DISABLE_LOCAL_VAULT, "1");
  assert.equal(env.DAVECAL_APP_ORIGIN, "http://localhost:3141,http://127.0.0.1:3141");
  assert.equal(env.GOOGLE_REDIRECT_URI, "http://localhost:3141/api/accounts/oauth/callback");
  assert.equal(env.DAVECAL_OWNER_SECRET, TEST_OWNER_SECRET);
  assert.equal(env.DAVECAL_ENVELOPE_KEY, TEST_ENVELOPE_KEY);
  assert.equal(env.CRON_SECRET, TEST_CRON_SECRET);
  assert.equal(env.NODE_OPTIONS, "");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.TZ, "America/Los_Angeles");

  // Parent cloud/shell env must never leak into the child process.
  assert.equal(env.VERCEL, undefined);
  assert.equal(env.VERCEL_URL, undefined);
  assert.equal(env.GOOGLE_CLIENT_ID, undefined);
  assert.equal(env.GOOGLE_CLIENT_SECRET, undefined);
  assert.equal(env.UNRELATED_CLOUD_SECRET, undefined);

  // When both OAuth keys are supplied, both are forwarded via env.
  const withOAuth = buildEmbeddedServerEnv({
    baseEnv: {},
    port: 3142,
    origin: "http://localhost:3142",
    oauthRedirectUri: "http://localhost:3142/api/accounts/oauth/callback",
    pgliteDir: "/tmp/davecal-userdata/pglite",
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    googleClientId: "test-google-client-id",
    googleClientSecret: "test-google-client-secret",
  });
  assert.equal(withOAuth.GOOGLE_CLIENT_ID, "test-google-client-id");
  assert.equal(withOAuth.GOOGLE_CLIENT_SECRET, "test-google-client-secret");
});

test("redactDiagnosticText redacts explicit secrets and bearer/OAuth token formats", () => {
  const fakeClientSecret = ["GOCSPX", "syntheticTest01"].join("-");
  const fakeAccessToken = ["ya29", "syntheticAccessToken01"].join(".");
  const fakeRefreshToken = ["1//", "syntheticRefreshToken001"].join("");

  const raw = [
    `owner=${TEST_OWNER_SECRET}`,
    `Authorization: Bearer super-secret-bearer-token-123`,
    `oauth=${fakeClientSecret}`,
    `access=${fakeAccessToken}`,
    `refresh=${fakeRefreshToken}`,
  ].join(" ");

  const redacted = redactDiagnosticText(raw, [TEST_OWNER_SECRET]);
  assert.equal(redacted.includes(TEST_OWNER_SECRET), false);
  assert.equal(redacted.includes("super-secret-bearer-token-123"), false);
  assert.equal(redacted.includes(fakeClientSecret), false);
  assert.equal(redacted.includes(fakeAccessToken), false);
  assert.equal(redacted.includes(fakeRefreshToken), false);
  assert.ok(redacted.includes("Bearer [REDACTED]"));
});

test("resolveDefaultStandaloneDir resolves packaged Resources/standalone and staged dev directory", () => {
  assert.equal(
    resolveDefaultStandaloneDir({
      isPackaged: true,
      resourcesPath: "/tmp/davecal.app/Contents/Resources",
      projectRoot: "/tmp/repo",
    }),
    "/tmp/davecal.app/Contents/Resources/standalone",
  );
  assert.equal(
    resolveDefaultStandaloneDir({
      isPackaged: false,
      projectRoot: "/tmp/repo",
    }),
    "/tmp/repo/.next/davecal-standalone",
  );
});

test("findAvailableLoopbackPort prefers requested port and falls back when occupied on 127.0.0.1 or ::1", async () => {
  const freeProbe = await findAvailableLoopbackPort(41234);
  const occupiedV4 = await listenOnHostPort("127.0.0.1", freeProbe.port);
  try {
    const fallbackFromV4 = await findAvailableLoopbackPort(freeProbe.port);
    assert.equal(fallbackFromV4.usedFallbackPort, true);
    assert.notEqual(fallbackFromV4.port, freeProbe.port);
  } finally {
    await closeNetServer(occupiedV4);
  }

  let occupiedV6: net.Server | null = null;
  try {
    occupiedV6 = await listenOnHostPort("::1", freeProbe.port);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") {
      throw err;
    }
  }
  if (occupiedV6) {
    try {
      const fallbackFromV6 = await findAvailableLoopbackPort(freeProbe.port);
      assert.equal(fallbackFromV6.usedFallbackPort, true);
      assert.notEqual(fallbackFromV6.port, freeProbe.port);
    } finally {
      await closeNetServer(occupiedV6);
    }
  }
});

test("supervisor spawns child with verified listening + pglite health, background sync coalescing, restart, and clean stop", async () => {
  const tmpRoot = createTempDir("davecal-sup-ok-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");

  writeServerFixture(
    standaloneDir,
    `
      const http = require("node:http");
      let healthCalls = 0;
      let cronCalls = 0;
      const server = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          healthCalls += 1;
          // First probe returns 503 to exercise polling until pglite ready.
          if (healthCalls === 1) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, db: "error" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
          return;
        }
        if (req.url === "/api/inspect-env") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            argv: process.argv,
            electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
            hostname: process.env.HOSTNAME,
            port: process.env.PORT,
            databaseUrl: process.env.DATABASE_URL,
            pgliteDir: process.env.DAVECAL_PGLITE_DIR,
            disableLocalVault: process.env.DAVECAL_DISABLE_LOCAL_VAULT,
            appOrigin: process.env.DAVECAL_APP_ORIGIN,
            googleRedirectUri: process.env.GOOGLE_REDIRECT_URI,
            hasGoogleClient: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
          }));
          return;
        }
        if (req.url === "/api/sync/cron") {
          if (req.headers.authorization !== "Bearer " + process.env.CRON_SECRET) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          cronCalls += 1;
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              ok: true,
              syncedAt: new Date().toISOString(),
              results: [{ accountId: "acc-1", status: "synced", calendars: [] }],
              cronCalls,
            }));
          }, 80);
          return;
        }
        if (req.url === "/api/cron-count") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ cronCalls }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
      process.on("SIGTERM", () => {
        server.close(() => process.exit(0));
      });
    `,
  );

  const preferredProbe = await findAvailableLoopbackPort(41310);
  const supervisor = createEmbeddedServerSupervisor({
    standaloneDir,
    userDataDir,
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    preferredPort: preferredProbe.port,
    nodeExecPath: process.execPath,
    startupTimeoutMs: 5_000,
    healthPollIntervalMs: 30,
    syncIntervalMs: 250,
    stopGraceMs: 2_000,
  });

  try {
    const started = await supervisor.start();
    assert.equal(started.bindHost, "127.0.0.1");
    assert.equal(started.port, preferredProbe.port);
    assert.equal(started.usedFallbackPort, false);
    assert.equal(started.origin, `http://localhost:${preferredProbe.port}`);
    assert.equal(
      started.oauthRedirectUri,
      `http://localhost:${preferredProbe.port}/api/accounts/oauth/callback`,
    );
    assert.equal(started.hasGoogleOAuth, false);
    assert.ok(fs.existsSync(path.join(userDataDir, "pglite")));

    const envRes = await fetch(`http://127.0.0.1:${started.port}/api/inspect-env`);
    const envJson = (await envRes.json()) as {
      argv: string[];
      electronRunAsNode: string;
      hostname: string;
      port: string;
      databaseUrl: string;
      pgliteDir: string;
      disableLocalVault: string;
      appOrigin: string;
      googleRedirectUri: string;
      hasGoogleClient: boolean;
    };
    assert.equal(envJson.electronRunAsNode, "1");
    assert.equal(envJson.hostname, "127.0.0.1");
    assert.equal(envJson.port, String(started.port));
    assert.equal(envJson.databaseUrl, "");
    assert.equal(envJson.pgliteDir, path.join(userDataDir, "pglite"));
    assert.equal(envJson.disableLocalVault, "1");
    assert.equal(envJson.googleRedirectUri, started.oauthRedirectUri);
    assert.equal(envJson.hasGoogleClient, false);
    // Secrets must never appear in child argv.
    const joinedArgv = envJson.argv.join(" ");
    assert.equal(joinedArgv.includes(TEST_OWNER_SECRET), false);
    assert.equal(joinedArgv.includes(TEST_ENVELOPE_KEY), false);
    assert.equal(joinedArgv.includes(TEST_CRON_SECRET), false);

    // Without Google OAuth configured, background sync is skipped.
    const skippedSync = await supervisor.triggerBackgroundSync();
    assert.equal(skippedSync.skipped, true);
    assert.equal(skippedSync.ok, true);

    // Restart with Google OAuth configured.
    const firstPid = started.pid;
    const restarted = await supervisor.restart({
      googleClientId: "test-client-id",
      googleClientSecret: "test-client-secret",
    });
    assert.equal(restarted.hasGoogleOAuth, true);
    assert.notEqual(restarted.pid, firstPid);
    assert.equal(isPidAlive(firstPid), false);

    // Overlapping manual sync calls coalesce into a single HTTP request.
    const [syncA, syncB] = await Promise.all([
      supervisor.triggerBackgroundSync(),
      supervisor.triggerBackgroundSync(),
    ]);
    assert.equal(syncA.ok, true);
    assert.equal(syncB.ok, true);
    assert.equal(syncA.skipped, false);
    const countBeforeTimer = (
      (await (await fetch(`http://127.0.0.1:${restarted.port}/api/cron-count`)).json()) as {
        cronCalls: number;
      }
    ).cronCalls;
    assert.equal(countBeforeTimer, 1);

    // Wait for at least one periodic timer tick (syncIntervalMs=250ms).
    await new Promise((r) => setTimeout(r, 380));
    const countAfterTimer = (
      (await (await fetch(`http://127.0.0.1:${restarted.port}/api/cron-count`)).json()) as {
        cronCalls: number;
      }
    ).cronCalls;
    assert.ok(countAfterTimer >= 2, `Expected periodic cron tick, got count=${countAfterTimer}`);

    const secondPid = restarted.pid;
    await supervisor.stop();
    assert.equal(supervisor.getStatus().state, "stopped");
    assert.equal(supervisor.getStatus().port, null);
    assert.equal(supervisor.getStatus().origin, null);
    assert.equal(isPidAlive(secondPid), false);
  } finally {
    await supervisor.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("supervisor redacts secrets on startup crash and reports partial_error sync results", async () => {
  const tmpRoot = createTempDir("davecal-sup-crash-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");

  writeServerFixture(
    standaloneDir,
    `
      console.error("fatal boot error with secret=" + process.env.DAVECAL_OWNER_SECRET + " cron=" + process.env.CRON_SECRET);
      process.exit(42);
    `,
  );

  const supervisor = createEmbeddedServerSupervisor({
    standaloneDir,
    userDataDir,
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    nodeExecPath: process.execPath,
    startupTimeoutMs: 5_000,
    healthPollIntervalMs: 30,
  });

  try {
    const startMs = Date.now();
    await assert.rejects(
      () => supervisor.start(),
      (err: Error) => {
        assert.equal(err.message.includes(TEST_OWNER_SECRET), false);
        assert.equal(err.message.includes(TEST_CRON_SECRET), false);
        assert.ok(err.message.includes("[REDACTED]"));
        return true;
      },
    );
    // Must abort promptly on child exit rather than waiting for full startupTimeoutMs.
    assert.ok(Date.now() - startMs < 2_500);
    assert.equal(supervisor.getStatus().state, "crashed");
    assert.equal(supervisor.getStatus().port, null);

    // Replace fixture with one returning HTTP 200 but partial_error on cron sync.
    writeServerFixture(
      standaloneDir,
      `
        const http = require("node:http");
        const server = http.createServer((req, res) => {
          if (req.url === "/api/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
            return;
          }
          if (req.url === "/api/sync/cron") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              syncedAt: new Date().toISOString(),
              results: [{ accountId: "acc-1", status: "partial_error", calendars: [] }],
            }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        server.listen(Number(process.env.PORT), process.env.HOSTNAME);
      `,
    );

    await supervisor.start({
      googleClientId: "test-id",
      googleClientSecret: "test-secret",
    });
    const syncResult = await supervisor.triggerBackgroundSync();
    assert.equal(syncResult.ok, false);
    assert.equal(syncResult.status, 200);
    assert.equal(syncResult.partialErrorCount, 1);
    assert.equal(supervisor.getStatus().lastSyncOk, false);
    assert.equal(supervisor.getStatus().lastSyncAt, null);

    // Rejected restart with malformed credentials must not poison stored config or kill healthy server.
    await assert.rejects(
      () => supervisor.restart({ ownerSecret: "<placeholder-owner-secret-value>" }),
      /placeholder/i,
    );
    await assert.rejects(
      () => supervisor.restart({ envelopeKey: "not-32-bytes" }),
      /32 bytes/i,
    );
    assert.equal(supervisor.getStatus().state, "running");
    const recoveredRestart = await supervisor.restart();
    assert.ok(recoveredRestart.port > 0);
  } finally {
    await supervisor.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("stop() cancels an in-progress startup immediately and escalates SIGTERM to SIGKILL when unresponsive", async () => {
  const tmpRoot = createTempDir("davecal-sup-stop-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");

  // Child binds port, ignores SIGTERM, and withholds /api/health (never responds).
  writeServerFixture(
    standaloneDir,
    `
      const http = require("node:http");
      process.on("SIGTERM", () => {
        // Deliberately ignore SIGTERM to exercise SIGKILL escalation.
      });
      const server = http.createServer((_req, _res) => {
        // Deliberately withhold response.
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
    `,
  );

  const supervisor = createEmbeddedServerSupervisor({
    standaloneDir,
    userDataDir,
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    nodeExecPath: process.execPath,
    startupTimeoutMs: 15_000,
    healthPollIntervalMs: 50,
    healthRequestTimeoutMs: 5_000,
    stopGraceMs: 250,
  });

  try {
    const startPromise = supervisor.start();
    // Wait briefly so child spawns and starts polling /api/health.
    await new Promise((r) => setTimeout(r, 250));
    const childPid = supervisor.getStatus().pid;
    assert.ok(childPid && childPid > 0);

    const stopStart = Date.now();
    await supervisor.stop();
    const stopElapsed = Date.now() - stopStart;

    await assert.rejects(() => startPromise, /cancelled/i);
    assert.ok(
      stopElapsed < 3_000,
      `Expected stop() to interrupt startup promptly (took ${stopElapsed}ms)`,
    );
    assert.equal(supervisor.getStatus().state, "stopped");
    assert.equal(isPidAlive(childPid), false);
  } finally {
    await supervisor.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("supervisor detects unexpected crash after startup and invokes onUnexpectedExit", async () => {
  const tmpRoot = createTempDir("davecal-sup-unexp-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");

  writeServerFixture(
    standaloneDir,
    `
      const http = require("node:http");
      const server = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
    `,
  );

  let exitNotified = false;
  let notifiedOrigin: string | null = "not-set";
  const unexpectedPromise = new Promise<void>((resolve) => {
    const supervisor = createEmbeddedServerSupervisor({
      standaloneDir,
      userDataDir,
      ownerSecret: TEST_OWNER_SECRET,
      envelopeKey: TEST_ENVELOPE_KEY,
      cronSecret: TEST_CRON_SECRET,
      nodeExecPath: process.execPath,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      onUnexpectedExit: (status) => {
        exitNotified = true;
        notifiedOrigin = status.origin;
        resolve();
      },
    });

    void supervisor.start().then((started) => {
      process.kill(started.pid, "SIGKILL");
    });
  });

  try {
    await unexpectedPromise;
    assert.equal(exitNotified, true);
    assert.equal(notifiedOrigin, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("supervisor handles nonexistent executable cleanly without hanging", async () => {
  const tmpRoot = createTempDir("davecal-sup-enoent-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");
  writeServerFixture(standaloneDir, "console.log('noop');");

  const supervisor = createEmbeddedServerSupervisor({
    standaloneDir,
    userDataDir,
    ownerSecret: TEST_OWNER_SECRET,
    envelopeKey: TEST_ENVELOPE_KEY,
    cronSecret: TEST_CRON_SECRET,
    nodeExecPath: path.join(tmpRoot, "does-not-exist-node"),
    startupTimeoutMs: 5_000,
  });

  try {
    const startMs = Date.now();
    await assert.rejects(() => supervisor.start(), /ENOENT|exited before listening/i);
    assert.ok(Date.now() - startMs < 2_500);
    assert.equal(supervisor.getStatus().state, "crashed");
  } finally {
    await supervisor.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("child server terminates automatically if parent process is SIGKILLed (zero orphan leak)", async () => {
  const tmpRoot = createTempDir("davecal-sup-orphan-");
  const standaloneDir = path.join(tmpRoot, "standalone");
  const userDataDir = path.join(tmpRoot, "userData");
  const pidFile = path.join(tmpRoot, "child.pid");

  writeServerFixture(
    standaloneDir,
    `
      const fs = require("node:fs");
      const http = require("node:http");
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
      const server = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
      process.on("SIGTERM", () => server.close(() => process.exit(0)));
    `,
  );

  const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const compiledDir = path.join(tmpRoot, "compiled");
  await compileElectronTypeScript({ projectRoot, outDir: compiledDir });
  const compiledModuleUrl = pathToFileURL(path.join(compiledDir, "embedded-server.mjs")).href;

  const parentScript = `
    import { createEmbeddedServerSupervisor } from ${JSON.stringify(compiledModuleUrl)};
    const sup = createEmbeddedServerSupervisor({
      standaloneDir: ${JSON.stringify(standaloneDir)},
      userDataDir: ${JSON.stringify(userDataDir)},
      ownerSecret: ${JSON.stringify(TEST_OWNER_SECRET)},
      envelopeKey: ${JSON.stringify(TEST_ENVELOPE_KEY)},
      cronSecret: ${JSON.stringify(TEST_CRON_SECRET)},
      startupTimeoutMs: 5000,
      healthPollIntervalMs: 30,
    });
    const res = await sup.start();
    process.stdout.write("READY:" + res.pid + "\\n");
    setInterval(() => {}, 60000);
  `;

  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript], {
    cwd: projectRoot,
    env: { ...process.env, NODE_OPTIONS: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let grandchildPid = 0;
  try {
    grandchildPid = await new Promise<number>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        reject(new Error(`Parent did not signal READY in time. stderr=${stderr}`));
      }, 10_000);
      parent.stdout?.setEncoding("utf8");
      parent.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        const match = stdout.match(/READY:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      parent.stderr?.setEncoding("utf8");
      parent.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      parent.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Parent exited early (${code}). stderr=${stderr}`));
      });
    });

    assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid));
    parent.kill("SIGKILL");

    // Wait up to 3s for grandchild to notice parent stdin EOF and exit cleanly.
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && isPidAlive(grandchildPid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(grandchildPid), false, "Grandchild server should exit when parent is SIGKILLed");
  } finally {
    try {
      parent.kill("SIGKILL");
    } catch {
      // Ignore if already dead.
    }
    if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Ignore.
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
