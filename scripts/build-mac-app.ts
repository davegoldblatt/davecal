import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BUNDLED_OAUTH_CLIENT_ID_ENV,
  BUNDLED_OAUTH_CLIENT_SECRET_ENV,
  BUNDLED_OAUTH_FILENAME,
  resolveBundledGoogleOAuth,
  validateBundledGoogleOAuthPair,
} from "../electron/bundled-oauth";
import { compileElectronTypeScript } from "../electron/compile.mjs";
import { createAppIconPng } from "../electron/png.mjs";

export const APP_ID = "com.davegoldblatt.davecal";
export const PRODUCT_NAME = "davecal";
export const DEFAULT_OUT_DIR = "release";
export const DEFAULT_APPLICATIONS_DIR = "/Applications";
export const RELEASE_ARTIFACT_NAME = "davecal-arm64.${ext}";

export type MacTargetType = "dir" | "zip" | "dmg";

export interface BuildCliOptions {
  dirOnly: boolean;
  includeDmg: boolean;
  install: boolean;
  skipCompile: boolean;
  skipNextBuild: boolean;
  thin: boolean;
  stageOnly: boolean;
  requireBundledOAuth: boolean;
  help: boolean;
  outDir: string;
  applicationsDir: string;
  versionOverride?: string;
}

export interface MacBuilderConfigOptions {
  projectRoot: string;
  outDir: string;
  iconPath: string;
  targets: MacTargetType[];
  standaloneStageRoot?: string;
  bundledOAuthStageRoot?: string;
  versionOverride?: string;
}

export interface BundledOAuthBuildCredentials {
  googleClientId: string;
  googleClientSecret: string;
}

export interface StagedStandaloneVerification {
  standaloneDir: string;
  fileCount: number;
  pgliteWasmBytes: number;
  pgliteDataBytes: number;
}

export function parseBuildArgs(argv: readonly string[]): BuildCliOptions {
  const options: BuildCliOptions = {
    dirOnly: false,
    includeDmg: false,
    install: false,
    skipCompile: false,
    skipNextBuild: false,
    thin: false,
    stageOnly: false,
    requireBundledOAuth: false,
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
    } else if (arg === "--skip-next-build") {
      options.skipNextBuild = true;
    } else if (arg === "--thin") {
      options.thin = true;
    } else if (arg === "--stage-only") {
      options.stageOnly = true;
    } else if (arg === "--require-bundled-oauth") {
      options.requireBundledOAuth = true;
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
    } else if (arg === "--version") {
      const next = (argv[++i] ?? "").trim().replace(/^v/, "");
      if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(next)) {
        throw new Error(`--version requires a valid semver version (got "${next}").`);
      }
      options.versionOverride = next;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return options;
}

export function resolveBuildTargets(
  options: Pick<BuildCliOptions, "dirOnly" | "includeDmg">,
): MacTargetType[] {
  return options.dirOnly ? ["dir"] : ["dir", "dmg", "zip"];
}

export function resolveBuildBundledOAuthFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: { required?: boolean } = {},
): BundledOAuthBuildCredentials | null {
  const rawId = env[BUNDLED_OAUTH_CLIENT_ID_ENV]?.trim() ?? "";
  const rawSecret = env[BUNDLED_OAUTH_CLIENT_SECRET_ENV]?.trim() ?? "";

  if (!rawId && !rawSecret) {
    if (options.required) {
      throw new Error(
        `Missing required bundled Google OAuth credentials: set both ${BUNDLED_OAUTH_CLIENT_ID_ENV} and ${BUNDLED_OAUTH_CLIENT_SECRET_ENV}.`,
      );
    }
    return null;
  }

  if (!rawId || !rawSecret) {
    throw new Error(
      `Partial bundled Google OAuth configuration: both ${BUNDLED_OAUTH_CLIENT_ID_ENV} and ${BUNDLED_OAUTH_CLIENT_SECRET_ENV} must be set together.`,
    );
  }

  const validated = validateBundledGoogleOAuthPair({
    googleClientId: rawId,
    googleClientSecret: rawSecret,
  });
  if (!validated.ok || !validated.googleClientId || !validated.googleClientSecret) {
    throw new Error(validated.error ?? "Invalid bundled Google OAuth credentials.");
  }

  return {
    googleClientId: validated.googleClientId,
    googleClientSecret: validated.googleClientSecret,
  };
}

