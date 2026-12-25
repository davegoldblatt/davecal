import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictSemver } from "./resolve-release-target";

export const EXPECTED_IOS_BUNDLE_ID = "com.davegoldblatt.davecal.ios";
export const IOS_SIMULATOR_TARBALL_FILENAME = "davecal-ios-simulator-arm64.tar.gz";
export const IOS_UNSIGNED_IPA_FILENAME = "davecal-ios-unsigned.ipa";

const STRIPPED_DESKTOP_ENV_KEYS = [
  "DAVECAL_BUNDLED_GOOGLE_CLIENT_ID",
  "DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "DAVECAL_IOS_BOOT_PROBE",
] as const;

export function buildSanitizedIosBuildEnv(
  baseEnv: Record<string, string | undefined>,
  releaseVersion: string,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv } as NodeJS.ProcessEnv;
  for (const key of STRIPPED_DESKTOP_ENV_KEYS) {
    delete env[key];
  }
  env.DAVECAL_RELEASE_VERSION = releaseVersion;
  env.EXPO_NO_TELEMETRY = "1";
  env.LANG = env.LANG || "en_US.UTF-8";
  env.LC_ALL = env.LC_ALL || "en_US.UTF-8";
  return env;
}

export function parseVtoolPlatforms(vtoolOutput: string): string[] {
  const platforms: string[] = [];
  for (const line of vtoolOutput.split(/\r?\n/)) {
    const match = /^\s*platform\s+([A-Z0-9_]+)\b/i.exec(line);
    if (match?.[1]) {
      const upper = match[1].toUpperCase();
      if (!platforms.includes(upper)) {
        platforms.push(upper);
      }
    }
  }
  return platforms;
}

export function assertMachOPlatform(params: {
  vtoolOutput: string;
  expectedPlatform: "IOSSIMULATOR" | "IOS";
  label: string;
}): void {
  const platforms = parseVtoolPlatforms(params.vtoolOutput);
  if (platforms.length === 0) {
    throw new Error(
      `vtool -show-build produced no Mach-O platform load commands for ${params.label}:\n${params.vtoolOutput}`,
    );
  }
  if (!platforms.includes(params.expectedPlatform)) {
    throw new Error(
      `Expected Mach-O platform ${params.expectedPlatform} for ${params.label}, got [${platforms.join(", ")}].`,
    );
  }
  const forbidden =
    params.expectedPlatform === "IOS" ? "IOSSIMULATOR" : "IOS";
  if (platforms.includes(forbidden)) {
    throw new Error(
      `Forbidden Mach-O platform ${forbidden} detected in ${params.label} (platforms=[${platforms.join(", ")}]).`,
    );
  }
}

export function assertExpoModulesProviderHasKeyCommands(
  providerSwiftSource: string,
): void {
  if (!providerSwiftSource.includes("DavecalKeyCommandsModule")) {
    throw new Error(
      "ExpoModulesProvider.swift does not register DavecalKeyCommandsModule.",
    );
  }
  if (!providerSwiftSource.includes("DavecalKeyCommandsReactDelegateHandler")) {
    throw new Error(
      "ExpoModulesProvider.swift does not register DavecalKeyCommandsReactDelegateHandler.",
    );
  }
}

export interface Wave6SimulatorBootReceipt {
  status?: unknown;
  wave?: unknown;
  keyCommandsModuleLinked?: unknown;
  searchProbeMatches?: unknown;
  slotTapProbeOk?: unknown;
  commandCenterDateJumpOk?: unknown;
  storeReady?: unknown;
  timeGridRendered?: unknown;
  timeGridHeight?: unknown;
  timeGridDayCount?: unknown;
  monthGridRendered?: unknown;
  monthWeeks?: unknown;
  monthRowCount?: unknown;
  monthGridHeight?: unknown;
  quickCreateRendered?: unknown;
  detailSheetRendered?: unknown;
  steppedMinuteOfDay?: unknown;
  dstSpringOptions?: unknown;
  dstFallOptions?: unknown;
  dstFallDistinctInstants?: unknown;
  prefsRoundTripOk?: unknown;
  safeLinksOk?: unknown;
  editPayloadOk?: unknown;
  tzOverlapMinutes?: unknown;
  snappedDropIso?: unknown;
  cursorRoundTrip?: unknown;
  cursorIncremented?: unknown;
  launchedAtMs?: unknown;
  bundleId?: unknown;
  activeScreen?: unknown;
  connectionMode?: unknown;
  persistedAccountCount?: unknown;
  themeCount?: unknown;
  horizonDays?: unknown;
  mergedCount?: unknown;
  parsedTitle?: unknown;
  width?: unknown;
  height?: unknown;
}

