import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RETIRED_AUTO_RELEASE_REASON,
  runAutoReleaseDmg,
} from "../scripts/auto-release-dmg";
import {
  assertExpoModulesProviderHasKeyCommands,
  assertMachOPlatform,
  buildSanitizedIosBuildEnv,
  parseVtoolPlatforms,
  validateWave6SimulatorBootReceipt,
} from "../scripts/build-ios-artifacts";
import {
  CANONICAL_PUBLIC_RELEASE_REPO_URL,
  decideNextReleaseTarget,
  formatWorkflowDraftMarker,
  isCanonicalPublicReleaseRepoUrl,
  isReleaseAssetSetComplete,
  LEGACY_MACOS_RELEASE_ASSETS,
  parseGitHubRepoSlugFromRemoteUrl,
  parseStrictSemver,
  REQUIRED_RELEASE_ASSETS,
  shouldMarkReleaseAsLatest,
  validateWorkflowOwnedDraft,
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
    resumeDraft: false,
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

  // 5. Dry-run workflow_dispatch (publish_release=false) builds without releasing (including on tag refs).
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

  const dryTagDispatch = decideNextReleaseTarget({
    eventName: "workflow_dispatch",
    ref: "refs/tags/v0.4.0",
    headSha: sha1,
    packageVersion: "0.4.0",
    dispatchPublishRelease: false,
    existingTags: [{ tag: "v0.4.0", commitSha: sha1 }],
    existingReleases: [],
  });
  assert.equal(dryTagDispatch.shouldBuild, true);
  assert.equal(dryTagDispatch.shouldRelease, false);
  assert.equal(dryTagDispatch.tag, null);

  // 5b. Fail-closed private/fork repository guard builds for verification without cutting tags or releases.
  assert.equal(isCanonicalPublicReleaseRepoUrl(CANONICAL_PUBLIC_RELEASE_REPO_URL), true);
  assert.equal(isCanonicalPublicReleaseRepoUrl(`${CANONICAL_PUBLIC_RELEASE_REPO_URL}-fork`), false);
  const privateRepoDecision = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: sha3,
    packageVersion: "0.4.0",
    isPublicReleaseRepo: false,
    existingTags: [],
    existingReleases: [],
  });
  assert.equal(privateRepoDecision.shouldBuild, true);
  assert.equal(privateRepoDecision.shouldRelease, false);
  assert.equal(privateRepoDecision.tag, null);
  assert.equal(privateRepoDecision.createTagRef, false);

  // 6. Verify .github/workflows/release-dmg.yml triggers automatically on main branch pushes and runs unified 4-job draft-to-publish pipeline.
  const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const workflowYaml = fs.readFileSync(
    path.join(projectRoot, ".github", "workflows", "release-dmg.yml"),
    "utf8",
  );
  assert.match(workflowYaml, /branches:\s*\n\s*-\s*main/);
  assert.match(workflowYaml, /scripts\/resolve-release-target\.ts/);
  assert.match(workflowYaml, /--require-bundled-oauth --version "\$RELEASE_VERSION"/);
  assert.match(workflowYaml, /runs-on:\s*macos-26/);
  assert.match(workflowYaml, /scripts\/build-ios-artifacts\.ts/);
  assert.match(workflowYaml, /LIVE_MAIN_SHA/);
  assert.match(workflowYaml, /validateWorkflowOwnedDraft/);
  assert.match(workflowYaml, /--draft=false/);
  assert.match(workflowYaml, /--latest="\$MAKE_LATEST"/);
});