export function stageBundledOAuthResource(
  stageRoot: string,
  creds: BundledOAuthBuildCredentials,
): string {
  const validated = validateBundledGoogleOAuthPair(creds);
  if (!validated.ok || !validated.googleClientId || !validated.googleClientSecret) {
    throw new Error(validated.error ?? "Invalid bundled Google OAuth credentials.");
  }
  const resolvedStageRoot = path.resolve(stageRoot);
  fs.mkdirSync(resolvedStageRoot, { recursive: true, mode: 0o700 });
  const targetPath = path.join(resolvedStageRoot, BUNDLED_OAUTH_FILENAME);
  const payload = JSON.stringify(
    {
      version: 1,
      googleClientId: validated.googleClientId,
      googleClientSecret: validated.googleClientSecret,
    },
    null,
    2,
  );
  fs.writeFileSync(targetPath, `${payload}\n`, { encoding: "utf8", mode: 0o644 });
  fs.chmodSync(targetPath, 0o644);
  return targetPath;
}

function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleanEnv[BUNDLED_OAUTH_CLIENT_ID_ENV];
  delete cleanEnv[BUNDLED_OAUTH_CLIENT_SECRET_ENV];
  return cleanEnv;
}

export function createMacBuilderConfig(opts: MacBuilderConfigOptions) {
  const outDirResolved = path.resolve(opts.projectRoot, opts.outDir);
  const extraResources: Array<{ from: string; to: string; filter: string[] }> = [];
  if (opts.standaloneStageRoot) {
    extraResources.push({
      // Use the parent staging root with `standalone/**/*` so electron-builder
      // preserves `standalone/node_modules/**/*` (root-level `node_modules` is excluded).
      from: path.resolve(opts.standaloneStageRoot),
      to: ".",
      filter: ["standalone/**/*"],
    });
  }
  if (opts.bundledOAuthStageRoot) {
    extraResources.push({
      from: path.resolve(opts.bundledOAuthStageRoot),
      to: ".",
      filter: [BUNDLED_OAUTH_FILENAME],
    });
  }

  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    directories: {
      output: outDirResolved,
      buildResources: path.join(opts.projectRoot, "dist-electron", "assets"),
    },
    extraMetadata: {
      main: "electron/main.mjs",
      ...(opts.versionOverride ? { version: opts.versionOverride } : {}),
    },
    asar: true,
    npmRebuild: false,
    ...(extraResources.length > 0 ? { extraResources } : {}),
    files: [
      "electron/**/*",
      "!electron/**/*.ts",
      "!electron/**/*.d.ts",
      "dist-electron/**/*",
      "!node_modules/**/*",
      "!mobile/**/*",
      "!src/**/*",
      "!scripts/**/*",
      "!tests/**/*",
      "!**/bundled-oauth.json",
      "!**/*.p12",
      "!**/*.p8",
      "!**/*.mobileprovision",
      "!**/*.ipa",
      "!**/*.cer",
    ],
    mac: {
      category: "public.app-category.productivity",
      artifactName: RELEASE_ARTIFACT_NAME,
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

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate === resolvedRoot ||
    resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  );
}

function isEnvFilename(name: string): boolean {
  return /^\.env(\..+)?$/i.test(name);
}

interface RequiredServerFilesManifest {
  relativeAppDir?: string;
  config?: {
    outputFileTracingRoot?: string;
  };
}

function readRequiredServerFilesManifest(projectRoot: string): RequiredServerFilesManifest | null {
  const manifestPath = path.join(projectRoot, ".next", "required-server-files.json");
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RequiredServerFilesManifest;
  return raw && typeof raw === "object" ? raw : null;
}

export function resolveStandaloneAppDir(
  projectRoot: string,
  standaloneRoot: string,
): { appDir: string; tracingRoot: string | null } {
  const resolvedStandalone = path.resolve(standaloneRoot);
  const manifest = readRequiredServerFilesManifest(projectRoot);
  const tracingRoot =
    typeof manifest?.config?.outputFileTracingRoot === "string" &&
    manifest.config.outputFileTracingRoot.trim().length > 0
      ? path.resolve(manifest.config.outputFileTracingRoot)
      : null;

  if (typeof manifest?.relativeAppDir === "string") {
    const candidate = path.resolve(resolvedStandalone, manifest.relativeAppDir);
    if (!isPathInside(resolvedStandalone, candidate)) {
      throw new Error(
        `Manifest relativeAppDir "${manifest.relativeAppDir}" escapes standalone root.`,
      );
    }
    if (!fs.existsSync(path.join(candidate, "server.js"))) {
      throw new Error(`Expected Next.js standalone server.js not found at ${path.join(candidate, "server.js")}`);
    }
    return { appDir: candidate, tracingRoot };
  }

  const directServerPath = path.join(resolvedStandalone, "server.js");
  if (!fs.existsSync(directServerPath)) {
    throw new Error(
      `Standalone server.js not found at ${directServerPath} and .next/required-server-files.json is missing.`,
    );
  }
  return { appDir: resolvedStandalone, tracingRoot };
}

