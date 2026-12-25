import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileElectronTypeScript, discoverElectronTsEntries } from "../electron/compile.mjs";
import {
  createAppIconPng,
  createSolidDotPng,
  createTrayCalendarTemplatePng,
} from "../electron/png.mjs";
import {
  APP_ID,
  createMacBuilderConfig,
  installAppBundleSafely,
  parseBuildArgs,
  RELEASE_ARTIFACT_NAME,
  resolveBuildBundledOAuthFromEnv,
  resolveBuildTargets,
  stageBundledOAuthResource,
  stageStandaloneBundle,
  verifyCompiledElectronEntries,
  verifyStagedStandaloneDir,
} from "../scripts/build-mac-app";

test("parseBuildArgs, resolveBuildTargets, and createMacBuilderConfig enforce arm64 standalone DMG packaging rules", () => {
  const dirArgs = parseBuildArgs([
    "--dir",
    "--install",
    "--skip-next-build",
    "--thin",
    "--out-dir",
    "out-rel",
    "--applications-dir",
    "/tmp/Apps",
  ]);
  assert.equal(dirArgs.dirOnly, true);
  assert.equal(dirArgs.install, true);
  assert.equal(dirArgs.skipNextBuild, true);
  assert.equal(dirArgs.thin, true);
  assert.equal(dirArgs.outDir, "out-rel");
  assert.equal(dirArgs.applicationsDir, "/tmp/Apps");
  assert.deepEqual(resolveBuildTargets(dirArgs), ["dir"]);

  const defaultTargets = resolveBuildTargets(parseBuildArgs([]));
  assert.deepEqual(defaultTargets, ["dir", "dmg", "zip"]);

  const dmgTargets = resolveBuildTargets(parseBuildArgs(["--dmg"]));
  assert.deepEqual(dmgTargets, ["dir", "dmg", "zip"]);

  const config = createMacBuilderConfig({
    projectRoot: "/tmp/davecal-test",
    outDir: "release",
    iconPath: "/tmp/davecal-test/dist-electron/assets/icon.icns",
    targets: ["dir", "dmg", "zip"],
    standaloneStageRoot: "/tmp/davecal-stage",
  });

  assert.equal(config.appId, APP_ID);
  assert.equal(config.productName, "davecal");
  assert.equal(config.extraMetadata.main, "electron/main.mjs");
  assert.ok(config.files.includes("!node_modules/**/*"));
  assert.equal(config.mac.artifactName, RELEASE_ARTIFACT_NAME);
  assert.deepEqual(config.mac.target, [
    { target: "dir", arch: ["arm64"] },
    { target: "dmg", arch: ["arm64"] },
    { target: "zip", arch: ["arm64"] },
  ]);
  assert.equal(config.mac.identity, "-");
  assert.equal(config.mac.hardenedRuntime, false);
  assert.deepEqual(config.extraResources, [
    {
      from: path.resolve("/tmp/davecal-stage"),
      to: ".",
      filter: ["standalone/**/*"],
    },
  ]);

  const thinConfig = createMacBuilderConfig({
    projectRoot: "/tmp/davecal-test",
    outDir: "release",
    iconPath: "/tmp/davecal-test/dist-electron/assets/icon.icns",
    targets: ["dir"],
  });
  assert.ok(thinConfig.files.includes("!mobile/**/*"));
  assert.equal("extraResources" in thinConfig, false);
  assert.equal("version" in thinConfig.extraMetadata, false);

  const versionedArgs = parseBuildArgs(["--dmg", "--version", "v0.4.2"]);
  assert.equal(versionedArgs.versionOverride, "0.4.2");
  assert.throws(() => parseBuildArgs(["--version", "not-a-version"]), /valid semver/);

  const versionedConfig = createMacBuilderConfig({
    projectRoot: "/tmp/davecal-test",
    outDir: "release",
    iconPath: "/tmp/davecal-test/dist-electron/assets/icon.icns",
    targets: ["dir", "dmg", "zip"],
    versionOverride: versionedArgs.versionOverride,
  });
  assert.equal(versionedConfig.extraMetadata.version, "0.4.2");
});

