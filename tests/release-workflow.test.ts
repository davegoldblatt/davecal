import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  decideNextReleaseTarget,
  parseGitHubRepoSlugFromRemoteUrl,
  parseStrictSemver,
} from "../scripts/resolve-release-target";
import {
  smokeTestStandaloneServer,
  validateBundledOAuthInAppBundle,
  validateStandaloneDir,
  verifySha256Sums,
  writeSha256Sums,
} from "../scripts/verify-release-bundle";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("smokeTestStandaloneServer verifies /api/health, static assets, env isolation, and clean shutdown", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-smoke-ok-"));
  const pidFile = path.join(tmpDir, "child.pid");
  const envFile = path.join(tmpDir, "child-env.json");
  const serverScript = path.join(tmpDir, "server.mjs");

  fs.writeFileSync(
    serverScript,
    `
      import fs from "node:fs";
      import http from "node:http";
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
        ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
        HOSTNAME: process.env.HOSTNAME ?? null,
        DATABASE_URL: process.env.DATABASE_URL ?? null,
        NODE_PATH: process.env.NODE_PATH ?? null,
        NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
        DAVECAL_PGLITE_DIR: process.env.DAVECAL_PGLITE_DIR ?? null,
        DAVECAL_DISABLE_LOCAL_VAULT: process.env.DAVECAL_DISABLE_LOCAL_VAULT ?? null,
      }));
      const server = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
          return;
        }
        if (req.url === "/_next/static/chunks/app.js") {
          res.writeHead(200, { "content-type": "application/javascript" });
          res.end("console.log('ok');");
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
      process.on("SIGTERM", () => server.close(() => process.exit(0)));
    `,
  );

  const prevDbUrl = process.env.DATABASE_URL;
  const prevNodePath = process.env.NODE_PATH;
  process.env.DATABASE_URL = "postgres://should-be-stripped@localhost/nope";
  process.env.NODE_PATH = "/tmp/should-be-stripped";

  try {
    const result = await smokeTestStandaloneServer({
      executablePath: process.execPath,
      serverJsPath: serverScript,
      cwd: tmpDir,
      sampleStaticAssetUrlPath: "/_next/static/chunks/app.js",
      startupTimeoutMs: 5_000,
    });

    assert.equal(result.health.ok, true);
    assert.equal(result.health.db, "ok");
    assert.equal(result.health.driver, "pglite");

    const capturedEnv = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<string, string | null>;
    assert.equal(capturedEnv.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(capturedEnv.HOSTNAME, "127.0.0.1");
    assert.equal(capturedEnv.DATABASE_URL, null);
    assert.equal(capturedEnv.NODE_PATH, null);
    assert.equal(capturedEnv.NODE_OPTIONS, null);
    assert.equal(capturedEnv.DAVECAL_DISABLE_LOCAL_VAULT, "1");
    assert.ok(capturedEnv.DAVECAL_PGLITE_DIR && capturedEnv.DAVECAL_PGLITE_DIR.length > 0);
    assert.equal(fs.existsSync(capturedEnv.DAVECAL_PGLITE_DIR), false);

    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(isPidAlive(childPid), false);
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevNodePath === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = prevNodePath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("smokeTestStandaloneServer rejects HTTP 200 health payload with non-pglite driver and terminates child", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-smoke-bad-driver-"));
  const pidFile = path.join(tmpDir, "child.pid");
  const serverScript = path.join(tmpDir, "server.mjs");

  fs.writeFileSync(
    serverScript,
    `
      import fs from "node:fs";
      import http from "node:http";
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, db: "ok", driver: "pg" }));
      });
      server.listen(Number(process.env.PORT), process.env.HOSTNAME);
      process.on("SIGTERM", () => server.close(() => process.exit(0)));
    `,
  );

  try {
    await assert.rejects(
      () =>
        smokeTestStandaloneServer({
          executablePath: process.execPath,
          serverJsPath: serverScript,
          cwd: tmpDir,
          startupTimeoutMs: 5_000,
        }),
      /unexpected payload/,
    );
    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(isPidAlive(childPid), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("smokeTestStandaloneServer fails fast on early exit and kills unresponsive children cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-smoke-fail-"));
  try {
    const crashScript = path.join(tmpDir, "crash.mjs");
    fs.writeFileSync(crashScript, 'console.error("fatal boot error"); process.exit(2);\n');

    const start = Date.now();
    await assert.rejects(
      () =>
        smokeTestStandaloneServer({
          executablePath: process.execPath,
          serverJsPath: crashScript,
          cwd: tmpDir,
          startupTimeoutMs: 10_000,
        }),
      /exited before passing smoke check/,
    );
    assert.ok(Date.now() - start < 4_000, "Early exit should fail fast well before startup timeout");

    const hangPidFile = path.join(tmpDir, "hang.pid");
    const hangScript = path.join(tmpDir, "hang.mjs");
    fs.writeFileSync(
      hangScript,
      `
        import fs from "node:fs";
        fs.writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid));
        process.on("SIGTERM", () => {}); // Ignore SIGTERM to verify SIGKILL escalation
        setInterval(() => {}, 10_000);
      `,
    );

    await assert.rejects(
      () =>
        smokeTestStandaloneServer({
          executablePath: process.execPath,
          serverJsPath: hangScript,
          cwd: tmpDir,
          startupTimeoutMs: 600,
          requestTimeoutMs: 250,
          shutdownGraceMs: 250,
        }),
      /Timed out waiting/,
    );
    const hangPid = Number(fs.readFileSync(hangPidFile, "utf8"));
    assert.equal(isPidAlive(hangPid), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateStandaloneDir enforces PGlite assets and rejects leaked .env files; SHA256SUMS detects tampering and missing entries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-release-verify-"));
  try {
    const standalone = path.join(tmpDir, "standalone");
    const pgliteDist = path.join(standalone, "node_modules", "@electric-sql", "pglite", "dist");
    const staticChunks = path.join(standalone, ".next", "static", "chunks");
    fs.mkdirSync(pgliteDist, { recursive: true });
    fs.mkdirSync(staticChunks, { recursive: true });
    fs.writeFileSync(path.join(standalone, "server.js"), "console.log('server');");
    fs.writeFileSync(path.join(pgliteDist, "postgres.wasm"), "wasm-bytes");
    fs.writeFileSync(path.join(pgliteDist, "postgres.data"), "data-bytes");
    fs.writeFileSync(path.join(staticChunks, "main.js"), "console.log('chunk');");

    const validated = validateStandaloneDir(standalone);
    assert.equal(validated.sampleStaticAssetUrlPath, "/_next/static/chunks/main.js");

    // Leaked .env.production must fail validation immediately.
    const leakedEnv = path.join(standalone, ".env.production");
    fs.writeFileSync(leakedEnv, "DAVECAL_OWNER_SECRET=secret-value\n");
    assert.throws(() => validateStandaloneDir(standalone), /forbidden environment file/);
    fs.rmSync(leakedEnv);

    // Missing postgres.wasm must fail validation.
    fs.rmSync(path.join(pgliteDist, "postgres.wasm"));
    assert.throws(() => validateStandaloneDir(standalone), /Missing or empty PGlite runtime file/);

    // Checksums: generate, verify, reject partial manifest, reject tampered bytes.
    const releaseDir = path.join(tmpDir, "release");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, "davecal-arm64.dmg"), "dmg-binary-v1");
    fs.writeFileSync(path.join(releaseDir, "davecal-arm64.zip"), "zip-binary-v1");

    await writeSha256Sums(releaseDir, ["davecal-arm64.dmg", "davecal-arm64.zip"]);
    const verified = await verifySha256Sums(releaseDir, "SHA256SUMS.txt", [
      "davecal-arm64.dmg",
      "davecal-arm64.zip",
    ]);
    assert.deepEqual(verified, ["davecal-arm64.dmg", "davecal-arm64.zip"]);

    // Partial manifest missing one expected asset must fail.
    const sumsPath = path.join(releaseDir, "SHA256SUMS.txt");
    const fullSums = fs.readFileSync(sumsPath, "utf8");
    const firstLineOnly = `${fullSums.split("\n")[0]}\n`;
    fs.writeFileSync(sumsPath, firstLineOnly);
    await assert.rejects(
      () => verifySha256Sums(releaseDir, "SHA256SUMS.txt", ["davecal-arm64.dmg", "davecal-arm64.zip"]),
      /missing required asset/,
    );

    // Restoring manifest and tampering with asset bytes must fail.
    fs.writeFileSync(sumsPath, fullSums);
    fs.writeFileSync(path.join(releaseDir, "davecal-arm64.dmg"), "dmg-binary-tampered");
    await assert.rejects(
      () => verifySha256Sums(releaseDir, "SHA256SUMS.txt", ["davecal-arm64.dmg", "davecal-arm64.zip"]),
      /SHA-256 mismatch/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateBundledOAuthInAppBundle rejects malformed packaged JSON even when valid env credentials exist", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-bundled-verify-"));
  const prevId = process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_ID;
  const prevSecret = process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET;
  process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_ID = "valid-env-client-id-12345";
  process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET = "valid-env-secret-67890";

  try {
    const appDir = path.join(tmpDir, "davecal.app");
    const resourcesDir = path.join(appDir, "Contents", "Resources");
    fs.mkdirSync(resourcesDir, { recursive: true });

    // Absent file: optional returns false, required throws.
    assert.equal(validateBundledOAuthInAppBundle(appDir, { required: false }), false);
    assert.throws(
      () => validateBundledOAuthInAppBundle(appDir, { required: true }),
      /Missing required bundled OAuth resource/,
    );

    // Malformed packaged JSON must fail even though process.env has valid credentials.
    const bundledPath = path.join(resourcesDir, "bundled-oauth.json");
    fs.writeFileSync(bundledPath, "{not-valid-json", "utf8");
    assert.throws(
      () => validateBundledOAuthInAppBundle(appDir, { required: true }),
      /failed strict validation/,
    );

    // Valid packaged JSON passes only as source === "resource".
    fs.writeFileSync(
      bundledPath,
      JSON.stringify({
        version: 1,
        googleClientId: "packaged-resource-client-id-123",
        googleClientSecret: "packaged-resource-secret-456",
      }),
      "utf8",
    );
    assert.equal(validateBundledOAuthInAppBundle(appDir, { required: true }), true);
  } finally {
    if (prevId === undefined) delete process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_ID;
    else process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET;
    else process.env.DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET = prevSecret;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decideNextReleaseTarget auto-releases every main push with monotonic semver and wires release-dmg.yml to main pushes", () => {
  const sha1 = "1111111111111111111111111111111111111111";
  const sha2 = "2222222222222222222222222222222222222222";
  const sha3 = "3333333333333333333333333333333333333333";
  const completeAssets = ["davecal-arm64.dmg", "davecal-arm64.zip", "SHA256SUMS.txt"];

  assert.deepEqual(parseStrictSemver("v0.4.0"), { major: 0, minor: 4, patch: 0 });
  assert.equal(parseStrictSemver("0.4"), null);
  assert.equal(
    parseGitHubRepoSlugFromRemoteUrl("https://github.com/owner-example/repo-example.git"),
    "owner-example/repo-example",
  );
  assert.equal(
    parseGitHubRepoSlugFromRemoteUrl(["git", "github.com:owner-example/repo-example.git"].join("@")),
    "owner-example/repo-example",
  );
  assert.equal(parseGitHubRepoSlugFromRemoteUrl("/tmp/local-bare.git"), null);

  // 1. Bumped package.json (0.4.0 > v0.3.0) uses v0.4.0 directly on push to main.
  const firstAuto = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: sha1,
    packageVersion: "0.4.0",
    existingTags: [{ tag: "v0.3.0", commitSha: "0000000000000000000000000000000000000000" }],
    existingReleases: [{ tag: "v0.3.0", draft: false, prerelease: false, assets: completeAssets }],
  });
  assert.deepEqual(firstAuto, {
    shouldBuild: true,
    shouldRelease: true,
    version: "0.4.0",
    tag: "v0.4.0",
    createTagRef: true,
    reason: "Auto-releasing main (1111111) as v0.4.0.",
  });

  // 2. Subsequent push to main without editing package.json auto-increments to v0.4.1, then v0.4.2.
  const secondAuto = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: sha2,
    packageVersion: "0.4.0",
    existingTags: [{ tag: "v0.4.0", commitSha: sha1 }],
    existingReleases: [{ tag: "v0.4.0", draft: false, prerelease: false, assets: completeAssets }],
  });
  assert.equal(secondAuto.shouldBuild, true);
  assert.equal(secondAuto.shouldRelease, true);
  assert.equal(secondAuto.version, "0.4.1");
  assert.equal(secondAuto.tag, "v0.4.1");
  assert.equal(secondAuto.createTagRef, true);

  const thirdAuto = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: sha3,
    packageVersion: "0.4.0",
    existingTags: [
      { tag: "v0.4.0", commitSha: sha1 },
      { tag: "v0.4.1", commitSha: sha2 },
    ],
    existingReleases: [
      { tag: "v0.4.0", draft: false, prerelease: false, assets: completeAssets },
      { tag: "v0.4.1", draft: false, prerelease: false, assets: completeAssets },
    ],
  });
  assert.equal(thirdAuto.version, "0.4.2");
  assert.equal(thirdAuto.tag, "v0.4.2");

  // 3. Re-running on a HEAD commit that already has a complete release is an idempotent no-op.
  const alreadyDone = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: sha2,
    packageVersion: "0.4.0",
    existingTags: [{ tag: "v0.4.1", commitSha: sha2 }],
    existingReleases: [{ tag: "v0.4.1", draft: false, prerelease: false, assets: completeAssets }],
  });
  assert.equal(alreadyDone.shouldBuild, false);
  assert.equal(alreadyDone.shouldRelease, false);
  assert.equal(alreadyDone.tag, "v0.4.1");

  // 4. Explicit tag push enforces package.json match when unpublished.
  assert.throws(
    () =>
      decideNextReleaseTarget({
        eventName: "push",
        ref: "refs/tags/v0.9.0",
        headSha: sha3,
        packageVersion: "0.4.0",
        existingTags: [{ tag: "v0.9.0", commitSha: sha3 }],
        existingReleases: [],
      }),
    /does not match package\.json version/,
  );

  // 5. Dry-run workflow_dispatch (publish_release=false) builds without releasing.
  const dryDispatch = decideNextReleaseTarget({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    headSha: sha3,
    packageVersion: "0.4.0",
    dispatchPublishRelease: false,
    existingTags: [],
    existingReleases: [],
  });
  assert.equal(dryDispatch.shouldBuild, true);
  assert.equal(dryDispatch.shouldRelease, false);
  assert.equal(dryDispatch.tag, null);

  // 6. Verify .github/workflows/release-dmg.yml triggers automatically on main branch pushes and marks releases --latest.
  const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const workflowYaml = fs.readFileSync(
    path.join(projectRoot, ".github", "workflows", "release-dmg.yml"),
    "utf8",
  );
  assert.match(workflowYaml, /branches:\s*\n\s*-\s*main/);
  assert.match(workflowYaml, /scripts\/resolve-release-target\.ts/);
  assert.match(workflowYaml, /--require-bundled-oauth --version "\$RELEASE_VERSION"/);
  assert.match(workflowYaml, /--latest/);
});
