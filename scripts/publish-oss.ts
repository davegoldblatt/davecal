import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runRepoHygieneCheck,
  runTreeHygieneCheck,
  scanFileContentForHygiene,
} from "./check-oss-hygiene";

export interface PublishOssOptions {
  repoRoot?: string;
  remote?: string;
  branch?: string;
  message?: string;
  autoMessage?: boolean;
  sourceRev?: string;
  dryRun?: boolean;
  authorName?: string;
  authorEmail?: string;
  forbiddenAncestor?: string;
}

export interface PublishOssResult {
  status: "published" | "dry-run" | "up-to-date";
  commitSha: string;
  parentSha: string | null;
  remote: string;
  branch: string;
}

const FALLBACK_AUTO_MESSAGE = "chore: sync open-source snapshot";

function runGit(repoRoot: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readGitConfig(repoRoot: string, key: string): string | null {
  try {
    const val = runGit(repoRoot, ["config", "--get", key]);
    return val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

function isAncestor(repoRoot: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function deriveCleanOssCommitMessage(rawSubject: string): string {
  const firstLine = rawSubject.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) {
    return FALLBACK_AUTO_MESSAGE;
  }
  if (scanFileContentForHygiene("COMMIT_MSG", firstLine).length === 0) {
    return firstLine;
  }

  const scrubbed = firstLine
    .replace(/[\(\[]\s*(?:P-DAV|DAV)-\d+\s*[\)\]]/gi, " ")
    .replace(/\b(?:P-DAV|DAV)-\d+:?\s*/gi, " ")
    .replace(/\bgpt-6\.[0-9A-Za-z.-]*\b/gi, " ")
    .replace(/\b[Aa][Ss][Tt][Rr][Aa]\b/g, " ")
    .replace(/\(\s*\)|\[\s*\]/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/[:\-–—]\s*$/, "")
    .trim();

  if (
    scrubbed.length >= 8 &&
    !/^[a-z]+(?:\([^)]*\))?!?$/i.test(scrubbed) &&
    scanFileContentForHygiene("COMMIT_MSG", scrubbed).length === 0
  ) {
    return scrubbed;
  }

  return FALLBACK_AUTO_MESSAGE;
}

export function publishOssSnapshot(options: PublishOssOptions): PublishOssResult {
  const repoRoot = options.repoRoot ?? process.cwd();
  const remote = (options.remote ?? "public").trim();
  const branch = (options.branch ?? "main").trim();
  const explicitSourceRev = options.sourceRev?.trim() || null;
  const dryRun = Boolean(options.dryRun);

  if (!remote || !branch) {
    throw new Error("Both --remote and --branch must be non-empty.");
  }

  const targetCommitRef = explicitSourceRev
    ? runGit(repoRoot, ["rev-parse", "--verify", `${explicitSourceRev}^{commit}`])
    : "HEAD";

  let message = (options.message ?? "").trim();
  if (!message && options.autoMessage) {
    const rawSubject = runGit(repoRoot, ["log", "-1", "--format=%s", targetCommitRef]);
    message = deriveCleanOssCommitMessage(rawSubject);
  }

  if (!message) {
    throw new Error("Commit message is required (-m \"<release summary>\" or --auto-message).");
  }

  // 1. When publishing implicit HEAD, require a completely clean working tree and index so HEAD^{tree} matches disk.
  // When an explicit --source-rev commit is given (e.g. from pre-push), inspect that commit's git tree directly.
  if (!explicitSourceRev) {
    const dirtyStatus = runGit(repoRoot, ["status", "--porcelain"]);
    if (dirtyStatus.length > 0) {
      throw new Error(
        `Refusing to publish OSS snapshot with uncommitted changes:\n${dirtyStatus}`,
      );
    }
  }

  // 2. Run tracked-file OSS hygiene gate against either disk (implicit HEAD) or exact target commit tree.
  const hygiene = explicitSourceRev
    ? runTreeHygieneCheck(repoRoot, targetCommitRef)
    : runRepoHygieneCheck(repoRoot);
  if (!hygiene.ok) {
    const formatted = hygiene.violations
      .map((v) => `  - ${v.line > 0 ? `${v.file}:${v.line}` : v.file} [${v.category}]: ${v.detail}`)
      .join("\n");
    throw new Error(
      `OSS hygiene check failed with ${hygiene.violations.length} violation(s):\n${formatted}`,
    );
  }

  // 3. Scan commit message itself against OSS hygiene rules.
  const msgViolations = scanFileContentForHygiene("COMMIT_MSG", message);
  if (msgViolations.length > 0) {
    const formatted = msgViolations.map((v) => `[${v.category}] ${v.detail}`).join("; ");
    throw new Error(`Commit message failed OSS hygiene check: ${formatted}`);
  }

  // 4. Require explicit OSS author identity so personal local git user.email never leaks by fallback.
  const authorName =
    options.authorName?.trim() ||
    process.env.OSS_GIT_AUTHOR_NAME?.trim() ||
    readGitConfig(repoRoot, "oss.authorName") ||
    readGitConfig(repoRoot, "user.name");
  const authorEmail =
    options.authorEmail?.trim() ||
    process.env.OSS_GIT_AUTHOR_EMAIL?.trim() ||
    readGitConfig(repoRoot, "oss.authorEmail");

  if (!authorName || !authorEmail) {
    throw new Error(
      "Missing explicit OSS git author email. Configure `git config oss.authorEmail \"<id>+<handle>@users.noreply.github.com\"` (or set OSS_GIT_AUTHOR_EMAIL).",
    );
  }

  const forbiddenAncestor =
    options.forbiddenAncestor?.trim() ||
    process.env.OSS_FORBIDDEN_ANCESTOR?.trim() ||
    readGitConfig(repoRoot, "oss.forbiddenAncestor");

  // 5. Inspect current public remote branch tip (if already initialized).
  const lsRemote = runGit(repoRoot, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
  let parentSha: string | null = null;
  if (lsRemote.length > 0) {
    parentSha = lsRemote.split(/\s+/)[0] ?? null;
    if (!parentSha || !/^[0-9a-f]{40}$/i.test(parentSha)) {
      throw new Error(`Unexpected ls-remote output for ${remote} ${branch}: ${lsRemote}`);
    }
    runGit(repoRoot, ["fetch", "--no-tags", remote, `refs/heads/${branch}`]);
  }

  const headTree = runGit(repoRoot, ["rev-parse", `${targetCommitRef}^{tree}`]);
  if (parentSha) {
    const remoteTree = runGit(repoRoot, ["rev-parse", `${parentSha}^{tree}`]);
    if (remoteTree === headTree) {
      return {
        status: "up-to-date",
        commitSha: parentSha,
        parentSha,
        remote,
        branch,
      };
    }
  }

  // 6. Build parent-isolated commit object directly from targetCommitRef^{tree} (never inheriting private parents).
  const commitTreeArgs = ["commit-tree", headTree];
  if (parentSha) {
    commitTreeArgs.push("-p", parentSha);
  }
  commitTreeArgs.push("-m", message);

  const commitSha = runGit(repoRoot, commitTreeArgs, {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  });

  // 7. Verify strict ancestry isolation before pushing a single byte.
  if (parentSha === null) {
    const count = runGit(repoRoot, ["rev-list", "--count", commitSha]);
    if (count !== "1") {
      throw new Error(`Expected orphan root commit count 1, got ${count}.`);
    }
  } else {
    const deltaCount = runGit(repoRoot, ["rev-list", "--count", `${parentSha}..${commitSha}`]);
    const parents = runGit(repoRoot, ["rev-list", "--parents", "-n", "1", commitSha]).split(/\s+/).slice(1);
    if (deltaCount !== "1" || parents.length !== 1 || parents[0] !== parentSha) {
      throw new Error("Generated OSS commit failed single-parent lineage check.");
    }
  }

  if (forbiddenAncestor && isAncestor(repoRoot, forbiddenAncestor, commitSha)) {
    throw new Error(
      `Refusing to push commit ${commitSha}: forbidden private ancestor ${forbiddenAncestor} is reachable.`,
    );
  }

  if (dryRun) {
    return {
      status: "dry-run",
      commitSha,
      parentSha,
      remote,
      branch,
    };
  }

  runGit(repoRoot, ["push", remote, `${commitSha}:refs/heads/${branch}`]);
  return {
    status: "published",
    commitSha,
    parentSha,
    remote,
    branch,
  };
}

function parseCliArgs(argv: string[]): PublishOssOptions {
  let remote = "public";
  let branch = "main";
  let message = "";
  let autoMessage = false;
  let sourceRev: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--auto-message") {
      autoMessage = true;
    } else if (arg === "-m" || arg === "--message") {
      message = argv[++i] ?? "";
    } else if (arg === "--source-rev") {
      sourceRev = argv[++i] ?? "";
    } else if (arg === "--remote") {
      remote = argv[++i] ?? "";
    } else if (arg === "--branch") {
      branch = argv[++i] ?? "";
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: npm run publish:oss -- [-m "<message>" | --auto-message] [--source-rev <rev>] [--remote public] [--branch main] [--dry-run]`,
      );
    }
  }

  return { remote, branch, message, autoMessage, sourceRev, dryRun };
}

if (typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = publishOssSnapshot(opts);
    if (res.status === "up-to-date") {
      console.log(`OSS remote ${res.remote}/${res.branch} is already up to date (${res.commitSha}).`);
    } else if (res.status === "dry-run") {
      console.log(
        `[dry-run] Prepared clean OSS commit ${res.commitSha} (parent: ${res.parentSha ?? "none"}) for ${res.remote}/${res.branch}.`,
      );
    } else {
      console.log(
        `Published clean OSS commit ${res.commitSha} (parent: ${res.parentSha ?? "root"}) to ${res.remote}/${res.branch}.`,
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