test("compileElectronTypeScript auto-discovers sorted electron/*.ts files and emits plain-Node .mjs modules", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-compile-"));
  try {
    const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const discovered = discoverElectronTsEntries(path.join(projectRoot, "electron"));
    assert.ok(discovered.includes("bundled-oauth.ts"));
    assert.ok(discovered.includes("credentials.ts"));
    assert.ok(discovered.includes("embedded-server.ts"));
    assert.ok(discovered.includes("menubar.ts"));
    assert.ok(discovered.includes("onboarding.ts"));
    assert.ok(discovered.includes("standalone-config.ts"));
    assert.equal(
      discovered.some((f) => f.endsWith(".d.ts")),
      false,
    );
    assert.deepEqual(
      discovered,
      [...discovered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );

    const result = await compileElectronTypeScript({ projectRoot, outDir: tempDir });
    assert.equal(result.compiledFiles.length, discovered.length);
    for (const tsFile of discovered) {
      assert.ok(fs.existsSync(path.join(tempDir, tsFile.replace(/\.ts$/, ".mjs"))));
    }

    verifyCompiledElectronEntries(tempDir);

    // Prove dist-electron/menubar.mjs executes agenda, HUD, and DesktopCalendarStore in plain Node
    // from an isolated temp directory where ../src does not exist.
    const { spawnSync } = await import("node:child_process");
    const { pathToFileURL } = await import("node:url");
    const menubarUrl = pathToFileURL(path.join(tempDir, "menubar.mjs")).href;
    const isolatedProbe = `
      import * as mb from ${JSON.stringify(menubarUrl)};
      const store = new mb.DesktopCalendarStore("https://cal.example");
      const nowMs = Date.parse("2026-12-24T17:00:00.000Z");
      store.applyPollBootstrap({
        cursor: "42",
        serverTimeIso: "2026-12-24T17:00:00.000Z",
        accounts: [{
          id: "acc-1",
          email: "owner@example.com",
          displayName: "Owner",
          shortLabel: "OWN",
          colorHex: "#2563EB",
          enabled: true,
          lastSyncedAt: "2026-12-24T17:00:00.000Z",
          syncError: null,
          changeSeq: "1",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-12-24T17:00:00.000Z",
        }],
        calendars: [{
          id: "cal-1",
          accountId: "acc-1",
          googleCalendarId: "owner@example.com",
          summary: "Primary",
          primary: true,
          accessRole: "owner",
          visible: true,
          muted: false,
          timeZone: "UTC",
          changeSeq: "2",
          updatedAt: "2026-12-24T17:00:00.000Z",
        }],
        events: [{
          id: "ev-1",
          accountId: "acc-1",
          subCalendarId: "cal-1",
          googleEventId: "g-1",
          iCalUid: "uid-1@example.com",
          status: "confirmed",
          title: "Standup",
          description: null,
          location: null,
          htmlLink: null,
          conferenceUrl: "https://meet.google.com/abc-defg-hij",
          startIso: "2026-12-24T17:00:30.000Z",
          endIso: "2026-12-24T17:30:00.000Z",
          isAllDay: false,
          timeZone: "UTC",
          organizerEmail: "owner@example.com",
          selfResponseStatus: "accepted",
          attendees: [{ email: "owner@example.com", self: true, organizer: true, responseStatus: "accepted" }],
          recurringEventId: null,
          etag: "etag-1",
          deletedAt: null,
          changeSeq: "3",
          updatedAt: "2026-12-24T17:00:00.000Z",
        }],
      });
      const invited = store.getInvitedMergedEvents();
      if (invited.length !== 1) throw new Error("Expected 1 invited merged event, got " + invited.length);
      const snap = mb.resolveMenuBarSnapshot(invited, nowMs, { timeZone: "UTC", ownEmails: ["owner@example.com"] });
      if (!snap.nextEvent || snap.nextEvent.title !== "Standup") throw new Error("Unexpected snapshot: " + JSON.stringify(snap));
      const hud = mb.evaluatePreMeetingHud(invited, mb.createPreMeetingHudTracker(), nowMs, { timeZone: "UTC", ownEmails: ["owner@example.com"] });
      if (!hud || hud.secondsUntilStart !== 30) throw new Error("Unexpected HUD candidate: " + JSON.stringify(hud));
    `;
    const probeRes = spawnSync(process.execPath, ["--input-type=module", "-e", isolatedProbe], {
      cwd: tempDir,
      env: { ...process.env, NODE_OPTIONS: "" },
      encoding: "utf8",
    });
    assert.equal(
      probeRes.status,
      0,
      `Isolated dist-electron/menubar.mjs execution failed: ${probeRes.stderr || probeRes.stdout}`,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("stageStandaloneBundle resolves nested worktree layout, copies static/public/PGlite assets, strips .env*, and rejects symlinks", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-stage-test-"));
  try {
    const tracingRoot = tmpRoot;
    const realRepoNodeModules = path.join(tmpRoot, "main-repo", "node_modules");
    const fakeProjectRoot = path.join(tmpRoot, "worktrees", "feature");
    const stageRoot = path.join(tmpRoot, "stage-out");

    // Create synthetic installed @electric-sql/pglite package in realRepoNodeModules.
    const pgliteDist = path.join(realRepoNodeModules, "@electric-sql", "pglite", "dist");
    fs.mkdirSync(path.join(pgliteDist, "fs"), { recursive: true });
    fs.writeFileSync(
      path.join(realRepoNodeModules, "@electric-sql", "pglite", "package.json"),
      JSON.stringify({ name: "@electric-sql/pglite", version: "0.2.17" }),
    );
    fs.writeFileSync(path.join(pgliteDist, "postgres.wasm"), Buffer.from("wasm-bytes"));
    fs.writeFileSync(path.join(pgliteDist, "postgres.data"), Buffer.from("data-bytes"));
    fs.writeFileSync(path.join(pgliteDist, "index.js"), "export class PGlite {}");
    fs.writeFileSync(path.join(pgliteDist, "index.js.map"), "sourcemap-excluded");
    fs.writeFileSync(path.join(pgliteDist, "fs", "nodefs.js"), "export {};");

    // Worktree node_modules is a symlink pointing to realRepoNodeModules.
    fs.mkdirSync(fakeProjectRoot, { recursive: true });
    fs.symlinkSync(realRepoNodeModules, path.join(fakeProjectRoot, "node_modules"));

    // Create Next.js required-server-files.json with relativeAppDir + outputFileTracingRoot.
    const nextDir = path.join(fakeProjectRoot, ".next");
    fs.mkdirSync(path.join(nextDir, "static", "chunks"), { recursive: true });
    fs.writeFileSync(path.join(nextDir, "static", "chunks", "app.js"), "console.log('ok');");
    fs.writeFileSync(
      path.join(nextDir, "required-server-files.json"),
      JSON.stringify({
        relativeAppDir: "worktrees/feature",
        config: { outputFileTracingRoot: tracingRoot },
      }),
    );

    // Optional public/ directory.
    fs.mkdirSync(path.join(fakeProjectRoot, "public"), { recursive: true });
    fs.writeFileSync(path.join(fakeProjectRoot, "public", "robots.txt"), "User-agent: *");

    // Nested standalone layout emitted by Next.js when outputFileTracingRoot is common ancestor.
    const standaloneRoot = path.join(nextDir, "standalone");
    const nestedAppDir = path.join(standaloneRoot, "worktrees", "feature");
    fs.mkdirSync(path.join(nestedAppDir, ".next"), { recursive: true });
    const syntheticHomePath = ["", "Users", "builder-example"].join("/");
    fs.writeFileSync(
      path.join(nestedAppDir, "server.js"),
      `const nextConfig = ${JSON.stringify({
        output: "standalone",
        outputFileTracingRoot: syntheticHomePath,
        turbopack: { root: syntheticHomePath },
      })}\nconsole.log('server');`,
    );
    fs.writeFileSync(
      path.join(nestedAppDir, ".next", "required-server-files.json"),
      JSON.stringify({
        appDir: `${syntheticHomePath}/repo`,
        relativeAppDir: "worktrees/feature",
        config: { outputFileTracingRoot: syntheticHomePath },
      }),
    );
    fs.writeFileSync(path.join(nestedAppDir, "package.json"), JSON.stringify({ name: "davecal" }));
    fs.writeFileSync(path.join(nestedAppDir, ".env.production"), "SECRET=should-be-stripped");
    fs.writeFileSync(path.join(nestedAppDir, ".env"), "LOCAL=should-be-stripped");
    // Symlinked node_modules inside nested app dir (should be skipped in favor of traced node_modules).
    fs.symlinkSync(realRepoNodeModules, path.join(nestedAppDir, "node_modules"));

    // Traced production node_modules under standaloneRoot/main-repo/node_modules (including react-dom/server.js).
    const tracedNodeModules = path.join(standaloneRoot, "main-repo", "node_modules");
    fs.mkdirSync(path.join(tracedNodeModules, "next"), { recursive: true });
    fs.writeFileSync(
      path.join(tracedNodeModules, "next", "package.json"),
      JSON.stringify({ name: "next", version: "15.5.29" }),
    );
    fs.mkdirSync(path.join(tracedNodeModules, "react-dom"), { recursive: true });
    fs.writeFileSync(path.join(tracedNodeModules, "react-dom", "server.js"), "// decoy server.js");

    const verified = stageStandaloneBundle(fakeProjectRoot, stageRoot);
    assert.equal(verified.standaloneDir, path.join(stageRoot, "standalone"));
    assert.ok(verified.pgliteWasmBytes > 0);
    assert.ok(verified.pgliteDataBytes > 0);

    // Confirm real static, public, next, and pglite files exist and .env* + .map files were stripped.
    assert.ok(fs.existsSync(path.join(verified.standaloneDir, "server.js")));
    assert.ok(fs.existsSync(path.join(verified.standaloneDir, ".next", "static", "chunks", "app.js")));
    assert.ok(fs.existsSync(path.join(verified.standaloneDir, "public", "robots.txt")));
    assert.ok(
      fs.existsSync(
        path.join(verified.standaloneDir, "node_modules", "@electric-sql", "pglite", "dist", "postgres.wasm"),
      ),
    );
    assert.equal(
      fs.existsSync(
        path.join(verified.standaloneDir, "node_modules", "@electric-sql", "pglite", "dist", "index.js.map"),
      ),
      false,
    );
    assert.equal(fs.existsSync(path.join(verified.standaloneDir, ".env")), false);
    assert.equal(fs.existsSync(path.join(verified.standaloneDir, ".env.production")), false);

    // Verification rejects any .env* file or symlink injected later.
    fs.writeFileSync(path.join(verified.standaloneDir, ".env.local"), "LEAK=1");
    assert.throws(
      () => verifyStagedStandaloneDir(verified.standaloneDir),
      /Forbidden environment file/,
    );
    fs.unlinkSync(path.join(verified.standaloneDir, ".env.local"));

    fs.symlinkSync("/tmp", path.join(verified.standaloneDir, "bad-link"));
    assert.throws(
      () => verifyStagedStandaloneDir(verified.standaloneDir),
      /Unexpected symlink/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PNG generators produce valid PNG buffers for tray template, account dots, and app icon", () => {
  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const dot = createSolidDotPng("#2563EB", 12);
  const tray = createTrayCalendarTemplatePng(18);
  const icon = createAppIconPng(128);

  assert.equal(dot.subarray(0, 8).equals(pngMagic), true);
  assert.equal(tray.subarray(0, 8).equals(pngMagic), true);
  assert.equal(icon.subarray(0, 8).equals(pngMagic), true);
});

test("installAppBundleSafely refuses mismatched existing bundle ID and rolls back backup on rename failure", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-install-"));
  try {
    const sourceApp = path.join(tmpRoot, "build", "davecal.app");
    const appsDir = path.join(tmpRoot, "Applications");
    const destApp = path.join(appsDir, "davecal.app");

    fs.mkdirSync(path.join(sourceApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(sourceApp, "Contents", "marker"), "new-v2");

    // 1. Refuse overwriting an existing app with a different bundle ID.
    fs.mkdirSync(path.join(destApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(destApp, "Contents", "marker"), "unrelated-app");

    assert.throws(
      () =>
        installAppBundleSafely(sourceApp, appsDir, {
          readBundleIdFn: (p) => (p === sourceApp ? APP_ID : "com.unrelated.app"),
        }),
      /Refusing to overwrite existing app/,
    );
    assert.equal(fs.readFileSync(path.join(destApp, "Contents", "marker"), "utf8"), "unrelated-app");

    // 2. Roll back previous davecal.app if staged verification fails before swap.
    assert.throws(
      () =>
        installAppBundleSafely(sourceApp, appsDir, {
          readBundleIdFn: (p) => (p.includes(".staging-") ? "com.corrupt.id" : APP_ID),
        }),
      /Staged bundle verification failed/,
    );
    assert.equal(fs.readFileSync(path.join(destApp, "Contents", "marker"), "utf8"), "unrelated-app");

    // 3. Swap rename failure restores previous app cleanly.
    fs.writeFileSync(path.join(destApp, "Contents", "marker"), "previous-v1");
    assert.throws(
      () =>
        installAppBundleSafely(sourceApp, appsDir, {
          readBundleIdFn: () => APP_ID,
          renameFn: (from, to) => {
            if (from.includes(".staging-")) {
              throw new Error("simulated rename failure");
            }
            fs.renameSync(from, to);
          },
        }),
      /simulated rename failure/,
    );
    assert.equal(fs.readFileSync(path.join(destApp, "Contents", "marker"), "utf8"), "previous-v1");

    // 4. Clean staged install replaces matching bundle ID and leaves no staging/backup debris.
    const installedPath = installAppBundleSafely(sourceApp, appsDir, {
      readBundleIdFn: () => APP_ID,
    });
    assert.equal(installedPath, destApp);
    assert.equal(fs.readFileSync(path.join(destApp, "Contents", "marker"), "utf8"), "new-v2");
    const leftovers = fs.readdirSync(appsDir).filter((name) => name.startsWith(".davecal.app."));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("resolveBuildBundledOAuthFromEnv fails fast on partial/invalid/missing-required config and stageBundledOAuthResource wires extraResources", () => {
  assert.equal(resolveBuildBundledOAuthFromEnv({}, { required: false }), null);

  assert.throws(
    () => resolveBuildBundledOAuthFromEnv({}, { required: true }),
    /Missing required bundled Google OAuth credentials/,
  );

  assert.throws(
    () =>
      resolveBuildBundledOAuthFromEnv({
        DAVECAL_BUNDLED_GOOGLE_CLIENT_ID: "synthetic-bundled-client-id-only",
      }),
    /Partial bundled Google OAuth configuration/,
  );

  assert.throws(
    () =>
      resolveBuildBundledOAuthFromEnv({
        DAVECAL_BUNDLED_GOOGLE_CLIENT_ID: "synthetic-bundled-client-id-123",
        DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET: "bad secret with space",
      }),
    (err: unknown) =>
      err instanceof Error && !err.message.includes("bad secret with space"),
  );

  const valid = resolveBuildBundledOAuthFromEnv({
    DAVECAL_BUNDLED_GOOGLE_CLIENT_ID: "  synthetic-bundled-client-id-123  ",
    DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET: "  synthetic-bundled-secret-456  ",
  });
  assert.deepEqual(valid, {
    googleClientId: "synthetic-bundled-client-id-123",
    googleClientSecret: "synthetic-bundled-secret-456",
  });

  const reqFlag = parseBuildArgs(["--dmg", "--require-bundled-oauth"]);
  assert.equal(reqFlag.requireBundledOAuth, true);

  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-oauth-stage-test-"));
  try {
    const stagedPath = stageBundledOAuthResource(tmpStage, valid!);
    assert.equal(path.basename(stagedPath), "bundled-oauth.json");
    const parsed = JSON.parse(fs.readFileSync(stagedPath, "utf8")) as {
      version: number;
      googleClientId: string;
      googleClientSecret: string;
    };
    assert.deepEqual(parsed, {
      version: 1,
      googleClientId: "synthetic-bundled-client-id-123",
      googleClientSecret: "synthetic-bundled-secret-456",
    });

    const cfg = createMacBuilderConfig({
      projectRoot: "/tmp/davecal-test",
      outDir: "release",
      iconPath: "/tmp/davecal-test/dist-electron/assets/icon.icns",
      targets: ["dir", "dmg", "zip"],
      standaloneStageRoot: "/tmp/davecal-stage",
      bundledOAuthStageRoot: tmpStage,
    });
    assert.deepEqual(cfg.extraResources, [
      {
        from: path.resolve("/tmp/davecal-stage"),
        to: ".",
        filter: ["standalone/**/*"],
      },
      {
        from: path.resolve(tmpStage),
        to: ".",
        filter: ["bundled-oauth.json"],
      },
    ]);
  } finally {
    fs.rmSync(tmpStage, { recursive: true, force: true });
  }
});
