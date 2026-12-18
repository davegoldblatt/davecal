import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileElectronTypeScript } from "../electron/compile.mjs";
import { createAppIconPng } from "../electron/png.mjs";

export const APP_ID = "com.davegoldblatt.davecal";
export const PRODUCT_NAME = "davecal";
export const DEFAULT_OUT_DIR = "release";
export const DEFAULT_APPLICATIONS_DIR = "/Applications";

export type MacTargetType = "dir" | "zip" | "dmg";

export interface BuildCliOptions {
  dirOnly: boolean;
  includeDmg: boolean;
  install: boolean;
  skipCompile: boolean;
  help: boolean;
  outDir: string;
  applicationsDir: string;
}

export interface MacBuilderConfigOptions {
  projectRoot: string;
  outDir: string;
  iconPath: string;
  targets: MacTargetType[];
}

export function parseBuildArgs(argv: readonly string[]): BuildCliOptions {
  const options: BuildCliOptions = {
    dirOnly: false,
    includeDmg: false,
    install: false,
    skipCompile: false,
    help: false,
    outDir: DEFAULT_OUT_DIR,
    applicationsDir: DEFAULT_APPLICATIONS_DIR,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") {
      options.dirOnly = true;
    } else if (arg === "--dmg") {
      options.includeDmg = true;
    } else if (arg === "--install") {
      options.install = true;
    } else if (arg === "--skip-compile") {
      options.skipCompile = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--out-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--out-dir requires a path value.");
      options.outDir = next;
    } else if (arg === "--applications-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--applications-dir requires a path value.");
      options.applicationsDir = next;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return options;
}

export function resolveBuildTargets(options: Pick<BuildCliOptions, "dirOnly" | "includeDmg">): MacTargetType[] {
  if (options.dirOnly) return ["dir"];
  if (options.includeDmg) return ["dir", "dmg", "zip"];
  return ["dir", "zip"];
}

export function createMacBuilderConfig(opts: MacBuilderConfigOptions) {
  const outDirResolved = path.resolve(opts.projectRoot, opts.outDir);
  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    directories: {
      output: outDirResolved,
      buildResources: path.join(opts.projectRoot, "dist-electron", "assets"),
    },
    extraMetadata: {
      main: "electron/main.mjs",
    },
    asar: true,
    npmRebuild: false,
    files: [
      "electron/**/*",
      "!electron/**/*.ts",
      "!electron/**/*.d.ts",
      "dist-electron/**/*",
      "!node_modules/**/*",
      "!src/**/*",
      "!scripts/**/*",
      "!tests/**/*",
    ],
    mac: {
      category: "public.app-category.productivity",
      target: opts.targets.map((target) => ({
        target,
        arch: ["arm64" as const],
      })),
      icon: opts.iconPath,
      darkModeSupport: true,
      hardenedRuntime: false,
      identity: "-",
    },
  };
}

export function ensureAppIconAssets(projectRoot: string): string {
  const assetsDir = path.join(projectRoot, "dist-electron", "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const pngPath = path.join(assetsDir, "icon.png");
  fs.writeFileSync(pngPath, createAppIconPng(512));

  if (process.platform === "darwin" && fs.existsSync("/usr/bin/iconutil") && fs.existsSync("/usr/bin/sips")) {
    const iconsetDir = path.join(assetsDir, "davecal.iconset");
    const icnsPath = path.join(assetsDir, "icon.icns");
    try {
      fs.rmSync(iconsetDir, { recursive: true, force: true });
      fs.mkdirSync(iconsetDir, { recursive: true });
      const sizes: Array<[number, string]> = [
        [16, "icon_16x16.png"],
        [32, "icon_16x16@2x.png"],
        [32, "icon_32x32.png"],
        [64, "icon_32x32@2x.png"],
        [128, "icon_128x128.png"],
        [256, "icon_128x128@2x.png"],
        [256, "icon_256x256.png"],
        [512, "icon_256x256@2x.png"],
        [512, "icon_512x512.png"],
      ];
      for (const [px, name] of sizes) {
        execFileSync("/usr/bin/sips", [
          "-z",
          String(px),
          String(px),
          pngPath,
          "--out",
          path.join(iconsetDir, name),
        ], { stdio: "ignore" });
      }
      execFileSync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath], {
        stdio: "ignore",
      });
      fs.rmSync(iconsetDir, { recursive: true, force: true });
      if (fs.existsSync(icnsPath)) {
        return icnsPath;
      }
    } catch {
      fs.rmSync(iconsetDir, { recursive: true, force: true });
    }
  }

  return pngPath;
}

