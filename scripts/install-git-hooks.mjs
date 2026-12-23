import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function installGitHooks(repoRoot) {
  let gitCommonDir;
  try {
    gitCommonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return { installed: false, reason: "not-a-git-repo" };
  }

  if (!gitCommonDir) {
    return { installed: false, reason: "missing-git-common-dir" };
  }

  const resolvedCommonDir = path.resolve(repoRoot, gitCommonDir);
  if (!fs.existsSync(resolvedCommonDir)) {
    return { installed: false, reason: "git-dir-not-found" };
  }

  const trackedHookPath = path.join(repoRoot, "scripts", "git-hooks", "pre-push");
  if (fs.existsSync(trackedHookPath)) {
    fs.chmodSync(trackedHookPath, 0o755);
  }

  const hooksDir = path.join(resolvedCommonDir, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  const targetPrePush = path.join(hooksDir, "pre-push");

  const wrapper = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'repo_root="$(git rev-parse --show-toplevel)"',
    'exec "$repo_root/scripts/git-hooks/pre-push" "$@"',
    "",
  ].join("\n");

  fs.writeFileSync(targetPrePush, wrapper, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(targetPrePush, 0o755);
  return { installed: true, hookPath: targetPrePush };
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    installGitHooks(projectRoot);
  } catch {
    // Non-fatal in read-only or non-git install environments.
  }
}
