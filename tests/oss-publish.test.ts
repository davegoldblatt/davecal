import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishOssSnapshot } from "../scripts/publish-oss";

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

    git(tmpDir, ["init", "--bare", publicBare]);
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
      git(publicBare, ["log", "-1", "--format=%an <%ae>"]),
      "OSS Maintainer <1000+maintainer@example.com>",
    );
    assert.equal(git(publicBare, ["log", "-p"]).includes("unapproved-corp.io"), false);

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