export function verifyCompiledElectronEntries(outDir: string): void {
  const credentialsUrl = pathToFileURL(path.join(outDir, "credentials.mjs")).href;
  const menubarUrl = pathToFileURL(path.join(outDir, "menubar.mjs")).href;

  const probeScript = `
    import * as creds from ${JSON.stringify(credentialsUrl)};
    import * as mb from ${JSON.stringify(menubarUrl)};
    const requiredCreds = ["resolveDesktopCredentials", "exchangeOwnerSession", "validateAppUrl"];
    const requiredMb = ["DesktopCalendarStore", "resolveMenuBarSnapshot", "validateConferenceUrl", "resolveJoinTarget"];
    for (const k of requiredCreds) {
      if (typeof creds[k] !== "function") throw new Error("Missing credentials export: " + k);
    }
    for (const k of requiredMb) {
      if (typeof mb[k] !== "function") throw new Error("Missing menubar export: " + k);
    }
  `;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    env: { ...process.env, NODE_OPTIONS: "" },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `Compiled Electron ESM verification failed (exit ${res.status}): ${res.stderr || res.stdout}`,
    );
  }
}

export function readBundleIdentifier(appBundlePath: string): string {
  const infoPlistPath = path.join(appBundlePath, "Contents", "Info.plist");
  if (!fs.existsSync(infoPlistPath)) {
    throw new Error(`Missing Info.plist in ${appBundlePath}`);
  }
  const output = execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", infoPlistPath],
    { encoding: "utf8" },
  );
  return output.trim();
}

