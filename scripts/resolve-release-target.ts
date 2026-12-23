import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_RELEASE_ASSETS = [
  "davecal-arm64.dmg",
  "davecal-arm64.zip",
  "SHA256SUMS.txt",
] as const;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

export interface ExistingGitTagRef {
  tag: string;
  commitSha: string;
}

export interface ExistingGitHubRelease {
  tag: string;
  draft: boolean;
  prerelease: boolean;
  assets: string[];
}

export interface ReleaseDecisionInput {
  eventName: string;
  ref: string;
  headSha: string;
  packageVersion: string;
  dispatchPublishRelease?: boolean;
  existingTags: readonly ExistingGitTagRef[];
  existingReleases: readonly ExistingGitHubRelease[];
}

export interface ReleaseDecision {
  shouldBuild: boolean;
  shouldRelease: boolean;
  version: string;
  tag: string | null;
  createTagRef: boolean;
  reason: string;
}

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseStrictSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/, "");
  const match = STRICT_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function formatSemver(v: ParsedSemver): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

export function isReleaseAssetSetComplete(assetNames: readonly string[]): boolean {
  const present = new Set(assetNames);
  return REQUIRED_RELEASE_ASSETS.every((req) => present.has(req));
}

function classifyReleaseForTag(
  tag: string,
  releases: readonly ExistingGitHubRelease[],
): "absent" | "draft" | "incomplete" | "complete" {
  const matches = releases.filter((r) => r.tag === tag);
  if (matches.length === 0) return "absent";
  if (matches.some((r) => r.draft)) return "draft";
  const primary = matches[0]!;
  return isReleaseAssetSetComplete(primary.assets) ? "complete" : "incomplete";
}

