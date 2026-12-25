import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installGitHooks } from "../scripts/install-git-hooks.mjs";
import { scanFileContentForHygiene } from "../scripts/check-oss-hygiene";
import {
  deriveCleanOssCommitMessage,
  publishOssSnapshot,
} from "../scripts/publish-oss";

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("publishOssSnapshot publishes parent-isolated orphan root + incremental snapshots without leaking private history", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "davecal-oss-pub-"));
  try {
    const privateWork = path.join(tmpDir, "private-work");
    const publicBare = path.join(tmpDir, "public-bare.git");

    git(tmpDir, ["init", "--bare", "-b", "main", publicBare]);
    git(tmpDir, ["init", "-b", "main", privateWork]);
    git(privateWork, ["config", "user.name", "Private Dev"]);
    git(privateWork, ["config", "user.email", "private.person" + "@" + "unapproved-corp.io"]);

    // Commit #1 in private history contains sensitive pre-scrub data that must never enter publicBare.
    writeFileSync(
      path.join(privateWork, "app.ts"),
      `export const legacyOwner = "${"secret.person" + "@" + "unapproved-corp.io"}";\n`,
    );
    git(privateWork, ["add", "app.ts"]);
    git(privateWork, ["commit", "-m", "old private commit with PII"]);
    const privateRootSha = git(privateWork, ["rev-parse", "HEAD"]);

    // Commit #2 scrubs the file to clean OSS state.
    writeFileSync(path.join(privateWork, "app.ts"), 'export const owner = "owner@example.com";\n');
    git(privateWork, ["add", "app.ts"]);
    git(privateWork, ["commit", "-m", "scrubbed private commit"]);

    git(privateWork, ["remote", "add", "public", publicBare]);
    git(privateWork, ["config", "oss.authorName", "OSS Maintainer"]);
    git(privateWork, ["config", "oss.authorEmail", "1000+maintainer@example.com"]);
    git(privateWork, ["config", "oss.forbiddenAncestor", privateRootSha]);

    // 1. Initial release to empty public bare repo creates a single orphan root commit.
    const first = publishOssSnapshot({
      repoRoot: privateWork,
      remote: "public",
      branch: "main",
      message: "Initial open-source release",
    });
    assert.equal(first.status, "published");
    assert.equal(first.parentSha, null);
    assert.equal(git(publicBare, ["rev-list", "--all", "--count"]), "1");
    assert.equal(
      git(publicBare, ["log", "main", "-1", "--format=%an <%ae>"]),
      "OSS Maintainer <1000+maintainer@example.com>",
    );
    assert.equal(git(publicBare, ["log", "main", "-p"]).includes("unapproved-corp.io"), false);

    // 2. Re-running with identical tree is an idempotent no-op.
    const noop = publishOssSnapshot({
      repoRoot: privateWork,
      remote: "public",
      branch: "main",
      message: "No-op sync",
    });
    assert.equal(noop.status, "up-to-date");
    assert.equal(noop.commitSha, first.commitSha);

    // 3. Subsequent private commits publish as a 1-parent incremental commit on public/main without private history.
    writeFileSync(path.join(privateWork, "feature.ts"), "export const fast = true;\n");
    git(privateWork, ["add", "feature.ts"]);
    git(privateWork, ["commit", "-m", "private intermediate 1"]);
    writeFileSync(path.join(privateWork, "feature.ts"), "export const fast = 2;\n");
    git(privateWork, ["add", "feature.ts"]);
    git(privateWork, ["commit", "-m", "private intermediate 2"]);

    // Reject commit messages containing internal ticket IDs.
    assert.throws(
      () =>
        publishOssSnapshot({
          repoRoot: privateWork,
          remote: "public",
          branch: "main",
          message: "feat: ship " + "DAV-" + "999",
        }),
      /Commit message failed OSS hygiene check/,
    );

    const second = publishOssSnapshot({
      repoRoot: privateWork,
      remote: "public",
      branch: "main",
      message: "feat: add fast mode",
    });
    assert.equal(second.status, "published");
    assert.equal(second.parentSha, first.commitSha);
    assert.equal(git(publicBare, ["rev-list", "--all", "--count"]), "2");
    assert.throws(() => git(publicBare, ["cat-file", "-e", privateRootSha]));

    // 4. Dirty working tree or hygiene violation in tracked file blocks publishing immediately.
    writeFileSync(
      path.join(privateWork, "feature.ts"),
      `export const bad = "${"leak" + "@" + "unapproved-corp.io"}";\n`,
    );
    assert.throws(
      () =>
        publishOssSnapshot({
          repoRoot: privateWork,
          remote: "public",
          branch: "main",
          message: "should fail dirty",
        }),
      /uncommitted changes/,
    );
    git(privateWork, ["add", "feature.ts"]);
    git(privateWork, ["commit", "-m", "bad hygiene commit"]);
    assert.throws(
      () =>
        publishOssSnapshot({
          repoRoot: privateWork,
          remote: "public",
          branch: "main",
          message: "should fail hygiene",
        }),
      /OSS hygiene check failed/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("deriveCleanOssCommitMessage preserves clean subjects and scrubs internal ticket/model tokens", () => {
  assert.equal(
    deriveCleanOssCommitMessage("feat(ui): make Quick Create time badge clickable"),
    "feat(ui): make Quick Create time badge clickable",
  );
  const ticketToken = "DAV-" + "560";
  const modelToken = "ast" + "ra";
  assert.equal(
    deriveCleanOssCommitMessage(`feat(ui): ${ticketToken} support 15m time stepping (${ticketToken})`),
    "feat(ui): support 15m time stepping",
  );
  assert.equal(
    deriveCleanOssCommitMessage(`fix: address ${modelToken} review feedback on time badge`),
    "fix: address review feedback on time badge",
  );
  assert.equal(
    deriveCleanOssCommitMessage(`${ticketToken}`),
    "chore: sync open-source snapshot",
  );
});

test("scanFileContentForHygiene blocks signing/OAuth artifacts, private repo URL suffixes, and unapproved bundle IDs", () => {
  const handle = ["dave", "goldblatt"].join("");

  for (const forbiddenPath of [
    "certs/dist.p12",
    "certs/AuthKey_123.p8",
    "mobile/profile.mobileprovision",
    "build/app.ipa",
    "certs/apple.cer",
    "electron/bundled-oauth.json",
    "mobile/bundled-oauth.json",
  ]) {
    const res = scanFileContentForHygiene(forbiddenPath, "binary-placeholder");
    assert.equal(
      res.some((v) => v.category === "forbidden-signing-or-oauth-artifact"),
      true,
      `Expected ${forbiddenPath} to be rejected as forbidden-signing-or-oauth-artifact`,
    );
  }

  // Exact public OSS URL passes, while suffix variants or same-line private URLs are rejected.
  assert.deepEqual(
    scanFileContentForHygiene("docs/setup.md", `Repo: https://github.com/${handle}/davecal`),
    [],
  );
  for (const badLine of [
    `Repo: https://github.com/${handle}/davecal-mirror`,
    `Repo: https://github.com/${handle}/davecal.mirror`,
    `Repo: https://github.com/${handle}/davecal.git-backup`,
    `Public https://github.com/${handle}/davecal and https://github.com/${handle}/davecal-mirror`,
  ]) {
    const violations = scanFileContentForHygiene("docs/setup.md", badLine);
    assert.equal(
      violations.some((v) => v.category === "personal-identifier"),
      true,
      `Expected personal-identifier violation for: ${badLine}`,
    );
  }

  // mobile/app.config.ts is allowlisted ONLY for the exact bundle identifier, not private URLs.
  assert.deepEqual(
    scanFileContentForHygiene(
      "mobile/app.config.ts",
      `bundleIdentifier: "com.${handle}.davecal.ios"`,
    ),
    [],
  );
  assert.equal(
    scanFileContentForHygiene(
      "mobile/app.config.ts",
      `// https://github.com/${handle}/davecal-mirror`,
    ).some((v) => v.category === "personal-identifier"),
    true,
  );
  assert.equal(
    scanFileContentForHygiene("mobile/App.tsx", `const id = "com.${handle}.davecal.ios";`).some(
      (v) => v.category === "personal-identifier",
    ),
    true,
  );
});

test("pre-push hook auto-publishes clean OSS snapshot on git push origin main while blocking direct private history pushes to public", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "davecal-pre-push-auto-"));
  try {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const originBare = path.join(tmpDir, "origin-private.git");
    const publicBare = path.join(tmpDir, "public-oss.git");
    const workRepo = path.join(tmpDir, "work");

    git(tmpDir, ["init", "--bare", "-b", "main", originBare]);
    git(tmpDir, ["init", "--bare", "-b", "main", publicBare]);
    git(tmpDir, ["init", "-b", "main", workRepo]);
    git(workRepo, ["config", "user.name", "Private Dev"]);
    git(workRepo, ["config", "user.email", "private.dev@example.com"]);

    // Copy real scripts + symlink node_modules so the real pre-push hook runs end-to-end under git push.
    execFileSync("cp", ["-R", path.join(repoRoot, "scripts"), path.join(workRepo, "scripts")]);
    execFileSync("ln", ["-s", path.join(repoRoot, "node_modules"), path.join(workRepo, "node_modules")]);
    writeFileSync(path.join(workRepo, ".gitignore"), "node_modules\n");

    // Commit #1 contains legacy private data (becomes forbiddenAncestor).
    writeFileSync(
      path.join(workRepo, "calendar.ts"),
      `export const legacy = "${"secret" + "@" + "unapproved-corp.io"}";\n`,
    );
    git(workRepo, ["add", ".gitignore", "calendar.ts", "scripts"]);
    git(workRepo, ["commit", "-m", "legacy private commit"]);
    const forbiddenSha = git(workRepo, ["rev-parse", "HEAD"]);

    // Commit #2 scrubs the file to clean OSS state.
    writeFileSync(path.join(workRepo, "calendar.ts"), 'export const clean = "ok@example.com";\n');
    git(workRepo, ["add", "calendar.ts"]);
    git(workRepo, ["commit", "-m", "feat(ui): clean initial calendar view"]);

    git(workRepo, ["remote", "add", "origin", originBare]);
    git(workRepo, ["remote", "add", "public", publicBare]);
    git(workRepo, ["config", "oss.authorName", "OSS Maintainer"]);
    git(workRepo, ["config", "oss.authorEmail", "1000+maintainer@example.com"]);
    git(workRepo, ["config", "oss.forbiddenAncestor", forbiddenSha]);

    const hookInstall = installGitHooks(workRepo);
    assert.equal(hookInstall.installed, true);

    // Leave an untracked scratch file in working tree: --source-rev must inspect committed git tree and still succeed.
    writeFileSync(path.join(workRepo, "local-scratch.txt"), "untracked local note\n");

    // 1. Pushing main to origin automatically publishes parent-isolated snapshot to public/main!
    git(workRepo, ["push", "origin", "main"]);
    assert.equal(git(originBare, ["rev-list", "main", "--count"]), "2");
    assert.equal(git(publicBare, ["rev-list", "main", "--count"]), "1");
    assert.equal(
      git(publicBare, ["log", "main", "-1", "--format=%s"]),
      "feat(ui): clean initial calendar view",
    );
    assert.equal(
      git(publicBare, ["rev-parse", "main^{tree}"]),
      git(originBare, ["rev-parse", "main^{tree}"]),
    );
    assert.throws(() => git(publicBare, ["cat-file", "-e", forbiddenSha]));

    // 2. Pushing a non-main feature branch to origin does NOT publish to public/main.
    git(workRepo, ["checkout", "-b", "feat/wip"]);
    writeFileSync(path.join(workRepo, "wip.ts"), "export const wip = 1;\n");
    git(workRepo, ["add", "wip.ts"]);
    git(workRepo, ["commit", "-m", "wip branch commit"]);
    git(workRepo, ["push", "origin", "feat/wip"]);
    assert.equal(git(publicBare, ["rev-list", "main", "--count"]), "1");

    // 3. Attempting to push private history directly to public remote is still blocked by pre-push.
    git(workRepo, ["checkout", "main"]);
    assert.throws(
      () => git(workRepo, ["push", "--force", "public", "main"]),
      /Refusing to push/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