export function verifyBuiltAppBundle(appBundlePath: string): {
  bundleId: string;
  asarEntries: string[];
} {
  if (!fs.existsSync(appBundlePath)) {
    throw new Error(`Built app bundle not found: ${appBundlePath}`);
  }

  const bundleId = readBundleIdentifier(appBundlePath);
  if (bundleId !== APP_ID) {
    throw new Error(`Unexpected CFBundleIdentifier "${bundleId}" (expected "${APP_ID}")`);
  }

  const resourcesDir = path.join(appBundlePath, "Contents", "Resources");
  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Missing app.asar at ${asarPath}`);
  }

  const require = createRequire(import.meta.url);
  const asar = require("@electron/asar") as {
    listPackage: (archivePath: string) => string[];
    extractFile: (archivePath: string, filename: string) => Buffer;
  };

  const rawEntries = asar.listPackage(asarPath);
  const asarEntries = rawEntries.map((entry) => entry.replace(/^\/+/, ""));
  const entrySet = new Set(asarEntries);

  const requiredFiles = [
    "package.json",
    "electron/main.mjs",
    "electron/preload.cjs",
    "electron/hud-preload.cjs",
    "electron/hud.html",
    "electron/hud-renderer.js",
    "electron/png.mjs",
    "dist-electron/credentials.mjs",
    "dist-electron/menubar.mjs",
  ];
  for (const required of requiredFiles) {
    if (!entrySet.has(required)) {
      throw new Error(`Missing required file inside app.asar: ${required}`);
    }
  }

  const manifestJson = JSON.parse(asar.extractFile(asarPath, "package.json").toString("utf8")) as {
    main?: string;
  };
  if (manifestJson.main !== "electron/main.mjs") {
    throw new Error(`Packaged package.json main is "${manifestJson.main}", expected "electron/main.mjs"`);
  }

  const forbiddenNodeModules = asarEntries.filter((entry) => entry.startsWith("node_modules/"));
  if (forbiddenNodeModules.length > 0) {
    throw new Error(
      `Packaged app.asar contains unexpected node_modules entries: ${forbiddenNodeModules.slice(0, 5).join(", ")}`,
    );
  }

  const unpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  if (fs.existsSync(unpackedDir)) {
    const unpackedItems = fs.readdirSync(unpackedDir);
    if (unpackedItems.length > 0) {
      throw new Error(
        `Unexpected unpacked dependency files in app.asar.unpacked: ${unpackedItems.join(", ")}`,
      );
    }
  }

  return { bundleId, asarEntries };
}

export function installAppBundleSafely(
  sourceAppPath: string,
  applicationsDir: string = DEFAULT_APPLICATIONS_DIR,
  options: {
    readBundleIdFn?: (appPath: string) => string;
    copyAppFn?: (src: string, dest: string) => void;
    renameFn?: (fromPath: string, toPath: string) => void;
  } = {},
): string {
  const readId = options.readBundleIdFn ?? readBundleIdentifier;
  const rename = options.renameFn ?? ((fromPath: string, toPath: string) => fs.renameSync(fromPath, toPath));
  const copyApp =
    options.copyAppFn ??
    ((src: string, dest: string) => {
      if (process.platform === "darwin" && fs.existsSync("/usr/bin/ditto")) {
        execFileSync("/usr/bin/ditto", [src, dest], { stdio: "inherit" });
      } else {
        fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
      }
    });

  const sourceBundleId = readId(sourceAppPath);
  if (sourceBundleId !== APP_ID) {
    throw new Error(`Refusing to install bundle with unexpected ID: ${sourceBundleId}`);
  }

  fs.mkdirSync(applicationsDir, { recursive: true });
  const destAppPath = path.join(applicationsDir, `${PRODUCT_NAME}.app`);

  if (fs.existsSync(destAppPath)) {
    const existingBundleId = readId(destAppPath);
    if (existingBundleId !== APP_ID) {
      throw new Error(
        `Refusing to overwrite existing app at ${destAppPath} with bundle ID "${existingBundleId}".`,
      );
    }
  }

  const stagedPath = path.join(applicationsDir, `.${PRODUCT_NAME}.app.staging-${process.pid}`);
  const backupPath = path.join(applicationsDir, `.${PRODUCT_NAME}.app.backup-${process.pid}`);
  fs.rmSync(stagedPath, { recursive: true, force: true });
  fs.rmSync(backupPath, { recursive: true, force: true });

  copyApp(sourceAppPath, stagedPath);

  try {
    const stagedId = readId(stagedPath);
    if (stagedId !== APP_ID) {
      throw new Error(`Staged bundle verification failed: got "${stagedId}"`);
    }

    const hadExisting = fs.existsSync(destAppPath);
    if (hadExisting) {
      rename(destAppPath, backupPath);
    }

    try {
      rename(stagedPath, destAppPath);
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupPath) && !fs.existsSync(destAppPath)) {
        fs.renameSync(backupPath, destAppPath);
      }
      throw swapErr;
    }

    if (fs.existsSync(backupPath)) {
      fs.rmSync(backupPath, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stagedPath, { recursive: true, force: true });
  }

  return destAppPath;
}

export async function runBuildMacApp(argv: readonly string[] = process.argv.slice(2)): Promise<{
  appBundlePath: string;
  installedPath: string | null;
}> {
  const options = parseBuildArgs(argv);
  if (options.help) {
    console.log(
      "Usage: node --import tsx scripts/build-mac-app.ts [--dir] [--dmg] [--install] [--out-dir <dir>] [--applications-dir <dir>] [--skip-compile]",
    );
    return { appBundlePath: "", installedPath: null };
  }

  const __filename = fileURLToPath(import.meta.url);
  const projectRoot = path.resolve(path.dirname(__filename), "..");
  const distElectronDir = path.join(projectRoot, "dist-electron");

  if (!options.skipCompile) {
    await compileElectronTypeScript({ projectRoot, outDir: distElectronDir });
  }
  verifyCompiledElectronEntries(distElectronDir);

  const iconPath = ensureAppIconAssets(projectRoot);
  const targets = resolveBuildTargets(options);
  const config = createMacBuilderConfig({
    projectRoot,
    outDir: options.outDir,
    iconPath,
    targets,
  });

  const require = createRequire(import.meta.url);
  const builder = require("electron-builder") as {
    build: (opts: {
      targets: Map<unknown, Map<unknown, string[]>>;
      projectDir: string;
      config: unknown;
    }) => Promise<string[]>;
    Platform: {
      MAC: {
        createTarget: (
          type: string[],
          arch: number,
        ) => Map<unknown, Map<unknown, string[]>>;
      };
    };
    Arch: { arm64: number };
  };

  await builder.build({
    targets: builder.Platform.MAC.createTarget(targets, builder.Arch.arm64),
    projectDir: projectRoot,
    config,
  });

  const appBundlePath = path.resolve(
    projectRoot,
    options.outDir,
    "mac-arm64",
    `${PRODUCT_NAME}.app`,
  );
  verifyBuiltAppBundle(appBundlePath);

  let installedPath: string | null = null;
  if (options.install) {
    installedPath = installAppBundleSafely(appBundlePath, options.applicationsDir);
    console.log(`Installed ${PRODUCT_NAME}.app to ${installedPath}`);
  }

  return { appBundlePath, installedPath };
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  runBuildMacApp().catch((err) => {
    console.error("Failed building davecal.app:", err);
    process.exit(1);
  });
}