export function decideNextReleaseTarget(input: ReleaseDecisionInput): ReleaseDecision {
  const pkgSemver = parseStrictSemver(input.packageVersion);
  if (!pkgSemver) {
    throw new Error(
      `package.json version "${input.packageVersion}" must be strict MAJOR.MINOR.PATCH semver.`,
    );
  }
  const normalizedPkgVersion = formatSemver(pkgSemver);
  const headSha = input.headSha.trim();
  if (!/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error(`Invalid 40-char commit SHA: "${input.headSha}"`);
  }

  // 1. Explicit v* tag push.
  if (input.ref.startsWith("refs/tags/v")) {
    const tag = input.ref.slice("refs/tags/".length);
    const tagSemver = parseStrictSemver(tag);
    if (!tagSemver || `v${formatSemver(tagSemver)}` !== tag) {
      throw new Error(`Tag "${tag}" must be strict vMAJOR.MINOR.PATCH semver.`);
    }

    const releaseState = classifyReleaseForTag(tag, input.existingReleases);
    const matchingTagRef = input.existingTags.find((t) => t.tag === tag);
    if (
      releaseState === "complete" &&
      (!matchingTagRef || matchingTagRef.commitSha.toLowerCase() === headSha.toLowerCase())
    ) {
      return {
        shouldBuild: false,
        shouldRelease: false,
        version: formatSemver(tagSemver),
        tag,
        createTagRef: false,
        reason: `Release ${tag} is already published and complete for ${headSha.slice(0, 7)}.`,
      };
    }

    const expectedTag = `v${normalizedPkgVersion}`;
    if (tag !== expectedTag) {
      throw new Error(
        `Tag ${tag} does not match package.json version (${expectedTag}).`,
      );
    }

    if (releaseState === "draft" || releaseState === "incomplete") {
      throw new Error(
        `Release ${tag} already exists in state "${releaseState}". Repair manually or push a new commit to main.`,
      );
    }

    return {
      shouldBuild: true,
      shouldRelease: true,
      version: normalizedPkgVersion,
      tag,
      createTagRef: false,
      reason: `Publishing explicit tag release ${tag}.`,
    };
  }

  // 2. Manual dry-run workflow_dispatch (build & verify DMG without publishing a GitHub Release).
  if (input.eventName === "workflow_dispatch" && input.dispatchPublishRelease === false) {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      reason: "Manual workflow_dispatch dry-run verification build (publish_release=false).",
    };
  }

  // 3. Automatic release on push to main (or workflow_dispatch on main with publish_release=true).
  if (input.ref !== "refs/heads/main") {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      reason: `Non-main ref ${input.ref}: running verification build only.`,
    };
  }

  // Check all existing semver tags + releases.
  const allVersions: ParsedSemver[] = [];
  const usedTags = new Set<string>();

  for (const t of input.existingTags) {
    const parsed = parseStrictSemver(t.tag);
    if (parsed && `v${formatSemver(parsed)}` === t.tag) {
      allVersions.push(parsed);
      usedTags.add(t.tag);
    }
  }
  for (const r of input.existingReleases) {
    const parsed = parseStrictSemver(r.tag);
    if (parsed && `v${formatSemver(parsed)}` === r.tag) {
      allVersions.push(parsed);
      usedTags.add(r.tag);
    }
  }

  let maxExisting: ParsedSemver | null = null;
  for (const candidate of allVersions) {
    if (!maxExisting || compareSemver(candidate, maxExisting) > 0) {
      maxExisting = candidate;
    }
  }

  // Check if headSha ALREADY has a tag pointing to it.
  const tagsAtHead = input.existingTags
    .filter((t) => t.commitSha.toLowerCase() === headSha.toLowerCase())
    .map((t) => ({ tag: t.tag, semver: parseStrictSemver(t.tag) }))
    .filter((x): x is { tag: string; semver: ParsedSemver } =>
      Boolean(x.semver && `v${formatSemver(x.semver)}` === x.tag),
    )
    .sort((a, b) => compareSemver(b.semver, a.semver));

  for (const headTag of tagsAtHead) {
    const state = classifyReleaseForTag(headTag.tag, input.existingReleases);
    if (state === "complete") {
      return {
        shouldBuild: false,
        shouldRelease: false,
        version: formatSemver(headTag.semver),
        tag: headTag.tag,
        createTagRef: false,
        reason: `HEAD ${headSha.slice(0, 7)} is already published as complete release ${headTag.tag}.`,
      };
    }
    if (state === "absent" && (!maxExisting || compareSemver(headTag.semver, maxExisting) >= 0)) {
      // Recover cleanly if a previous attempt created the tag ref at HEAD before release upload completed.
      return {
        shouldBuild: true,
        shouldRelease: true,
        version: formatSemver(headTag.semver),
        tag: headTag.tag,
        createTagRef: false,
        reason: `Completing unpublished release for existing tag ${headTag.tag} at ${headSha.slice(0, 7)}.`,
      };
    }
  }

  // Compute next unused semver version:
  // - Use package.json version when unused and strictly newer than all existing releases/tags.
  // - Otherwise auto-increment patch from max(package.json, maxExisting) so every push to main ships a fresh release.
  const pkgTag = `v${normalizedPkgVersion}`;
  let chosen: ParsedSemver;
  if (!usedTags.has(pkgTag) && (!maxExisting || compareSemver(pkgSemver, maxExisting) > 0)) {
    chosen = pkgSemver;
  } else {
    const base =
      !maxExisting || compareSemver(pkgSemver, maxExisting) >= 0 ? pkgSemver : maxExisting;
    chosen = {
      major: base.major,
      minor: base.minor,
      patch: base.patch + 1,
    };
    while (usedTags.has(`v${formatSemver(chosen)}`)) {
      chosen = { ...chosen, patch: chosen.patch + 1 };
    }
  }

  const nextVersion = formatSemver(chosen);
  const nextTag = `v${nextVersion}`;
  return {
    shouldBuild: true,
    shouldRelease: true,
    version: nextVersion,
    tag: nextTag,
    createTagRef: true,
    reason: `Auto-releasing main (${headSha.slice(0, 7)}) as ${nextTag}.`,
  };
}

function ghApiJson<T>(args: string[]): T {
  const raw = execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(raw) as T;
}

interface RawMatchingRef {
  ref?: string;
  object?: {
    sha?: string;
    type?: string;
  };
}

interface RawRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Array<{ name?: string }>;
}

export function parseGitHubRepoSlugFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const httpsMatch = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (httpsMatch) return httpsMatch[1]!;
  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(
    trimmed,
  );
  if (sshMatch) return sshMatch[1]!;
  const sshUrlMatch = /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (sshUrlMatch) return sshUrlMatch[1]!;
  return null;
}