test("Wave 6B unified release pipeline: 5-asset v0.5.0 completeness, draft resume, stale rerun guard, latest calculation, retired auto-release & iOS artifact guards", async () => {
  const shaOld = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const shaHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const shaMainTip = "cccccccccccccccccccccccccccccccccccccccc";

  // 1. Version-aware asset completeness: < v0.5.0 accepts 3 macOS assets; v0.5.0+ requires all 5 unified assets.
  assert.equal(REQUIRED_RELEASE_ASSETS.length, 5);
  assert.equal(
    isReleaseAssetSetComplete(LEGACY_MACOS_RELEASE_ASSETS, "v0.4.2"),
    true,
  );
  assert.equal(
    isReleaseAssetSetComplete(LEGACY_MACOS_RELEASE_ASSETS, "v0.5.0"),
    false,
  );
  assert.equal(
    isReleaseAssetSetComplete(REQUIRED_RELEASE_ASSETS, "v0.5.0"),
    true,
  );

  // 2. Unconditional dispatchPublishRelease === false never publishes regardless of eventName.
  const dryPush = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: shaHead,
    packageVersion: "0.5.0",
    dispatchPublishRelease: false,
    existingTags: [],
    existingReleases: [],
  });
  assert.equal(dryPush.shouldBuild, true);
  assert.equal(dryPush.shouldRelease, false);
  assert.equal(dryPush.tag, null);

  // 3. Interrupted draft at HEAD resumes exact v0.5.0 tag instead of bumping v0.5.0 -> v0.5.1!
  const resumeTaggedDraft = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: shaHead,
    packageVersion: "0.5.0",
    mainBranchHeadSha: shaHead,
    existingTags: [
      { tag: "v0.4.2", commitSha: shaOld },
      { tag: "v0.5.0", commitSha: shaHead },
    ],
    existingReleases: [
      {
        tag: "v0.4.2",
        draft: false,
        prerelease: false,
        assets: [...LEGACY_MACOS_RELEASE_ASSETS],
      },
      {
        tag: "v0.5.0",
        draft: true,
        prerelease: false,
        targetCommitish: shaHead,
        body: formatWorkflowDraftMarker(shaHead),
        assets: ["davecal-arm64.dmg"],
      },
    ],
  });
  assert.equal(resumeTaggedDraft.shouldBuild, true);
  assert.equal(resumeTaggedDraft.shouldRelease, true);
  assert.equal(resumeTaggedDraft.tag, "v0.5.0");
  assert.equal(resumeTaggedDraft.createTagRef, false);
  assert.equal(resumeTaggedDraft.resumeDraft, true);

  // Untagged draft anchored via workflow marker + targetCommitish === headSha also resumes v0.5.0 cleanly.
  const resumeUntaggedDraft = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: shaHead,
    packageVersion: "0.5.0",
    mainBranchHeadSha: shaMainTip, // Even if main advanced later, an already-anchored draft at shaHead can finish!
    existingTags: [{ tag: "v0.4.2", commitSha: shaOld }],
    existingReleases: [
      {
        tag: "v0.5.0",
        draft: true,
        prerelease: false,
        targetCommitish: shaHead,
        body: formatWorkflowDraftMarker(shaHead),
        assets: [],
      },
    ],
  });
  assert.equal(resumeUntaggedDraft.shouldRelease, true);
  assert.equal(resumeUntaggedDraft.tag, "v0.5.0");
  assert.equal(resumeUntaggedDraft.createTagRef, true);
  assert.equal(resumeUntaggedDraft.resumeDraft, true);

  // Auto-incremented v0.5.1 workflow draft (while package.json is 0.5.0) resumes cleanly via explicit tag ref!
  const resumeAutoBumpedTagDraft = decideNextReleaseTarget({
    eventName: "workflow_dispatch",
    ref: "refs/tags/v0.5.1",
    headSha: shaHead,
    packageVersion: "0.5.0",
    dispatchPublishRelease: true,
    existingTags: [
      { tag: "v0.5.0", commitSha: shaOld },
      { tag: "v0.5.1", commitSha: shaHead },
    ],
    existingReleases: [
      {
        tag: "v0.5.0",
        draft: false,
        prerelease: false,
        assets: [...REQUIRED_RELEASE_ASSETS],
      },
      {
        tag: "v0.5.1",
        draft: true,
        prerelease: false,
        targetCommitish: shaHead,
        body: formatWorkflowDraftMarker(shaHead),
        assets: ["davecal-arm64.dmg"],
      },
    ],
  });
  assert.equal(resumeAutoBumpedTagDraft.shouldRelease, true);
  assert.equal(resumeAutoBumpedTagDraft.version, "0.5.1");
  assert.equal(resumeAutoBumpedTagDraft.tag, "v0.5.1");
  assert.equal(resumeAutoBumpedTagDraft.resumeDraft, true);

  // Operator-created draft (missing workflow marker, prerelease=true, or extra non-workflow asset) is rejected!
  assert.equal(
    validateWorkflowOwnedDraft(
      {
        tag: "v0.5.0",
        draft: true,
        prerelease: false,
        targetCommitish: "main",
        body: "Manual operator draft notes",
        assets: [],
      },
      shaHead,
    ).ok,
    false,
  );
  assert.equal(
    validateWorkflowOwnedDraft(
      {
        tag: "v0.5.0",
        draft: true,
        prerelease: true,
        targetCommitish: shaHead,
        body: formatWorkflowDraftMarker(shaHead),
        assets: [],
      },
      shaHead,
    ).ok,
    false,
  );
  assert.equal(
    validateWorkflowOwnedDraft(
      {
        tag: "v0.5.0",
        draft: true,
        prerelease: false,
        targetCommitish: shaHead,
        body: formatWorkflowDraftMarker(shaHead),
        assets: ["davecal-arm64.dmg", "operator-notes.pdf"],
      },
      shaHead,
    ).ok,
    false,
  );

  // 4. Stale untagged main rerun (headSha behind mainBranchHeadSha) refuses to allocate a brand-new higher semver!
  const staleMainRerun = decideNextReleaseTarget({
    eventName: "push",
    ref: "refs/heads/main",
    headSha: shaOld,
    packageVersion: "0.5.0",
    mainBranchHeadSha: shaMainTip,
    existingTags: [{ tag: "v0.5.0", commitSha: shaMainTip }],
    existingReleases: [
      {
        tag: "v0.5.0",
        draft: false,
        prerelease: false,
        assets: [...REQUIRED_RELEASE_ASSETS],
      },
    ],
  });
  assert.equal(staleMainRerun.shouldBuild, true);
  assert.equal(staleMainRerun.shouldRelease, false);
  assert.equal(staleMainRerun.tag, null);

  // 5. Incomplete non-draft release at HEAD throws instead of silently bumping v0.5.0 -> v0.5.1.
  assert.throws(
    () =>
      decideNextReleaseTarget({
        eventName: "push",
        ref: "refs/heads/main",
        headSha: shaHead,
        packageVersion: "0.5.0",
        existingTags: [{ tag: "v0.5.0", commitSha: shaHead }],
        existingReleases: [
          {
            tag: "v0.5.0",
            draft: false,
            prerelease: false,
            assets: ["davecal-arm64.dmg"],
          },
        ],
      }),
    /is incomplete/,
  );

  // 6. shouldMarkReleaseAsLatest prevents backfilled older tags from stealing Latest.
  assert.equal(
    shouldMarkReleaseAsLatest("v0.5.0", [
      { tag: "v0.4.2", draft: false, prerelease: false, assets: [] },
    ]),
    true,
  );
  assert.equal(
    shouldMarkReleaseAsLatest("v0.4.3", [
      { tag: "v0.5.0", draft: false, prerelease: false, assets: [] },
    ]),
    false,
  );

  // 7. Retired auto-release-dmg.ts performs zero side effects.
  const retired = await runAutoReleaseDmg({ repoRoot: process.cwd() });
  assert.deepEqual(retired, {
    status: "skipped",
    tag: null,
    reason: RETIRED_AUTO_RELEASE_REASON,
  });

  // 8. iOS build-ios-artifacts.ts Mach-O platform & environment sanitization helpers.
  const sanitizedEnv = buildSanitizedIosBuildEnv(
    {
      PATH: "/usr/bin",
      DAVECAL_BUNDLED_GOOGLE_CLIENT_ID: "desktop-id",
      DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET: "desktop-secret",
      DAVECAL_IOS_BOOT_PROBE: "1",
    },
    "0.5.0",
  );
  assert.equal(sanitizedEnv.DAVECAL_BUNDLED_GOOGLE_CLIENT_ID, undefined);
  assert.equal(sanitizedEnv.DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET, undefined);
  assert.equal(sanitizedEnv.DAVECAL_IOS_BOOT_PROBE, undefined);
  assert.equal(sanitizedEnv.DAVECAL_RELEASE_VERSION, "0.5.0");

  const simVtool = `davecal:\nLoad command 11\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform IOSSIMULATOR\n    minos 16.4\n      sdk 18.2`;
  const iosVtool = `davecal:\nLoad command 11\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform IOS\n    minos 16.4\n      sdk 18.2`;
  assert.deepEqual(parseVtoolPlatforms(simVtool), ["IOSSIMULATOR"]);
  assert.deepEqual(parseVtoolPlatforms(iosVtool), ["IOS"]);
  assert.doesNotThrow(() =>
    assertMachOPlatform({
      vtoolOutput: simVtool,
      expectedPlatform: "IOSSIMULATOR",
      label: "simulator",
    }),
  );
  assert.doesNotThrow(() =>
    assertMachOPlatform({
      vtoolOutput: iosVtool,
      expectedPlatform: "IOS",
      label: "device-ipa",
    }),
  );
  assert.throws(
    () =>
      assertMachOPlatform({
        vtoolOutput: simVtool,
        expectedPlatform: "IOS",
        label: "wrong-ipa",
      }),
    /Expected Mach-O platform IOS/,
  );

  assert.doesNotThrow(() =>
    assertExpoModulesProviderHasKeyCommands(
      "public class ExpoModulesProvider { let m = DavecalKeyCommandsModule.self; let h = DavecalKeyCommandsReactDelegateHandler.self }",
    ),
  );
  assert.throws(
    () => assertExpoModulesProviderHasKeyCommands("public class ExpoModulesProvider {}"),
    /DavecalKeyCommandsModule/,
  );

  assert.doesNotThrow(() =>
    validateWave6SimulatorBootReceipt({
      rawReceiptJson: JSON.stringify({
        status: "rendered",
        wave: 6,
        keyCommandsModuleLinked: true,
        searchProbeMatches: 1,
        slotTapProbeOk: true,
        commandCenterDateJumpOk: true,
        storeReady: true,
        timeGridRendered: true,
        timeGridHeight: 1344,
        timeGridDayCount: 3,
        monthGridRendered: true,
        monthWeeks: 5,
        monthRowCount: 5,
        monthGridHeight: 310,
        quickCreateRendered: true,
        detailSheetRendered: true,
        steppedMinuteOfDay: 855,
        dstSpringOptions: 92,
        dstFallOptions: 100,
        dstFallDistinctInstants: true,
        prefsRoundTripOk: true,
        safeLinksOk: true,
        editPayloadOk: true,
        tzOverlapMinutes: 60,
        snappedDropIso: "2026-12-24T18:15:00.000Z",
        cursorRoundTrip: "9007199254740993",
        cursorIncremented: "9007199254740994",
        launchedAtMs: 2_000,
        bundleId: "com.example.davecal.ios",
        activeScreen: "onboarding",
        connectionMode: null,
        persistedAccountCount: 0,
        themeCount: 12,
        horizonDays: 7,
        mergedCount: 1,
        parsedTitle: "Design review",
        width: 393,
        height: 852,
      }),
      expectedBundleId: "com.example.davecal.ios",
      launchStartMs: 1_500,
    }),
  );
});