function copyTreeMaterialized(
  srcDir: string,
  destDir: string,
  options: {
    allowedSymlinkRoot?: string;
    skipTopLevelSymlinkNames?: ReadonlySet<string>;
    skipFilePredicate?: (fileName: string, relPath: string) => boolean;
    relPrefix?: string;
  } = {},
): void {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  const isTopLevel = !options.relPrefix;

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const relPath = options.relPrefix ? `${options.relPrefix}/${entry.name}` : entry.name;

    if (options.skipFilePredicate?.(entry.name, relPath)) {
      continue;
    }

    if (entry.isSymbolicLink()) {
      if (isTopLevel && options.skipTopLevelSymlinkNames?.has(entry.name)) {
        continue;
      }
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(srcPath);
      } catch {
        throw new Error(`Broken symlink encountered while staging standalone bundle: ${relPath}`);
      }
      if (
        options.allowedSymlinkRoot &&
        !isPathInside(options.allowedSymlinkRoot, realTarget)
      ) {
        throw new Error(
          `External symlink encountered while staging standalone bundle: ${relPath} -> ${realTarget}`,
        );
      }
      const targetStat = fs.statSync(realTarget);
      if (targetStat.isDirectory()) {
        copyTreeMaterialized(realTarget, destPath, {
          allowedSymlinkRoot: options.allowedSymlinkRoot,
          skipFilePredicate: options.skipFilePredicate,
          relPrefix: relPath,
        });
      } else if (targetStat.isFile()) {
        fs.copyFileSync(realTarget, destPath);
      }
      continue;
    }

    if (entry.isDirectory()) {
      copyTreeMaterialized(srcPath, destPath, {
        allowedSymlinkRoot: options.allowedSymlinkRoot,
        skipFilePredicate: options.skipFilePredicate,
        relPrefix: relPath,
      });
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function resolveTracedNodeModulesDirs(
  projectRoot: string,
  standaloneRoot: string,
  appDir: string,
  tracingRoot: string | null,
): string[] {
  const candidates: string[] = [];
  const addIfRealDir = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (!isPathInside(standaloneRoot, resolved)) return;
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isDirectory() && !stat.isSymbolicLink() && !candidates.includes(resolved)) {
        candidates.push(resolved);
      }
    } catch {
      // Ignore missing candidate.
    }
  };

  // Standard checkout: traced node_modules is directly inside appDir (and/or standaloneRoot).
  addIfRealDir(path.join(standaloneRoot, "node_modules"));
  addIfRealDir(path.join(appDir, "node_modules"));

  // Worktree checkout where projectRoot/node_modules is a symlink to another checkout's node_modules:
  // Next.js writes traced dependencies under standaloneRoot/<relative(tracingRoot, realNodeModules)>.
  const projectNodeModules = path.join(projectRoot, "node_modules");
  if (tracingRoot && fs.existsSync(projectNodeModules)) {
    try {
      const realTracingRoot = fs.existsSync(tracingRoot)
        ? fs.realpathSync(tracingRoot)
        : path.resolve(tracingRoot);
      const realNodeModules = fs.realpathSync(projectNodeModules);
      const rel = path.relative(realTracingRoot, realNodeModules);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        addIfRealDir(path.join(standaloneRoot, rel));
      }
    } catch {
      // Ignore unresolvable node_modules symlink.
    }
  }

  return candidates;
}

