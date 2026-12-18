import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileElectronTypeScript } from "../electron/compile.mjs";
import { createAppIconPng, createSolidDotPng, createTrayCalendarTemplatePng } from "../electron/png.mjs";
import {
  APP_ID,
  createMacBuilderConfig,
  installAppBundleSafely,
  parseBuildArgs,
  resolveBuildTargets,
  verifyCompiledElectronEntries,
} from "../scripts/build-mac-app";

test("parseBuildArgs, resolveBuildTargets, and createMacBuilderConfig enforce arm64 davecal.app packaging rules", () => {
  const dirArgs = parseBuildArgs(["--dir", "--install", "--out-dir", "out-rel", "--applications-dir", "/tmp/Apps"]);
  assert.equal(dirArgs.dirOnly, true);
  assert.equal(dirArgs.install, true);
  assert.equal(dirArgs.outDir, "out-rel");
  assert.equal(dirArgs.applicationsDir, "/tmp/Apps");
  assert.deepEqual(resolveBuildTargets(dirArgs), ["dir"]);

  const defaultTargets = resolveBuildTargets(parseBuildArgs([]));
  assert.deepEqual(defaultTargets, ["dir", "zip"]);

  const config = createMacBuilderConfig({
    projectRoot: "/tmp/davecal-test",
    outDir: "release",
    iconPath: "/tmp/davecal-test/dist-electron/assets/icon.icns",
    targets: ["dir"],
  });

  assert.equal(config.appId, APP_ID);
  assert.equal(config.productName, "davecal");
  assert.equal(config.extraMetadata.main, "electron/main.mjs");
  assert.ok(config.files.includes("!node_modules/**/*"));
  assert.deepEqual(config.mac.target, [{ target: "dir", arch: ["arm64"] }]);
  assert.equal(config.mac.identity, "-");
  assert.equal(config.mac.hardenedRuntime, false);
});

test("compileElectronTypeScript emits standalone .mjs files loadable in plain Node without tsx", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-compile-"));
  try {
    const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const result = await compileElectronTypeScript({ projectRoot, outDir: tempDir });
    assert.equal(result.compiledFiles.length, 2);
    assert.ok(fs.existsSync(path.join(tempDir, "credentials.mjs")));
    assert.ok(fs.existsSync(path.join(tempDir, "menubar.mjs")));

    verifyCompiledElectronEntries(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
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