export function validateWave6SimulatorBootReceipt(params: {
  rawReceiptJson: string;
  expectedBundleId: string;
  launchStartMs: number;
}): Wave6SimulatorBootReceipt {
  let receipt: Wave6SimulatorBootReceipt;
  try {
    receipt = JSON.parse(params.rawReceiptJson) as Wave6SimulatorBootReceipt;
  } catch (err) {
    throw new Error(
      `Invalid JSON in Simulator boot receipt: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const check = (cond: boolean, detail: string) => {
    if (!cond) {
      throw new Error(
        `Wave 6 iOS Simulator receipt check failed (${detail}): ${params.rawReceiptJson}`,
      );
    }
  };

  check(receipt.status === "rendered", "expected status='rendered'");
  check(receipt.wave === 6, "expected wave=6");
  check(
    receipt.keyCommandsModuleLinked === true,
    "expected native DavecalKeyCommands module linked",
  );
  check(
    typeof receipt.searchProbeMatches === "number" && receipt.searchProbeMatches >= 1,
    "expected searchProbeMatches >= 1",
  );
  check(receipt.slotTapProbeOk === true, "expected slotTapProbeOk=true");
  check(
    receipt.commandCenterDateJumpOk === true,
    "expected commandCenterDateJumpOk=true",
  );
  check(receipt.storeReady === true, "expected storeReady=true");
  check(receipt.timeGridRendered === true, "expected timeGridRendered=true");
  check(
    receipt.timeGridHeight === 1344 && receipt.timeGridDayCount === 3,
    "expected 1344pt 24h timeline across 3 days",
  );
  check(receipt.monthGridRendered === true, "expected monthGridRendered=true");
  check(
    (receipt.monthWeeks === 5 || receipt.monthWeeks === 6) &&
      receipt.monthRowCount === receipt.monthWeeks &&
      typeof receipt.monthGridHeight === "number" &&
      receipt.monthGridHeight > 200,
    "expected rendered month week rows",
  );
  check(receipt.quickCreateRendered === true, "expected quickCreateRendered=true");
  check(receipt.detailSheetRendered === true, "expected detailSheetRendered=true");
  check(
    receipt.steppedMinuteOfDay === 14 * 60 + 15,
    "expected 14:15 stepped start time",
  );
  check(
    receipt.dstSpringOptions === 92 &&
      receipt.dstFallOptions === 100 &&
      receipt.dstFallDistinctInstants === true,
    "expected DST quarter-hour options",
  );
  check(receipt.prefsRoundTripOk === true, "expected prefsRoundTripOk=true");
  check(receipt.safeLinksOk === true, "expected safeLinksOk=true");
  check(receipt.editPayloadOk === true, "expected editPayloadOk=true");
  check(receipt.tzOverlapMinutes === 60, "expected 60m PT/ET/London overlap");
  check(
    receipt.snappedDropIso === "2026-12-24T18:15:00.000Z",
    "expected snapped drop ISO",
  );
  check(
    receipt.cursorRoundTrip === "9007199254740993" &&
      receipt.cursorIncremented === "9007199254740994",
    "expected 64-bit cursor round-trip",
  );
  check(
    typeof receipt.launchedAtMs === "number" &&
      receipt.launchedAtMs >= params.launchStartMs,
    "expected fresh launchedAtMs",
  );
  check(
    receipt.bundleId === params.expectedBundleId,
    `expected bundleId='${params.expectedBundleId}'`,
  );
  check(
    receipt.activeScreen === "onboarding" &&
      receipt.connectionMode === null &&
      receipt.persistedAccountCount === 0,
    "expected clean post-hydration onboarding state",
  );
  check(receipt.themeCount === 12, "expected 12 chromatic editions");
  check(receipt.horizonDays === 7, "expected 7 horizon days");
  check(receipt.mergedCount === 1, "expected 1 merged cross-account event");
  check(receipt.parsedTitle === "Design review", "expected NLP parsed title");
  check(
    typeof receipt.width === "number" &&
      receipt.width > 200 &&
      typeof receipt.height === "number" &&
      receipt.height > 400,
    "expected valid layout bounds",
  );

  return receipt;
}

function readPlistKey(plistPath: string, key: string): string {
  return execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", `Print :${key}`, plistPath],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

export function verifyExtractedIosAppBundle(params: {
  appDir: string;
  expectedBundleId: string;
  expectedVersion: string;
  expectedPlatform: "IOSSIMULATOR" | "IOS";
}): {
  executablePath: string;
  bundleId: string;
  shortVersion: string;
} {
  if (!fs.existsSync(params.appDir) || !fs.statSync(params.appDir).isDirectory()) {
    throw new Error(`Extracted iOS .app bundle directory not found: ${params.appDir}`);
  }

  const infoPlistPath = path.join(params.appDir, "Info.plist");
  if (!fs.existsSync(infoPlistPath) || !fs.statSync(infoPlistPath).isFile()) {
    throw new Error(`Missing Info.plist in iOS .app bundle: ${infoPlistPath}`);
  }

  const bundleId = readPlistKey(infoPlistPath, "CFBundleIdentifier");
  if (bundleId !== params.expectedBundleId) {
    throw new Error(
      `CFBundleIdentifier mismatch in ${params.appDir}: expected "${params.expectedBundleId}", got "${bundleId}".`,
    );
  }

  const shortVersion = readPlistKey(infoPlistPath, "CFBundleShortVersionString");
  if (shortVersion !== params.expectedVersion) {
    throw new Error(
      `CFBundleShortVersionString mismatch in ${params.appDir}: expected "${params.expectedVersion}", got "${shortVersion}".`,
    );
  }

  const executableName = readPlistKey(infoPlistPath, "CFBundleExecutable");
  if (!executableName) {
    throw new Error(`Empty CFBundleExecutable in ${infoPlistPath}`);
  }

  const executablePath = path.join(params.appDir, executableName);
  if (!fs.existsSync(executablePath) || !fs.statSync(executablePath).isFile()) {
    throw new Error(`Missing Mach-O executable in iOS .app bundle: ${executablePath}`);
  }
  const execMode = fs.statSync(executablePath).mode;
  if ((execMode & 0o111) === 0) {
    throw new Error(`Mach-O executable is not marked executable (+x): ${executablePath}`);
  }

  const jsBundlePath = path.join(params.appDir, "main.jsbundle");
  if (!fs.existsSync(jsBundlePath) || fs.statSync(jsBundlePath).size <= 0) {
    throw new Error(
      `Missing or empty embedded Hermes main.jsbundle in Release app: ${jsBundlePath}`,
    );
  }

  const archsRaw = execFileSync("xcrun", ["lipo", "-archs", executablePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const archs = archsRaw.split(/\s+/).filter(Boolean);
  if (!archs.includes("arm64")) {
    throw new Error(
      `Expected arm64 architecture in ${executablePath}, got [${archs.join(", ")}].`,
    );
  }

  const vtoolOut = execFileSync("xcrun", ["vtool", "-show-build", executablePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assertMachOPlatform({
    vtoolOutput: vtoolOut,
    expectedPlatform: params.expectedPlatform,
    label: `${path.basename(params.appDir)} (${params.expectedPlatform})`,
  });

  return { executablePath, bundleId, shortVersion };
}

function findFileRecursively(rootDir: string, filename: string): string | null {
  if (!fs.existsSync(rootDir)) return null;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === filename) {
        return full;
      }
      if (entry.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return null;
}

function assertNoJunkEntriesInDirectory(rootDir: string, label: string): void {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__MACOSX" || entry.name.startsWith("._")) {
        throw new Error(
          `Archive ${label} contains forbidden AppleDouble/Finder metadata entry: ${entry.name}`,
        );
      }
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      }
    }
  }
}

function verifySingleHoistedReact(repoRoot: string): void {
  const req = createRequire(path.join(repoRoot, "package.json"));
  const rootReact = fs.realpathSync(req.resolve("react/package.json"));
  const mobileReact = fs.realpathSync(
    req.resolve("react/package.json", { paths: [path.join(repoRoot, "mobile")] }),
  );
  const rnPkg = req.resolve("react-native/package.json", {
    paths: [path.join(repoRoot, "mobile")],
  });
  const rnReact = fs.realpathSync(
    req.resolve("react/package.json", { paths: [path.dirname(rnPkg)] }),
  );
  if (rootReact !== mobileReact || mobileReact !== rnReact) {
    throw new Error(
      `Duplicate React instances detected: root=${rootReact}, mobile=${mobileReact}, rn=${rnReact}`,
    );
  }
}

function stageIsolatedBuildWorkspace(repoRoot: string, scratchRoot: string): {
  isolatedRoot: string;
  isolatedMobileDir: string;
  isolatedIosDir: string;
} {
  const isolatedRoot = path.join(scratchRoot, "workspace");
  fs.mkdirSync(isolatedRoot, { recursive: true });

  for (const topFile of ["package.json", "tsconfig.json"]) {
    const srcPath = path.join(repoRoot, topFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(isolatedRoot, topFile));
    }
  }
  for (const topDir of ["src", "electron"]) {
    const srcDir = path.join(repoRoot, topDir);
    if (fs.existsSync(srcDir)) {
      fs.cpSync(srcDir, path.join(isolatedRoot, topDir), { recursive: true });
    }
  }

  const srcMobile = path.join(repoRoot, "mobile");
  const isolatedMobileDir = path.join(isolatedRoot, "mobile");
  const skippedMobileEntries = new Set([
    "ios",
    "android",
    "dist",
    ".expo",
    "node_modules",
  ]);
  fs.mkdirSync(isolatedMobileDir, { recursive: true });
  for (const entry of fs.readdirSync(srcMobile)) {
    if (skippedMobileEntries.has(entry)) continue;
    fs.cpSync(
      path.join(srcMobile, entry),
      path.join(isolatedMobileDir, entry),
      { recursive: true },
    );
  }

  const rootNodeModules = path.join(repoRoot, "node_modules");
  if (!fs.existsSync(rootNodeModules)) {
    throw new Error(`Workspace node_modules not found at ${rootNodeModules}`);
  }
  fs.symlinkSync(rootNodeModules, path.join(isolatedRoot, "node_modules"));

  const mobileNodeModules = path.join(srcMobile, "node_modules");
  if (fs.existsSync(mobileNodeModules)) {
    fs.symlinkSync(mobileNodeModules, path.join(isolatedMobileDir, "node_modules"));
  }

  return {
    isolatedRoot,
    isolatedMobileDir,
    isolatedIosDir: path.join(isolatedMobileDir, "ios"),
  };
}

function createEphemeralIphoneSimulator(): string {
  const rawJson = execFileSync("xcrun", ["simctl", "list", "-j"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const parsed = JSON.parse(rawJson) as {
    runtimes?: Array<{
      isAvailable?: boolean;
      identifier?: string;
      name?: string;
      platform?: string;
      supportedDeviceTypes?: Array<{
        identifier?: string;
        name?: string;
        productFamily?: string;
      }>;
    }>;
    devicetypes?: Array<{
      identifier?: string;
      name?: string;
      productFamily?: string;
    }>;
  };

  const iosRuntimes = (parsed.runtimes ?? [])
    .filter(
      (rt) =>
        rt.isAvailable !== false &&
        typeof rt.identifier === "string" &&
        (rt.platform === "iOS" ||
          (typeof rt.name === "string" && rt.name.startsWith("iOS"))),
    )
    .sort((a, b) => (a.identifier ?? "").localeCompare(b.identifier ?? ""));
  const chosenRuntime = iosRuntimes[iosRuntimes.length - 1];
  if (!chosenRuntime?.identifier) {
    throw new Error("No available iOS Simulator runtime found via xcrun simctl list -j.");
  }

  const devicePool =
    chosenRuntime.supportedDeviceTypes &&
    chosenRuntime.supportedDeviceTypes.length > 0
      ? chosenRuntime.supportedDeviceTypes
      : (parsed.devicetypes ?? []);
  const iphoneTypes = devicePool
    .filter(
      (dt) =>
        typeof dt.identifier === "string" &&
        typeof dt.name === "string" &&
        dt.name.includes("iPhone"),
    )
    .sort((a, b) => {
      const aPro = a.name?.includes("Pro") ? 1 : 0;
      const bPro = b.name?.includes("Pro") ? 1 : 0;
      if (aPro !== bPro) return aPro - bPro;
      return (a.name ?? "").localeCompare(b.name ?? "");
    });
  const chosenDeviceType = iphoneTypes[iphoneTypes.length - 1];
  if (!chosenDeviceType?.identifier) {
    throw new Error("No iPhone Simulator device type found via xcrun simctl list -j.");
  }

  const simName = `davecal-verify-${process.pid}-${Date.now()}`;
  const udid = execFileSync(
    "xcrun",
    [
      "simctl",
      "create",
      simName,
      chosenDeviceType.identifier,
      chosenRuntime.identifier,
    ],
    { encoding: "utf8" },
  ).trim();
  if (!udid) {
    throw new Error("xcrun simctl create returned an empty Simulator UDID.");
  }
  return udid;
}

function listDavecalCrashReports(diagReportsDir: string): Set<string> {
  if (!fs.existsSync(diagReportsDir)) {
    return new Set();
  }
  const matches = new Set<string>();
  for (const entry of fs.readdirSync(diagReportsDir)) {
    const lower = entry.toLowerCase();
    if (
      lower.startsWith("davecal") &&
      (lower.endsWith(".ips") || lower.endsWith(".crash"))
    ) {
      matches.add(entry);
    }
  }
  return matches;
}

function readReceiptFromSimulatorContainer(dataContainerDir: string): string | null {
  const pyScript = `
import os, sqlite3, sys
root = sys.argv[1]
for dirpath, _, files in os.walk(root):
    for fn in files:
        p = os.path.join(dirpath, fn)
        try:
            conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
            cur = conn.cursor()
            tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
            for tbl in tables:
                cols = [c[1] for c in cur.execute(f'PRAGMA table_info("{tbl}")').fetchall()]
                if "key" in cols and "value" in cols:
                    row = cur.execute(f'SELECT value FROM "{tbl}" WHERE key = ?', ("davecal:ios-boot-receipt:v1",)).fetchone()
                    if row and row[0]:
                        print(row[0])
                        conn.close()
                        sys.exit(0)
            conn.close()
        except Exception:
            pass
`;
  try {
    const out = execFileSync("python3", ["-", dataContainerDir], {
      input: pyScript,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export interface BuildIosArtifactsOptions {
  repoRoot: string;
  version: string;
  outDir: string;
  diagDir: string;
  cleanPrebuildOnExit?: boolean;
}

export async function buildAndVerifyIosArtifacts(
  options: BuildIosArtifactsOptions,
): Promise<{
  simulatorTarballPath: string;
  unsignedIpaPath: string;
}> {
  if (process.platform !== "darwin") {
    throw new Error("buildAndVerifyIosArtifacts requires macOS with Xcode.");
  }

  const parsedSemver = parseStrictSemver(options.version);
  if (!parsedSemver) {
    throw new Error(
      `--version "${options.version}" must be strict MAJOR.MINOR.PATCH semver.`,
    );
  }
  const version = `${parsedSemver.major}.${parsedSemver.minor}.${parsedSemver.patch}`;
  const repoRoot = path.resolve(options.repoRoot);
  const outDir = path.resolve(options.outDir);
  const diagDir = path.resolve(options.diagDir);

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(diagDir, { recursive: true });

  verifySingleHoistedReact(repoRoot);
  const buildEnv = buildSanitizedIosBuildEnv(process.env, version);

  const workScratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-ios-build-"));
  const { isolatedMobileDir: mobileDir, isolatedIosDir: iosDir } =
    stageIsolatedBuildWorkspace(repoRoot, workScratchRoot);
  let ephemeralSimUdid: string | null = null;
  let launchedBundleToTerminate: string | null = null;

  try {
    console.log(
      `[build-ios] Prebuilding native iOS project in isolated workspace (version=${version})...`,
    );
    execFileSync("xcodebuild", ["-version"], { env: buildEnv, stdio: "inherit" });
    execFileSync(
      "npx",
      ["expo", "prebuild", "--platform", "ios", "--clean", "--no-install"],
      { cwd: mobileDir, env: buildEnv, stdio: "inherit" },
    );

    console.log("[build-ios] Installing CocoaPods and verifying Expo autolinking...");
    try {
      execFileSync("pod", ["install"], {
        cwd: iosDir,
        env: buildEnv,
        stdio: "inherit",
      });
    } catch {
      execFileSync("pod", ["install", "--repo-update"], {
        cwd: iosDir,
        env: buildEnv,
        stdio: "inherit",
      });
    }

    const providerSwiftPath = findFileRecursively(
      path.join(iosDir, "Pods"),
      "ExpoModulesProvider.swift",
    );
    if (!providerSwiftPath) {
      throw new Error(
        `ExpoModulesProvider.swift was not generated under ${path.join(iosDir, "Pods")}.`,
      );
    }
    assertExpoModulesProviderHasKeyCommands(
      fs.readFileSync(providerSwiftPath, "utf8"),
    );
    console.log(`[build-ios] Verified DavecalKeyCommands autolinked in ${providerSwiftPath}.`);

    const expoConfigRaw = execFileSync(
      "npx",
      ["expo", "config", "--type", "public", "--json"],
      { cwd: mobileDir, env: buildEnv, encoding: "utf8" },
    );
    const expoConfig = JSON.parse(expoConfigRaw) as {
      version?: string;
      ios?: { bundleIdentifier?: string };
    };
    const expectedBundleId = expoConfig.ios?.bundleIdentifier?.trim() || "";
    if (expectedBundleId !== EXPECTED_IOS_BUNDLE_ID) {
      throw new Error(
        `Unexpected ios.bundleIdentifier "${expectedBundleId}" (expected "${EXPECTED_IOS_BUNDLE_ID}").`,
      );
    }

    const workspaceEntry = fs
      .readdirSync(iosDir)
      .filter((n) => n.endsWith(".xcworkspace"))
      .sort()[0];
    if (!workspaceEntry) {
      throw new Error(`No .xcworkspace generated under ${iosDir}.`);
    }
    const workspacePath = path.join(iosDir, workspaceEntry);
    const scheme = "davecal";

    // =========================================================================
    // 1. Build, package, extract, Mach-O verify & launch iphonesimulator app
    // =========================================================================
    const simUdid = createEphemeralIphoneSimulator();
    ephemeralSimUdid = simUdid;
    console.log(`[build-ios] Created disposable iPhone Simulator (UDID=${simUdid})...`);

    const simDerivedData = path.join(workScratchRoot, "DerivedData-sim");
    execFileSync(
      "xcodebuild",
      [
        "-workspace",
        workspacePath,
        "-scheme",
        scheme,
        "-configuration",
        "Release",
        "-sdk",
        "iphonesimulator",
        "-destination",
        `platform=iOS Simulator,id=${simUdid}`,
        "-derivedDataPath",
        simDerivedData,
        "CODE_SIGNING_ALLOWED=NO",
        "build",
      ],
      { cwd: mobileDir, env: buildEnv, stdio: "inherit" },
    );

    const simProductsDir = path.join(
      simDerivedData,
      "Build",
      "Products",
      "Release-iphonesimulator",
    );
    const builtSimAppPath = path.join(simProductsDir, "davecal.app");
    if (!fs.existsSync(builtSimAppPath)) {
      throw new Error(`Built simulator app not found at ${builtSimAppPath}`);
    }

    const simulatorTarballPath = path.join(outDir, IOS_SIMULATOR_TARBALL_FILENAME);
    fs.rmSync(simulatorTarballPath, { force: true });
    execFileSync(
      "tar",
      ["-czf", simulatorTarballPath, "-C", simProductsDir, "davecal.app"],
      {
        env: { ...buildEnv, COPYFILE_DISABLE: "1" },
        stdio: "inherit",
      },
    );

    const simExtractDir = path.join(workScratchRoot, "verify-sim-tar");
    fs.mkdirSync(simExtractDir, { recursive: true });
    execFileSync("tar", ["-xzf", simulatorTarballPath, "-C", simExtractDir], {
      stdio: "inherit",
    });
    assertNoJunkEntriesInDirectory(simExtractDir, IOS_SIMULATOR_TARBALL_FILENAME);
    const simTopEntries = fs.readdirSync(simExtractDir);
    if (simTopEntries.length !== 1 || simTopEntries[0] !== "davecal.app") {
      throw new Error(
        `Expected ${IOS_SIMULATOR_TARBALL_FILENAME} to extract strictly to davecal.app, got [${simTopEntries.join(", ")}].`,
      );
    }

    const extractedSimApp = path.join(simExtractDir, "davecal.app");
    verifyExtractedIosAppBundle({
      appDir: extractedSimApp,
      expectedBundleId,
      expectedVersion: version,
      expectedPlatform: "IOSSIMULATOR",
    });
    console.log(
      `[build-ios] Verified ${IOS_SIMULATOR_TARBALL_FILENAME} Mach-O platform=IOSSIMULATOR (arm64).`,
    );

    // Boot Simulator & verify clean launch + Wave 6 receipt on the extracted archive artifact
    const hostDiagReports = path.join(
      os.homedir(),
      "Library",
      "Logs",
      "DiagnosticReports",
    );
    const baselineCrashFiles = listDavecalCrashReports(hostDiagReports);

    try {
      execFileSync("xcrun", ["simctl", "boot", simUdid], { stdio: "ignore" });
    } catch {
      // Simulator may already be booted.
    }
    execFileSync("xcrun", ["simctl", "bootstatus", simUdid, "-b"], {
      stdio: "inherit",
    });
    try {
      execFileSync("xcrun", ["simctl", "uninstall", simUdid, expectedBundleId], {
        stdio: "ignore",
      });
    } catch {
      // Clean install.
    }

    const launchStartMs = Date.now() - 2_000;
    execFileSync("xcrun", ["simctl", "install", simUdid, extractedSimApp], {
      stdio: "inherit",
    });
    launchedBundleToTerminate = expectedBundleId;

    const launchOut = execFileSync(
      "xcrun",
      ["simctl", "launch", simUdid, expectedBundleId],
      {
        env: {
          ...buildEnv,
          SIMCTL_CHILD_DAVECAL_IOS_BOOT_PROBE: "1",
        },
        encoding: "utf8",
      },
    ).trim();
    console.log(`[build-ios] simctl launch output: ${launchOut}`);

    const pidStr = launchOut.split(":").pop()?.trim() ?? "";
    const appPid = Number(pidStr);
    if (!Number.isInteger(appPid) || appPid <= 0) {
      throw new Error(`Failed parsing numeric PID from simctl launch: "${launchOut}"`);
    }

    const dataContainer = execFileSync(
      "xcrun",
      ["simctl", "get_app_container", simUdid, expectedBundleId, "data"],
      { encoding: "utf8" },
    ).trim();

    let rawReceiptJson: string | null = null;
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      try {
        process.kill(appPid, 0);
      } catch {
        if (fs.existsSync(hostDiagReports)) {
          fs.cpSync(
            hostDiagReports,
            path.join(diagDir, "DiagnosticReports"),
            { recursive: true, force: true },
          );
        }
        throw new Error(
          `Launched iOS Simulator process (PID ${appPid}) exited prematurely on poll ${attempt}.`,
        );
      }

      rawReceiptJson = readReceiptFromSimulatorContainer(dataContainer);
      if (rawReceiptJson) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }

    try {
      execFileSync(
        "xcrun",
        [
          "simctl",
          "io",
          simUdid,
          "screenshot",
          path.join(diagDir, "simulator-launch.png"),
        ],
        { stdio: "inherit" },
      );
    } catch {
      // Non-fatal if headless display buffer is unavailable.
    }

    if (!rawReceiptJson) {
      if (fs.existsSync(hostDiagReports)) {
        fs.cpSync(
          hostDiagReports,
          path.join(diagDir, "DiagnosticReports"),
          { recursive: true, force: true },
        );
      }
      throw new Error(
        `Timed out waiting for Wave 6 boot receipt in Simulator container (${dataContainer}).`,
      );
    }

    fs.writeFileSync(
      path.join(diagDir, "boot-receipt.json"),
      `${rawReceiptJson}\n`,
      "utf8",
    );
    validateWave6SimulatorBootReceipt({
      rawReceiptJson,
      expectedBundleId,
      launchStartMs,
    });

    // Confirm PID is still alive and zero new crash reports appeared
    process.kill(appPid, 0);
    const postCrashFiles = listDavecalCrashReports(hostDiagReports);
    const newCrashes = [...postCrashFiles].filter((f) => !baselineCrashFiles.has(f));
    if (newCrashes.length > 0) {
      throw new Error(
        `Detected new davecal crash report(s) during Simulator launch: ${newCrashes.join(", ")}`,
      );
    }
    console.log(
      `[build-ios] Simulator PID ${appPid} alive, Wave 6 receipt verified, 0 crash reports.`,
    );

    try {
      execFileSync("xcrun", ["simctl", "terminate", simUdid, expectedBundleId], {
        stdio: "ignore",
      });
      launchedBundleToTerminate = null;
      execFileSync("xcrun", ["simctl", "shutdown", simUdid], { stdio: "ignore" });
      execFileSync("xcrun", ["simctl", "delete", simUdid], { stdio: "ignore" });
      ephemeralSimUdid = null;
    } catch {
      // Best-effort disposable Simulator cleanup before iphoneos build.
    }

    // =========================================================================
    // 2. Build, package, extract & Mach-O verify physical iphoneos unsigned .ipa
    // =========================================================================
    console.log("[build-ios] Building Release iphoneos unsigned device bundle...");
    const deviceDerivedData = path.join(workScratchRoot, "DerivedData-iphoneos");
    execFileSync(
      "xcodebuild",
      [
        "-workspace",
        workspacePath,
        "-scheme",
        scheme,
        "-configuration",
        "Release",
        "-sdk",
        "iphoneos",
        "-destination",
        "generic/platform=iOS",
        "-derivedDataPath",
        deviceDerivedData,
        "CODE_SIGNING_ALLOWED=NO",
        "CODE_SIGNING_REQUIRED=NO",
        "CODE_SIGN_IDENTITY=",
        "AD_HOC_CODE_SIGNING_ALLOWED=NO",
        "build",
      ],
      { cwd: mobileDir, env: buildEnv, stdio: "inherit" },
    );

    const builtDeviceAppPath = path.join(
      deviceDerivedData,
      "Build",
      "Products",
      "Release-iphoneos",
      "davecal.app",
    );
    if (!fs.existsSync(builtDeviceAppPath)) {
      throw new Error(`Built iphoneos app not found at ${builtDeviceAppPath}`);
    }

    const ipaStageDir = path.join(workScratchRoot, "ipa-stage");
    const stagedPayloadApp = path.join(ipaStageDir, "Payload", "davecal.app");
    fs.mkdirSync(path.dirname(stagedPayloadApp), { recursive: true });
    execFileSync("/usr/bin/ditto", ["--norsrc", builtDeviceAppPath, stagedPayloadApp], {
      stdio: "inherit",
    });

    const unsignedIpaPath = path.join(outDir, IOS_UNSIGNED_IPA_FILENAME);
    fs.rmSync(unsignedIpaPath, { force: true });
    execFileSync("/usr/bin/zip", ["-qry", unsignedIpaPath, "Payload"], {
      cwd: ipaStageDir,
      env: { ...buildEnv, COPYFILE_DISABLE: "1" },
      stdio: "inherit",
    });

    const ipaVerifyDir = path.join(workScratchRoot, "verify-ipa");
    fs.mkdirSync(ipaVerifyDir, { recursive: true });
    execFileSync("/usr/bin/unzip", ["-q", unsignedIpaPath, "-d", ipaVerifyDir], {
      stdio: "inherit",
    });
    assertNoJunkEntriesInDirectory(ipaVerifyDir, IOS_UNSIGNED_IPA_FILENAME);

    const ipaTopEntries = fs.readdirSync(ipaVerifyDir);
    if (ipaTopEntries.length !== 1 || ipaTopEntries[0] !== "Payload") {
      throw new Error(
        `Expected ${IOS_UNSIGNED_IPA_FILENAME} to contain strictly Payload/, got [${ipaTopEntries.join(", ")}].`,
      );
    }
    const payloadEntries = fs.readdirSync(path.join(ipaVerifyDir, "Payload"));
    if (payloadEntries.length !== 1 || payloadEntries[0] !== "davecal.app") {
      throw new Error(
        `Expected Payload/ in ${IOS_UNSIGNED_IPA_FILENAME} to contain strictly davecal.app, got [${payloadEntries.join(", ")}].`,
      );
    }

    verifyExtractedIosAppBundle({
      appDir: path.join(ipaVerifyDir, "Payload", "davecal.app"),
      expectedBundleId,
      expectedVersion: version,
      expectedPlatform: "IOS",
    });
    console.log(
      `[build-ios] Verified ${IOS_UNSIGNED_IPA_FILENAME} Payload/davecal.app Mach-O platform=IOS (arm64).`,
    );

    return {
      simulatorTarballPath,
      unsignedIpaPath,
    };
  } finally {
    if (ephemeralSimUdid && launchedBundleToTerminate) {
      try {
        execFileSync(
          "xcrun",
          ["simctl", "terminate", ephemeralSimUdid, launchedBundleToTerminate],
          { stdio: "ignore" },
        );
      } catch {
        // Ignore cleanup failure.
      }
    }
    if (ephemeralSimUdid) {
      try {
        execFileSync("xcrun", ["simctl", "shutdown", ephemeralSimUdid], {
          stdio: "ignore",
        });
      } catch {
        // Ignore shutdown failure.
      }
      try {
        execFileSync("xcrun", ["simctl", "delete", ephemeralSimUdid], {
          stdio: "ignore",
        });
      } catch {
        // Ignore delete failure.
      }
    }
    fs.rmSync(workScratchRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv: readonly string[]): BuildIosArtifactsOptions {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  ) as { version?: string };

  let version = pkgJson.version ?? "0.5.0";
  let outDir = path.join(projectRoot, "release-ios");
  let diagDir = path.join(os.tmpdir(), "davecal-ios-diag");
  let cleanPrebuildOnExit = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version") {
      version = argv[++i] ?? "";
    } else if (arg === "--out-dir") {
      outDir = argv[++i] ?? "";
    } else if (arg === "--diag-dir") {
      diagDir = argv[++i] ?? "";
    } else if (arg === "--clean-prebuild") {
      cleanPrebuildOnExit = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return {
    repoRoot: projectRoot,
    version,
    outDir,
    diagDir,
    cleanPrebuildOnExit,
  };
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  buildAndVerifyIosArtifacts(opts)
    .then((res) => {
      console.log(
        `[build-ios] Ready:\n  - ${res.simulatorTarballPath}\n  - ${res.unsignedIpaPath}`,
      );
    })
    .catch((err) => {
      console.error(
        "[build-ios] Failed:",
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