function ensureCompletePgliteRuntime(projectRoot: string, targetStandaloneDir: string): void {
  const sourcePgliteLink = path.join(projectRoot, "node_modules", "@electric-sql", "pglite");
  if (!fs.existsSync(sourcePgliteLink)) {
    throw new Error(`Installed @electric-sql/pglite package not found at ${sourcePgliteLink}`);
  }
  const sourcePgliteDir = fs.realpathSync(sourcePgliteLink);
  const sourceDistDir = path.join(sourcePgliteDir, "dist");
  const requiredSourceFiles = [
    path.join(sourcePgliteDir, "package.json"),
    path.join(sourceDistDir, "postgres.wasm"),
    path.join(sourceDistDir, "postgres.data"),
  ];
  for (const required of requiredSourceFiles) {
    if (!fs.existsSync(required)) {
      throw new Error(`Missing required @electric-sql/pglite runtime asset: ${required}`);
    }
  }

  const destPgliteDir = path.join(
    targetStandaloneDir,
    "node_modules",
    "@electric-sql",
    "pglite",
  );
  fs.mkdirSync(destPgliteDir, { recursive: true });
  fs.copyFileSync(
    path.join(sourcePgliteDir, "package.json"),
    path.join(destPgliteDir, "package.json"),
  );
  const licensePath = path.join(sourcePgliteDir, "LICENSE");
  if (fs.existsSync(licensePath)) {
    fs.copyFileSync(licensePath, path.join(destPgliteDir, "LICENSE"));
  }

  copyTreeMaterialized(sourceDistDir, path.join(destPgliteDir, "dist"), {
    allowedSymlinkRoot: sourcePgliteDir,
    skipFilePredicate: (fileName) => fileName.endsWith(".map"),
  });
}

export function stripEnvFilesRecursively(rootDir: string): number {
  let removed = 0;
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && isEnvFilename(entry.name)) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    }
  };
  walk(rootDir);
  return removed;
}

const LOCAL_HOME_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+/;

export function sanitizeStandaloneBuildMetadata(targetStandaloneDir: string): void {
  const serverJsPath = path.join(targetStandaloneDir, "server.js");
  if (fs.existsSync(serverJsPath)) {
    const rawServerJs = fs.readFileSync(serverJsPath, "utf8");
    const sanitizedServerJs = rawServerJs.replace(
      /^(const nextConfig = )(\{.*\})$/m,
      (fullMatch, prefix: string, jsonText: string) => {
        try {
          const cfg = JSON.parse(jsonText) as Record<string, unknown>;
          if ("outputFileTracingRoot" in cfg) {
            delete cfg.outputFileTracingRoot;
          }
          if (cfg.turbopack && typeof cfg.turbopack === "object" && !Array.isArray(cfg.turbopack)) {
            const tb = { ...(cfg.turbopack as Record<string, unknown>) };
            delete tb.root;
            if (Object.keys(tb).length === 0) {
              delete cfg.turbopack;
            } else {
              cfg.turbopack = tb;
            }
          }
          return `${prefix}${JSON.stringify(cfg)}`;
        } catch {
          return fullMatch;
        }
      },
    );
    if (sanitizedServerJs !== rawServerJs) {
      fs.writeFileSync(serverJsPath, sanitizedServerJs, "utf8");
    }
  }

  const reqFilesPath = path.join(targetStandaloneDir, ".next", "required-server-files.json");
  if (fs.existsSync(reqFilesPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(reqFilesPath, "utf8")) as Record<string, unknown>;
      delete manifest.appDir;
      manifest.relativeAppDir = "";
      if (manifest.config && typeof manifest.config === "object" && !Array.isArray(manifest.config)) {
        const cfg = { ...(manifest.config as Record<string, unknown>) };
        delete cfg.outputFileTracingRoot;
        if (cfg.turbopack && typeof cfg.turbopack === "object" && !Array.isArray(cfg.turbopack)) {
          const tb = { ...(cfg.turbopack as Record<string, unknown>) };
          delete tb.root;
          if (Object.keys(tb).length === 0) {
            delete cfg.turbopack;
          } else {
            cfg.turbopack = tb;
          }
        }
        manifest.config = cfg;
      }
      fs.writeFileSync(reqFilesPath, JSON.stringify(manifest), "utf8");
    } catch {
      // Leave unparseable manifest for verifyStagedStandaloneDir to check.
    }
  }
}

