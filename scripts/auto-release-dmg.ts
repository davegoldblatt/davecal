import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_OAUTH_CLIENT_ID_ENV,
  BUNDLED_OAUTH_CLIENT_SECRET_ENV,
  validateBundledGoogleOAuthPair,
} from "../electron/bundled-oauth";
import {
  APP_ID,
  DEFAULT_APPLICATIONS_DIR,
  installAppBundleSafely,
} from "./build-mac-app";
import {
  decideNextReleaseTarget,
  fetchGitHubReleaseContext,
  isReleaseAssetSetComplete,
  parseGitHubRepoSlugFromRemoteUrl,
} from "./resolve-release-target";
import { verifyReleaseDirectory } from "./verify-release-bundle";

function readKeychainSecret(service: string, account: string): string | null {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/security")) {
    return null;
  }
  try {
    const out = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function resolveLocalBundledOAuthCredentials(
  env: NodeJS.ProcessEnv = process.env,
): { googleClientId: string; googleClientSecret: string } | null {
  const clientId =
    env[BUNDLED_OAUTH_CLIENT_ID_ENV]?.trim() ||
    readKeychainSecret(APP_ID, BUNDLED_OAUTH_CLIENT_ID_ENV) ||
    "";
  const clientSecret =
    env[BUNDLED_OAUTH_CLIENT_SECRET_ENV]?.trim() ||
    readKeychainSecret(APP_ID, BUNDLED_OAUTH_CLIENT_SECRET_ENV) ||
    "";
  if (!clientId || !clientSecret) {
    return null;
  }
  const validated = validateBundledGoogleOAuthPair({
    googleClientId: clientId,
    googleClientSecret: clientSecret,
  });
  if (!validated.ok || !validated.googleClientId || !validated.googleClientSecret) {
    return null;
  }
  return {
    googleClientId: validated.googleClientId,
    googleClientSecret: validated.googleClientSecret,
  };
}

function isPidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireReleaseLock(lockPath: string, timeoutMs = 10 * 60_000): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { encoding: "utf8", flag: "wx" });
      return () => {
        try {
          const owner = Number(fs.readFileSync(lockPath, "utf8").trim());
          if (owner === process.pid) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Ignore cleanup errors.
        }
      };
    } catch {
      try {
        const existingPid = Number(fs.readFileSync(lockPath, "utf8").trim());
        if (!isPidRunning(existingPid)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Retry on next tick.
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  throw new Error(`Timed out waiting for auto-release lock at ${lockPath}`);
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function runAutoReleaseDmg(options: {
  repoRoot: string;
  ossRemote?: string;
  ossBranch?: string;
  ossSha?: string;
  updateLocalApp?: boolean;
}): Promise<{ status: "released" | "up-to-date" | "skipped"; tag: string | null; reason: string }> {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return { status: "skipped", tag: null, reason: "Local DMG auto-release requires macOS arm64." };
  }

  const repoRoot = path.resolve(options.repoRoot);
  const ossRemote = options.ossRemote?.trim() || "public";
  const ossBranch = options.ossBranch?.trim() || "main";

  let remoteUrl = "";
  try {
    remoteUrl = runGit(repoRoot, ["remote", "get-url", ossRemote]);
  } catch {
    return { status: "skipped", tag: null, reason: `Remote "${ossRemote}" is not configured.` };
  }

  const ghRepo = parseGitHubRepoSlugFromRemoteUrl(remoteUrl);
  if (!ghRepo) {
    return {
      status: "skipped",
      tag: null,
      reason: `Remote "${ossRemote}" (${remoteUrl}) is not a GitHub repository.`,
    };
  }

  const bundledCreds = resolveLocalBundledOAuthCredentials(process.env);
  if (!bundledCreds) {
    return {
      status: "skipped",
      tag: null,
      reason: "Bundled Google OAuth credentials not present locally; deferring to GitHub Actions.",
    };
  }

  const lockPath = path.join(os.tmpdir(), "davecal-auto-release.lock");
  const releaseLock = await acquireReleaseLock(lockPath);

  try {
    // Always resolve the latest remote OSS tip if ossSha was omitted (or fetch so ossSha is present locally).
    runGit(repoRoot, ["fetch", "--no-tags", ossRemote, `refs/heads/${ossBranch}`]);
    const lsRemote = runGit(repoRoot, ["ls-remote", "--heads", ossRemote, `refs/heads/${ossBranch}`]);
    const remoteTipSha = lsRemote.split(/\s+/)[0]?.trim() ?? "";
    const targetSha = (options.ossSha?.trim() || remoteTipSha).toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(targetSha)) {
      throw new Error(`Unable to resolve 40-char commit SHA for ${ossRemote}/${ossBranch}.`);
    }

    // Read package.json version directly from targetSha in git.
    const targetPkgJson = JSON.parse(
      runGit(repoRoot, ["show", `${targetSha}:package.json`]),
    ) as { version?: string };
    const packageVersion = targetPkgJson.version ?? "";

    const initialCtx = fetchGitHubReleaseContext(ghRepo);
    const initialDecision = decideNextReleaseTarget({
      eventName: "push",
      ref: "refs/heads/main",
      headSha: targetSha,
      packageVersion,
      existingTags: initialCtx.existingTags,
      existingReleases: initialCtx.existingReleases,
    });

    if (!initialDecision.shouldRelease || !initialDecision.tag) {
      return {
        status: "up-to-date",
        tag: initialDecision.tag,
        reason: initialDecision.reason,
      };
    }

    // Build and smoke-test in an isolated temporary git worktree under <gitCommonDir>/auto-release-worktrees
    // so the developer's active checkout stays clean AND Next.js outputFileTracingRoot stays scoped to the repo root.
    const commonDir = path.resolve(repoRoot, runGit(repoRoot, ["rev-parse", "--git-common-dir"]));
    const commonRoot = path.resolve(commonDir, "..");
    const worktreeParentDir = path.join(commonDir, "auto-release-worktrees");
    fs.mkdirSync(worktreeParentDir, { recursive: true });
    const worktreeDir = fs.mkdtempSync(path.join(worktreeParentDir, "wt-"));
    try {
      runGit(repoRoot, ["worktree", "add", "--detach", worktreeDir, targetSha]);

      const sourceNodeModules = fs.existsSync(path.join(repoRoot, "node_modules"))
        ? path.join(repoRoot, "node_modules")
        : path.join(commonRoot, "node_modules");
      if (!fs.existsSync(sourceNodeModules)) {
        throw new Error(`node_modules not found at ${sourceNodeModules}`);
      }
      fs.symlinkSync(sourceNodeModules, path.join(worktreeDir, "node_modules"));

      const buildChildEnv: NodeJS.ProcessEnv = {
        ...process.env,
        [BUNDLED_OAUTH_CLIENT_ID_ENV]: bundledCreds.googleClientId,
        [BUNDLED_OAUTH_CLIENT_SECRET_ENV]: bundledCreds.googleClientSecret,
      };

      const tsxBin = path.join(sourceNodeModules, ".bin", "tsx");
      execFileSync(
        tsxBin,
        [
          path.join(worktreeDir, "scripts", "build-mac-app.ts"),
          "--dmg",
          "--require-bundled-oauth",
          "--version",
          initialDecision.version,
        ],
        {
          cwd: worktreeDir,
          env: buildChildEnv,
          stdio: "inherit",
        },
      );

      const releaseDir = path.join(worktreeDir, "release");
      await verifyReleaseDirectory(releaseDir, { requireBundledOAuth: true });

      // Update installed /Applications/davecal.app if present on this Mac so local desktop app stays current too.
      const localAppPath = path.join(DEFAULT_APPLICATIONS_DIR, "davecal.app");
      if (options.updateLocalApp !== false && fs.existsSync(localAppPath)) {
        const builtAppPath = path.join(releaseDir, "mac-arm64", "davecal.app");
        installAppBundleSafely(builtAppPath, DEFAULT_APPLICATIONS_DIR);
        console.log(`[auto-release-dmg] Updated local ${localAppPath} (${initialDecision.tag}).`);
      }

      // Re-check GitHub Releases immediately before publishing so concurrent CI runs never collide.
      const finalCtx = fetchGitHubReleaseContext(ghRepo);
      const alreadyAtTarget = finalCtx.existingTags.find(
        (t) => t.commitSha.toLowerCase() === targetSha,
      );
      if (alreadyAtTarget) {
        const rel = finalCtx.existingReleases.find((r) => r.tag === alreadyAtTarget.tag);
        if (rel && !rel.draft && isReleaseAssetSetComplete(rel.assets)) {
          return {
            status: "up-to-date",
            tag: alreadyAtTarget.tag,
            reason: `Release ${alreadyAtTarget.tag} was completed concurrently for ${targetSha.slice(0, 7)}.`,
          };
        }
      }

      const tag = initialDecision.tag;
      const existingTagRef = finalCtx.existingTags.find((t) => t.tag === tag);
      if (existingTagRef) {
        if (existingTagRef.commitSha.toLowerCase() !== targetSha) {
          throw new Error(
            `Tag ${tag} already points to ${existingTagRef.commitSha}, expected ${targetSha}.`,
          );
        }
      } else {
        execFileSync(
          "gh",
          [
            "api",
            "-X",
            "POST",
            `repos/${ghRepo}/git/refs`,
            "-f",
            `ref=refs/tags/${tag}`,
            "-f",
            `sha=${targetSha}`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
      }

      execFileSync(
        "gh",
        [
          "release",
          "create",
          tag,
          "-R",
          ghRepo,
          "--verify-tag",
          "--latest",
          "--title",
          `davecal ${tag}`,
          "--generate-notes",
          path.join(releaseDir, "davecal-arm64.dmg"),
          path.join(releaseDir, "davecal-arm64.zip"),
          path.join(releaseDir, "SHA256SUMS.txt"),
        ],
        { stdio: "inherit" },
      );

      return {
        status: "released",
        tag,
        reason: `Published verified macOS DMG release ${tag} (${targetSha.slice(0, 7)}) to ${ghRepo}.`,
      };
    } finally {
      try {
        runGit(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
      } catch {
        // Best-effort git worktree prune.
      }
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
  } finally {
    releaseLock();
  }
}

function parseArgs(argv: readonly string[]) {
  let ossRemote = "public";
  let ossBranch = "main";
  let ossSha: string | undefined;
  let spawnDetached = false;
  let updateLocalApp = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--spawn-detached") {
      spawnDetached = true;
    } else if (arg === "--no-local-install") {
      updateLocalApp = false;
    } else if (arg === "--remote") {
      ossRemote = argv[++i] ?? "public";
    } else if (arg === "--branch") {
      ossBranch = argv[++i] ?? "main";
    } else if (arg === "--oss-sha") {
      ossSha = argv[++i];
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { ossRemote, ossBranch, ossSha, spawnDetached, updateLocalApp };
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2));

  if (args.spawnDetached) {
    const logPath = path.join(os.tmpdir(), "davecal-auto-release.log");
    const logFd = fs.openSync(logPath, "a");
    const forwarded = process.argv.slice(2).filter((a) => a !== "--spawn-detached");
    const child = spawn(
      process.execPath,
      ["--import", "tsx", fileURLToPath(import.meta.url), ...forwarded],
      {
        cwd: projectRoot,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: process.env,
      },
    );
    child.unref();
    fs.closeSync(logFd);
    console.log(
      `[auto-release-dmg] Spawned background DMG release builder (pid=${child.pid}, log=${logPath}).`,
    );
    process.exit(0);
  }

  runAutoReleaseDmg({
    repoRoot: projectRoot,
    ossRemote: args.ossRemote,
    ossBranch: args.ossBranch,
    ossSha: args.ossSha,
    updateLocalApp: args.updateLocalApp,
  })
    .then((res) => {
      console.log(`[auto-release-dmg] ${res.reason}`);
    })
    .catch((err) => {
      console.error(
        "[auto-release-dmg] Failed:",
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