export function fetchGitHubReleaseContext(repo: string): {
  existingTags: ExistingGitTagRef[];
  existingReleases: ExistingGitHubRelease[];
} {
  let rawRefPages: RawMatchingRef[][] = [];
  try {
    rawRefPages = ghApiJson<RawMatchingRef[][]>([
      "--paginate",
      "--slurp",
      `repos/${repo}/git/matching-refs/tags/v`,
    ]);
  } catch {
    rawRefPages = [];
  }

  const existingTags: ExistingGitTagRef[] = [];
  for (const entry of rawRefPages.flat()) {
    const ref = entry?.ref ?? "";
    if (!ref.startsWith("refs/tags/v")) continue;
    const tag = ref.slice("refs/tags/".length);
    const objSha = entry.object?.sha ?? "";
    const objType = entry.object?.type ?? "";
    if (!objSha) continue;

    let commitSha = objSha;
    if (objType === "tag") {
      const tagObj = ghApiJson<{ object?: { sha?: string } }>([
        `repos/${repo}/git/tags/${objSha}`,
      ]);
      if (tagObj.object?.sha) {
        commitSha = tagObj.object.sha;
      }
    }
    existingTags.push({ tag, commitSha });
  }

  const rawReleasePages = ghApiJson<RawRelease[][]>([
    "--paginate",
    "--slurp",
    `repos/${repo}/releases`,
  ]);
  const existingReleases: ExistingGitHubRelease[] = rawReleasePages
    .flat()
    .filter((r): r is RawRelease & { tag_name: string } => typeof r?.tag_name === "string")
    .map((r) => ({
      tag: r.tag_name,
      draft: Boolean(r.draft),
      prerelease: Boolean(r.prerelease),
      assets: (r.assets ?? [])
        .map((a) => a?.name)
        .filter((name): name is string => typeof name === "string"),
    }));

  return { existingTags, existingReleases };
}

function writeGitHubOutputs(outputPath: string, decision: ReleaseDecision): void {
  const lines = [
    `should_build=${decision.shouldBuild ? "true" : "false"}`,
    `should_release=${decision.shouldRelease ? "true" : "false"}`,
    `release_version=${decision.version}`,
    `release_tag=${decision.tag ?? ""}`,
    `create_tag_ref=${decision.createTagRef ? "true" : "false"}`,
  ];
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  try {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"),
    ) as { version?: string };
    const repo = process.env.GH_REPO?.trim() || process.env.GITHUB_REPOSITORY?.trim() || "";
    const eventName = process.env.GITHUB_EVENT_NAME?.trim() || "push";
    const ref = process.env.GITHUB_REF?.trim() || "refs/heads/main";
    const headSha = process.env.GITHUB_SHA?.trim() || "";
    const rawDispatchPublish = process.env.DISPATCH_PUBLISH_RELEASE?.trim();
    const dispatchPublishRelease =
      rawDispatchPublish === undefined || rawDispatchPublish === ""
        ? true
        : rawDispatchPublish !== "false";

    if (!repo) {
      throw new Error("GH_REPO (or GITHUB_REPOSITORY) environment variable is required.");
    }

    const { existingTags, existingReleases } = fetchGitHubReleaseContext(repo);
    const decision = decideNextReleaseTarget({
      eventName,
      ref,
      headSha,
      packageVersion: pkgJson.version ?? "",
      dispatchPublishRelease,
      existingTags,
      existingReleases,
    });

    console.log(
      `[resolve-release-target] ${decision.reason} (shouldBuild=${decision.shouldBuild}, shouldRelease=${decision.shouldRelease}, version=${decision.version}, tag=${decision.tag ?? "none"}, createTagRef=${decision.createTagRef})`,
    );

    const ghOutput = process.env.GITHUB_OUTPUT?.trim();
    if (ghOutput) {
      writeGitHubOutputs(ghOutput, decision);
    }
  } catch (err) {
    console.error(
      "Failed resolving release target:",
      err instanceof Error ? err.message : String(err),
    );
    process.exit(1);
  }
}