export function verifyStagedStandaloneDir(standaloneDir: string): StagedStandaloneVerification {
  const resolvedRoot = path.resolve(standaloneDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Staged standalone directory does not exist: ${resolvedRoot}`);
  }

  const requiredFiles = [
    "server.js",
    "package.json",
    path.join("node_modules", "next", "package.json"),
    path.join("node_modules", "@electric-sql", "pglite", "package.json"),
    path.join("node_modules", "@electric-sql", "pglite", "dist", "postgres.wasm"),
    path.join("node_modules", "@electric-sql", "pglite", "dist", "postgres.data"),
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(resolvedRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required standalone runtime file: ${rel}`);
    }
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      throw new Error(`Invalid standalone runtime file (empty or symlink): ${rel}`);
    }
  }

  const staticDir = path.join(resolvedRoot, ".next", "static");
  if (!fs.existsSync(staticDir) || !fs.statSync(staticDir).isDirectory()) {
    throw new Error("Missing .next/static directory inside standalone bundle.");
  }

  let staticFileCount = 0;
  let totalFileCount = 0;

  const walkVerify = (dir: string, relPrefix: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symlink inside packaged standalone bundle: ${relPath}`);
      }
      if (entry.isDirectory()) {
        walkVerify(fullPath, relPath);
      } else if (entry.isFile()) {
        if (isEnvFilename(entry.name)) {
          throw new Error(`Forbidden environment file inside packaged standalone bundle: ${relPath}`);
        }
        totalFileCount += 1;
        if (relPath.startsWith(".next/static/")) {
          staticFileCount += 1;
        }
      }
    }
  };
  walkVerify(resolvedRoot, "");

  if (staticFileCount === 0) {
    throw new Error("Standalone bundle .next/static directory contains no static asset files.");
  }

  // Ensure generated standalone metadata does not leak build-machine home paths.
  for (const metaRel of ["server.js", path.join(".next", "required-server-files.json")]) {
    const metaAbs = path.join(resolvedRoot, metaRel);
    if (fs.existsSync(metaAbs)) {
      const text = fs.readFileSync(metaAbs, "utf8");
      if (LOCAL_HOME_PATH_RE.test(text)) {
        throw new Error(
          `Build-machine home directory path leaked inside standalone metadata: ${metaRel}`,
        );
      }
    }
  }

  const pgliteWasmBytes = fs.statSync(
    path.join(resolvedRoot, "node_modules", "@electric-sql", "pglite", "dist", "postgres.wasm"),
  ).size;
  const pgliteDataBytes = fs.statSync(
    path.join(resolvedRoot, "node_modules", "@electric-sql", "pglite", "dist", "postgres.data"),
  ).size;

  return {
    standaloneDir: resolvedRoot,
    fileCount: totalFileCount,
    pgliteWasmBytes,
    pgliteDataBytes,
  };
}

export function stageStandaloneBundle(
  projectRoot: string,
  stagingRoot: string,
): StagedStandaloneVerification {
  const resolvedProject = path.resolve(projectRoot);
  const resolvedStageRoot = path.resolve(stagingRoot);
  const standaloneSourceRoot = path.join(resolvedProject, ".next", "standalone");
  const staticSourceDir = path.join(resolvedProject, ".next", "static");
  const publicSourceDir = path.join(resolvedProject, "public");

  if (!fs.existsSync(standaloneSourceRoot)) {
    throw new Error(
      `Next.js standalone output not found at ${standaloneSourceRoot}. Run "npm run build" first.`,
    );
  }
  if (!fs.existsSync(staticSourceDir)) {
    throw new Error(
      `Next.js static assets not found at ${staticSourceDir}. Run "npm run build" first.`,
    );
  }

  const { appDir, tracingRoot } = resolveStandaloneAppDir(resolvedProject, standaloneSourceRoot);
  const targetStandaloneDir = path.join(resolvedStageRoot, "standalone");

  fs.rmSync(targetStandaloneDir, { recursive: true, force: true });
  fs.mkdirSync(targetStandaloneDir, { recursive: true });

  const allowedSymlinkRoot = fs.realpathSync(standaloneSourceRoot);

  // Copy standalone application files, skipping symlinked node_modules so worktree symlinks
  // cannot pull full devDependencies (Electron, TypeScript, etc.) into the DMG.
  copyTreeMaterialized(appDir, targetStandaloneDir, {
    allowedSymlinkRoot,
    skipTopLevelSymlinkNames: new Set(["node_modules"]),
    skipFilePredicate: (fileName) => isEnvFilename(fileName),
  });

  // Copy traced production node_modules into standalone/node_modules.
  const tracedNodeModulesDirs = resolveTracedNodeModulesDirs(
    resolvedProject,
    standaloneSourceRoot,
    appDir,
    tracingRoot,
  );
  if (tracedNodeModulesDirs.length === 0) {
    throw new Error(
      `No traced production node_modules directory found inside ${standaloneSourceRoot}.`,
    );
  }

  const destNodeModules = path.join(targetStandaloneDir, "node_modules");
  for (const tracedDir of tracedNodeModulesDirs) {
    // Skip re-copying appDir/node_modules if it was already copied above as a real directory.
    if (path.resolve(tracedDir) === path.resolve(appDir, "node_modules")) {
      continue;
    }
    copyTreeMaterialized(tracedDir, destNodeModules, {
      allowedSymlinkRoot,
      skipFilePredicate: (fileName) => isEnvFilename(fileName),
    });
  }

  // Copy Next.js client static assets (.next/static) and optional public/ directory.
  copyTreeMaterialized(staticSourceDir, path.join(targetStandaloneDir, ".next", "static"), {
    allowedSymlinkRoot: fs.realpathSync(staticSourceDir),
    skipFilePredicate: (fileName) => isEnvFilename(fileName),
  });
  if (fs.existsSync(publicSourceDir) && fs.statSync(publicSourceDir).isDirectory()) {
    copyTreeMaterialized(publicSourceDir, path.join(targetStandaloneDir, "public"), {
      allowedSymlinkRoot: fs.realpathSync(publicSourceDir),
      skipFilePredicate: (fileName) => isEnvFilename(fileName),
    });
  }

  // Guarantee complete @electric-sql/pglite WASM/data runtime assets are present.
  ensureCompletePgliteRuntime(resolvedProject, targetStandaloneDir);

  // Defense-in-depth recursive strip of any .env* files copied by Next.js
  // and scrub build-machine home directory paths from Next.js standalone metadata.
  stripEnvFilesRecursively(targetStandaloneDir);
  sanitizeStandaloneBuildMetadata(targetStandaloneDir);

  return verifyStagedStandaloneDir(targetStandaloneDir);
}

export function runNextStandaloneBuild(projectRoot: string): void {
  const nextBin = path.join(projectRoot, "node_modules", ".bin", "next");
  if (!fs.existsSync(nextBin)) {
    throw new Error(`Next.js CLI binary not found at ${nextBin}`);
  }
  const res = spawnSync(nextBin, ["build"], {
    cwd: projectRoot,
    stdio: "inherit",
    env: {
      ...buildSanitizedChildEnv(process.env),
      NEXT_TELEMETRY_DISABLED: "1",
    },
  });
  if (res.status !== 0) {
    throw new Error(`Next.js standalone build failed (exit ${res.status ?? "null"}).`);
  }
}

export function ensureAppIconAssets(projectRoot: string): string {
  const assetsDir = path.join(projectRoot, "dist-electron", "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const pngPath = path.join(assetsDir, "icon.png");
  fs.writeFileSync(pngPath, createAppIconPng(512));

  if (
    process.platform === "darwin" &&
    fs.existsSync("/usr/bin/iconutil") &&
    fs.existsSync("/usr/bin/sips")
  ) {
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
        execFileSync(
          "/usr/bin/sips",
          ["-z", String(px), String(px), pngPath, "--out", path.join(iconsetDir, name)],
          { stdio: "ignore" },
        );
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
  const bundledOAuthUrl = pathToFileURL(path.join(outDir, "bundled-oauth.mjs")).href;
  const credentialsUrl = pathToFileURL(path.join(outDir, "credentials.mjs")).href;
  const menubarUrl = pathToFileURL(path.join(outDir, "menubar.mjs")).href;
  const embeddedServerUrl = pathToFileURL(path.join(outDir, "embedded-server.mjs")).href;
  const standaloneConfigUrl = pathToFileURL(path.join(outDir, "standalone-config.mjs")).href;
  const onboardingUrl = pathToFileURL(path.join(outDir, "onboarding.mjs")).href;
  const themeCatalogUrl = pathToFileURL(path.join(outDir, "theme-catalog.mjs")).href;

  const probeScript = `
    import * as bo from ${JSON.stringify(bundledOAuthUrl)};
    import * as creds from ${JSON.stringify(credentialsUrl)};
    import * as mb from ${JSON.stringify(menubarUrl)};
    import * as srv from ${JSON.stringify(embeddedServerUrl)};
    import * as sc from ${JSON.stringify(standaloneConfigUrl)};
    import * as ob from ${JSON.stringify(onboardingUrl)};
    import * as tc from ${JSON.stringify(themeCatalogUrl)};
    const requiredBo = ["resolveBundledGoogleOAuth", "validateBundledGoogleOAuthPair", "resolveEffectiveLocalOAuth"];
    const requiredCreds = ["resolveDesktopCredentials", "exchangeOwnerSession", "validateAppUrl"];
    const requiredMb = ["DesktopCalendarStore", "resolveMenuBarSnapshot", "validateConferenceUrl", "resolveJoinTarget", "getOriginThemeFilename", "parseOriginThemePreference", "evaluateDesktopSetThemeRequest"];
    const requiredSrv = [
      "createEmbeddedServerSupervisor",
      "buildEmbeddedServerEnv",
      "findAvailableLoopbackPort",
      "redactDiagnosticText",
      "resolveDefaultStandaloneDir",
    ];
    const requiredSc = [
      "resolveStandaloneDesktopConfig",
      "saveLocalModeConfig",
      "clearLocalCustomOAuthConfig",
      "restoreUnconfiguredModeConfig",
      "saveCloudModeConfig",
    ];
    const requiredOb = [
      "validateLocalOAuthInput",
      "validateCloudConnectInput",
      "probeCloudServer",
      "strictExchangeOwnerSession",
      "resolveGoogleOAuthLaunchUrl",
    ];
    const requiredTc = [
      "getVariantSpec",
      "isValidThemeId",
      "buildDesktopHudTheme",
      "buildDesktopOnboardingThemeTokens",
      "resolveAccountIndicatorColors",
    ];
    for (const k of requiredBo) {
      if (typeof bo[k] !== "function") throw new Error("Missing bundled-oauth export: " + k);
    }
    for (const k of requiredCreds) {
      if (typeof creds[k] !== "function") throw new Error("Missing credentials export: " + k);
    }
    for (const k of requiredMb) {
      if (typeof mb[k] !== "function") throw new Error("Missing menubar export: " + k);
    }
    for (const k of requiredSrv) {
      if (typeof srv[k] !== "function") throw new Error("Missing embedded-server export: " + k);
    }
    for (const k of requiredSc) {
      if (typeof sc[k] !== "function") throw new Error("Missing standalone-config export: " + k);
    }
    for (const k of requiredOb) {
      if (typeof ob[k] !== "function") throw new Error("Missing onboarding export: " + k);
    }
    for (const k of requiredTc) {
      if (typeof tc[k] !== "function") throw new Error("Missing theme-catalog export: " + k);
    }
  `;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    env: { ...buildSanitizedChildEnv(process.env), NODE_OPTIONS: "" },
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

export function verifyBuiltAppBundle(
  appBundlePath: string,
  options: { thin?: boolean; expectBundledOAuth?: boolean; expectedVersion?: string } = {},
): {
  bundleId: string;
  asarEntries: string[];
  standalone: StagedStandaloneVerification | null;
  hasBundledOAuth: boolean;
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
    "electron/onboarding.html",
    "electron/onboarding-renderer.js",
    "electron/user-data-path.mjs",
    "electron/png.mjs",
    "dist-electron/bundled-oauth.mjs",
    "dist-electron/credentials.mjs",
    "dist-electron/embedded-server.mjs",
    "dist-electron/menubar.mjs",
    "dist-electron/onboarding.mjs",
    "dist-electron/standalone-config.mjs",
    "dist-electron/theme-catalog.mjs",
  ];
  for (const required of requiredFiles) {
    if (!entrySet.has(required)) {
      throw new Error(`Missing required file inside app.asar: ${required}`);
    }
  }

  const manifestJson = JSON.parse(asar.extractFile(asarPath, "package.json").toString("utf8")) as {
    main?: string;
    version?: string;
  };
  if (manifestJson.main !== "electron/main.mjs") {
    throw new Error(
      `Packaged package.json main is "${manifestJson.main}", expected "electron/main.mjs"`,
    );
  }
  if (options.expectedVersion && manifestJson.version !== options.expectedVersion) {
    throw new Error(
      `Packaged package.json version is "${manifestJson.version}", expected "${options.expectedVersion}"`,
    );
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

  let standalone: StagedStandaloneVerification | null = null;
  if (!options.thin) {
    standalone = verifyStagedStandaloneDir(path.join(resourcesDir, "standalone"));
  }

  const bundledOAuthPath = path.join(resourcesDir, BUNDLED_OAUTH_FILENAME);
  const bundledExists = fs.existsSync(bundledOAuthPath);
  if (options.expectBundledOAuth && !bundledExists) {
    throw new Error(
      `Missing expected bundled OAuth resource in app bundle: Contents/Resources/${BUNDLED_OAUTH_FILENAME}`,
    );
  }
  let hasBundledOAuth = false;
  if (bundledExists) {
    const stat = fs.lstatSync(bundledOAuthPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(
        `Invalid bundled OAuth resource (must be a regular non-symlink file): Contents/Resources/${BUNDLED_OAUTH_FILENAME}`,
      );
    }
    // Pass env: {} so build-time environment variables cannot mask a malformed packaged JSON file.
    const resolved = resolveBundledGoogleOAuth({
      isPackaged: true,
      resourcesPath: resourcesDir,
      env: {},
    });
    if (!resolved.available || resolved.source !== "resource") {
      throw new Error(
        `Packaged Contents/Resources/${BUNDLED_OAUTH_FILENAME} failed strict validation.`,
      );
    }
    hasBundledOAuth = true;
  }

  return { bundleId, asarEntries, standalone, hasBundledOAuth };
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
      "Usage: node --import tsx scripts/build-mac-app.ts [--dir] [--dmg] [--thin] [--require-bundled-oauth] [--version <semver>] [--skip-next-build] [--stage-only] [--install] [--out-dir <dir>] [--applications-dir <dir>] [--skip-compile]",
    );
    return { appBundlePath: "", installedPath: null };
  }
  if (options.thin && options.requireBundledOAuth) {
    throw new Error("--require-bundled-oauth cannot be combined with --thin.");
  }

  const __filename = fileURLToPath(import.meta.url);
  const projectRoot = path.resolve(path.dirname(__filename), "..");

  const bundledOAuthCreds = options.stageOnly
    ? null
    : resolveBuildBundledOAuthFromEnv(process.env, {
        required: !options.thin && options.requireBundledOAuth,
      });

  if (options.stageOnly) {
    if (!options.skipNextBuild) {
      runNextStandaloneBuild(projectRoot);
    }
    const devStageParent = path.join(projectRoot, ".next", "davecal-stage");
    const staged = stageStandaloneBundle(projectRoot, devStageParent);
    const devStandaloneDir = path.join(projectRoot, ".next", "davecal-standalone");
    fs.rmSync(devStandaloneDir, { recursive: true, force: true });
    fs.renameSync(staged.standaloneDir, devStandaloneDir);
    fs.rmSync(devStageParent, { recursive: true, force: true });
    console.log(
      `Staged verified standalone server to ${devStandaloneDir} (${staged.fileCount} files).`,
    );
    return { appBundlePath: devStandaloneDir, installedPath: null };
  }

  const distElectronDir = path.join(projectRoot, "dist-electron");
  if (!options.skipCompile) {
    await compileElectronTypeScript({ projectRoot, outDir: distElectronDir });
  }
  verifyCompiledElectronEntries(distElectronDir);

  let tempStageRoot: string | undefined;
  let bundledOAuthStageRoot: string | undefined;
  try {
    if (!options.thin) {
      if (!options.skipNextBuild) {
        runNextStandaloneBuild(projectRoot);
      }
      tempStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-standalone-stage-"));
      stageStandaloneBundle(projectRoot, tempStageRoot);

      if (bundledOAuthCreds) {
        bundledOAuthStageRoot = fs.mkdtempSync(
          path.join(os.tmpdir(), "davecal-bundled-oauth-stage-"),
        );
        fs.chmodSync(bundledOAuthStageRoot, 0o700);
        stageBundledOAuthResource(bundledOAuthStageRoot, bundledOAuthCreds);
      }
    }

    const iconPath = ensureAppIconAssets(projectRoot);
    const targets = resolveBuildTargets(options);
    const config = createMacBuilderConfig({
      projectRoot,
      outDir: options.outDir,
      iconPath,
      targets,
      standaloneStageRoot: tempStageRoot,
      bundledOAuthStageRoot,
      versionOverride: options.versionOverride,
    });

    const require = createRequire(import.meta.url);
    const builder = require("electron-builder") as {
      build: (opts: {
        targets: Map<unknown, Map<unknown, string[]>>;
        projectDir: string;
        config: unknown;
        publish?: "always" | "onTag" | "onTagOrDraft" | "never";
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
      publish: "never",
    });

    const appBundlePath = path.resolve(
      projectRoot,
      options.outDir,
      "mac-arm64",
      `${PRODUCT_NAME}.app`,
    );
    verifyBuiltAppBundle(appBundlePath, {
      thin: options.thin,
      expectBundledOAuth: Boolean(bundledOAuthStageRoot),
      expectedVersion: options.versionOverride,
    });

    let installedPath: string | null = null;
    if (options.install) {
      installedPath = installAppBundleSafely(appBundlePath, options.applicationsDir);
      console.log(`Installed ${PRODUCT_NAME}.app to ${installedPath}`);
    }

    return { appBundlePath, installedPath };
  } finally {
    if (tempStageRoot) {
      fs.rmSync(tempStageRoot, { recursive: true, force: true });
    }
    if (bundledOAuthStageRoot) {
      fs.rmSync(bundledOAuthStageRoot, { recursive: true, force: true });
    }
  }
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
