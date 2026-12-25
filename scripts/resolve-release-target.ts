import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CANONICAL_PUBLIC_RELEASE_REPO_URL = "https://github.com/davegoldblatt/davecal";

export const REQUIRED_BINARY_RELEASE_ASSETS = [
  "davecal-arm64.dmg",
  "davecal-arm64.zip",
  "davecal-ios-simulator-arm64.tar.gz",
  "davecal-ios-unsigned.ipa",
] as const;

export const REQUIRED_RELEASE_ASSETS = [
  ...REQUIRED_BINARY_RELEASE_ASSETS,
  "SHA256SUMS.txt",
] as const;

export const LEGACY_MACOS_RELEASE_ASSETS = [
  "davecal-arm64.dmg",
  "davecal-arm64.zip",
  "SHA256SUMS.txt",
] as const;

export const WORKFLOW_DRAFT_MARKER_PREFIX = "<!-- davecal-release-pipeline:sha=";

export function formatWorkflowDraftMarker(commitSha: string): string {
  return `${WORKFLOW_DRAFT_MARKER_PREFIX}${commitSha.trim().toLowerCase()} -->`;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

const UNIFIED_IOS_CUTOVER_SEMVER: ParsedSemver = {
  major: 0,
  minor: 5,
  patch: 0,
};

export interface ExistingGitTagRef {
  tag: string;
  commitSha: string;
}

export interface ExistingGitHubRelease {
  tag: string;
  draft: boolean;
  prerelease: boolean;
  targetCommitish?: string;
  body?: string;
  assets: string[];
}

export interface ReleaseDecisionInput {
  eventName: string;
  ref: string;
  headSha: string;
  packageVersion: string;
  dispatchPublishRelease?: boolean;
  isPublicReleaseRepo?: boolean;
  mainBranchHeadSha?: string | null;
  existingTags: readonly ExistingGitTagRef[];
  existingReleases: readonly ExistingGitHubRelease[];
}

export interface ReleaseDecision {
  shouldBuild: boolean;
  shouldRelease: boolean;
  version: string;
  tag: string | null;
  createTagRef: boolean;
  resumeDraft: boolean;
  reason: string;
}

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX_SHA40_RE = /^[0-9a-f]{40}$/i;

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

export function requiredAssetsForTag(tag?: string | null): readonly string[] {
  if (tag) {
    const parsed = parseStrictSemver(tag);
    if (parsed && compareSemver(parsed, UNIFIED_IOS_CUTOVER_SEMVER) < 0) {
      return LEGACY_MACOS_RELEASE_ASSETS;
    }
  }
  return REQUIRED_RELEASE_ASSETS;
}

export function isReleaseAssetSetComplete(
  assetNames: readonly string[],
  tag?: string | null,
): boolean {
  const present = new Set(assetNames);
  const required = requiredAssetsForTag(tag);
  return required.every((req) => present.has(req));
}

export function shouldMarkReleaseAsLatest(
  tag: string,
  existingReleases: readonly ExistingGitHubRelease[],
): boolean {
  const candidate = parseStrictSemver(tag);
  if (!candidate) {
    return false;
  }
  for (const rel of existingReleases) {
    if (rel.draft || rel.prerelease) {
      continue;
    }
    const parsed = parseStrictSemver(rel.tag);
    if (parsed && `v${formatSemver(parsed)}` === rel.tag) {
      if (compareSemver(parsed, candidate) > 0) {
        return false;
      }
    }
  }
  return true;
}

function classifyReleaseForTag(
  tag: string,
  releases: readonly ExistingGitHubRelease[],
): "absent" | "draft" | "incomplete" | "complete" {
  const matches = releases.filter((r) => r.tag === tag);
  if (matches.length === 0) return "absent";
  const nonDraft = matches.find((r) => !r.draft);
  if (nonDraft) {
    return isReleaseAssetSetComplete(nonDraft.assets, tag) ? "complete" : "incomplete";
  }
  return "draft";
}

export function validateWorkflowOwnedDraft(
  draft: ExistingGitHubRelease,
  expectedSha: string,
): { ok: true } | { ok: false; reason: string } {
  const normSha = expectedSha.trim().toLowerCase();
  if (!HEX_SHA40_RE.test(normSha)) {
    return { ok: false, reason: `Invalid expected commit SHA "${expectedSha}".` };
  }
  if (!draft.draft) {
    return { ok: false, reason: `Release ${draft.tag} is not a draft.` };
  }
  if (draft.prerelease) {
    return {
      ok: false,
      reason: `Draft release ${draft.tag} is marked as prerelease and is not owned by the release workflow.`,
    };
  }
  if (
    draft.targetCommitish &&
    HEX_SHA40_RE.test(draft.targetCommitish) &&
    draft.targetCommitish.toLowerCase() !== normSha
  ) {
    return {
      ok: false,
      reason: `Draft release ${draft.tag} targets ${draft.targetCommitish}, expected ${normSha}.`,
    };
  }
  const expectedMarker = formatWorkflowDraftMarker(normSha);
  const body = draft.body ?? "";
  if (!body.toLowerCase().includes(expectedMarker)) {
    return {
      ok: false,
      reason: `Draft release ${draft.tag} is missing workflow ownership marker for ${normSha.slice(0, 7)}; refusing to mutate operator-created draft.`,
    };
  }
  const allowedAssets = new Set<string>(REQUIRED_RELEASE_ASSETS);
  const unexpectedAssets = draft.assets.filter((name) => !allowedAssets.has(name));
  if (unexpectedAssets.length > 0) {
    return {
      ok: false,
      reason: `Draft release ${draft.tag} contains unexpected non-workflow asset(s): ${unexpectedAssets.join(", ")}.`,
    };
  }
  return { ok: true };
}

function assertDraftsCompatibleWithHead(
  tag: string,
  headSha: string,
  releases: readonly ExistingGitHubRelease[],
): void {
  const drafts = releases.filter((r) => r.tag === tag && r.draft);
  if (drafts.length > 1) {
    throw new Error(
      `Multiple draft releases exist for ${tag} (${drafts.length}); delete duplicate drafts manually.`,
    );
  }
  const draft = drafts[0];
  if (!draft) {
    throw new Error(`Expected draft release ${tag} was not found.`);
  }
  const check = validateWorkflowOwnedDraft(draft, headSha);
  if (!check.ok) {
    throw new Error(check.reason);
  }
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
  if (!HEX_SHA40_RE.test(headSha)) {
    throw new Error(`Invalid 40-char commit SHA: "${input.headSha}"`);
  }

  // 1. Explicit dry-run disablement (build & verify artifacts without publishing a GitHub Release).
  if (input.dispatchPublishRelease === false) {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      resumeDraft: false,
      reason: "Dry-run verification build (publish_release=false).",
    };
  }

  // 2. Fail-closed non-public repository guard: run verification builds without cutting tags or GitHub Releases.
  if (input.isPublicReleaseRepo === false) {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      resumeDraft: false,
      reason: "Non-public repository verification build (release publishing disabled).",
    };
  }

  // 3. Explicit v* tag push.
  if (input.ref.startsWith("refs/tags/v")) {
    const tag = input.ref.slice("refs/tags/".length);
    const tagSemver = parseStrictSemver(tag);
    if (!tagSemver || `v${formatSemver(tagSemver)}` !== tag) {
      throw new Error(`Tag "${tag}" must be strict vMAJOR.MINOR.PATCH semver.`);
    }

    const matchingTagRef = input.existingTags.find((t) => t.tag === tag);
    if (
      matchingTagRef &&
      matchingTagRef.commitSha.toLowerCase() !== headSha.toLowerCase()
    ) {
      throw new Error(
        `Tag ${tag} points to ${matchingTagRef.commitSha}, expected HEAD ${headSha}.`,
      );
    }

    const releaseState = classifyReleaseForTag(tag, input.existingReleases);
    if (releaseState === "complete") {
      return {
        shouldBuild: false,
        shouldRelease: false,
        version: formatSemver(tagSemver),
        tag,
        createTagRef: false,
        resumeDraft: false,
        reason: `Release ${tag} is already published and complete for ${headSha.slice(0, 7)}.`,
      };
    }

    if (releaseState === "incomplete") {
      throw new Error(
        `Published release ${tag} is incomplete. Repair manually or push a new commit to main.`,
      );
    }

    if (releaseState === "draft") {
      if (compareSemver(tagSemver, pkgSemver) < 0) {
        throw new Error(
          `Draft tag ${tag} is older than package.json version (v${normalizedPkgVersion}).`,
        );
      }
      assertDraftsCompatibleWithHead(tag, headSha, input.existingReleases);
      return {
        shouldBuild: true,
        shouldRelease: true,
        version: formatSemver(tagSemver),
        tag,
        createTagRef: false,
        resumeDraft: true,
        reason: `Resuming draft release ${tag} for ${headSha.slice(0, 7)}.`,
      };
    }

    const expectedTag = `v${normalizedPkgVersion}`;
    if (tag !== expectedTag) {
      throw new Error(
        `Tag ${tag} does not match package.json version (${expectedTag}).`,
      );
    }

    return {
      shouldBuild: true,
      shouldRelease: true,
      version: normalizedPkgVersion,
      tag,
      createTagRef: false,
      resumeDraft: false,
      reason: `Publishing explicit tag release ${tag}.`,
    };
  }

  // 4. Automatic release on push to main (or workflow_dispatch on main with publish_release=true).
  if (input.ref !== "refs/heads/main") {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      resumeDraft: false,
      reason: `Non-main ref ${input.ref}: running verification build only.`,
    };
  }

  // Collect all existing semver tags + releases.
  const allVersions: ParsedSemver[] = [];
  const usedTags = new Set<string>();
  const tagByName = new Map<string, ExistingGitTagRef>();

  for (const t of input.existingTags) {
    tagByName.set(t.tag, t);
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

  // 4a. Check if headSha ALREADY has an existing semver tag pointing to it.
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
        resumeDraft: false,
        reason: `HEAD ${headSha.slice(0, 7)} is already published as complete release ${headTag.tag}.`,
      };
    }
    if (state === "draft") {
      assertDraftsCompatibleWithHead(headTag.tag, headSha, input.existingReleases);
      return {
        shouldBuild: true,
        shouldRelease: true,
        version: formatSemver(headTag.semver),
        tag: headTag.tag,
        createTagRef: false,
        resumeDraft: true,
        reason: `Resuming draft release ${headTag.tag} at ${headSha.slice(0, 7)}.`,
      };
    }
    if (state === "absent") {
      return {
        shouldBuild: true,
        shouldRelease: true,
        version: formatSemver(headTag.semver),
        tag: headTag.tag,
        createTagRef: false,
        resumeDraft: false,
        reason: `Completing unpublished release for existing tag ${headTag.tag} at ${headSha.slice(0, 7)}.`,
      };
    }
    if (state === "incomplete") {
      throw new Error(
        `Published release ${headTag.tag} at ${headSha.slice(0, 7)} is incomplete. Repair manually instead of bumping to a new version.`,
      );
    }
  }

  // 4b. Check if an untagged workflow-owned draft release is already anchored to headSha.
  const expectedDraftMarker = formatWorkflowDraftMarker(headSha);
  const draftsAnchoredAtHead = input.existingReleases
    .filter(
      (r) =>
        r.draft &&
        ((Boolean(r.targetCommitish) &&
          r.targetCommitish!.toLowerCase() === headSha.toLowerCase()) ||
          Boolean(r.body && r.body.toLowerCase().includes(expectedDraftMarker))),
    )
    .map((r) => ({ release: r, semver: parseStrictSemver(r.tag) }))
    .filter((x): x is { release: ExistingGitHubRelease; semver: ParsedSemver } =>
      Boolean(x.semver && `v${formatSemver(x.semver)}` === x.release.tag),
    )
    .sort((a, b) => compareSemver(b.semver, a.semver));

  for (const anchored of draftsAnchoredAtHead) {
    const existingTag = tagByName.get(anchored.release.tag);
    if (existingTag && existingTag.commitSha.toLowerCase() !== headSha.toLowerCase()) {
      throw new Error(
        `Draft release ${anchored.release.tag} targets ${headSha}, but git tag ${anchored.release.tag} points to ${existingTag.commitSha}.`,
      );
    }
    assertDraftsCompatibleWithHead(
      anchored.release.tag,
      headSha,
      input.existingReleases,
    );
    return {
      shouldBuild: true,
      shouldRelease: true,
      version: formatSemver(anchored.semver),
      tag: anchored.release.tag,
      createTagRef: !existingTag,
      resumeDraft: true,
      reason: `Resuming draft release ${anchored.release.tag} anchored at ${headSha.slice(0, 7)}.`,
    };
  }

  // 4c. Guard against rerunning an older untagged main commit after main has already advanced:
  // never allocate a brand-new higher semver version for a stale commit behind main's current tip.
  const mainTip = input.mainBranchHeadSha?.trim() || null;
  if (
    mainTip &&
    HEX_SHA40_RE.test(mainTip) &&
    mainTip.toLowerCase() !== headSha.toLowerCase()
  ) {
    return {
      shouldBuild: true,
      shouldRelease: false,
      version: normalizedPkgVersion,
      tag: null,
      createTagRef: false,
      resumeDraft: false,
      reason: `Commit ${headSha.slice(0, 7)} is behind current main tip ${mainTip.slice(0, 7)}; running verification build without allocating a new release version.`,
    };
  }

  // 4d. Allocate next unused monotonic semver version:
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
    resumeDraft: false,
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
  target_commitish?: string;
  body?: string | null;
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
  mainBranchHeadSha: string | null;
} {
  // Never swallow errors from matching-refs: GitHub returns HTTP 200 [] when no v* tags exist,
  // whereas 401/403/5xx must fail closed rather than silently pretending no tags exist.
  const rawRefPages = ghApiJson<RawMatchingRef[][]>([
    "--paginate",
    "--slurp",
    `repos/${repo}/git/matching-refs/tags/v`,
  ]);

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
      ...(typeof r.target_commitish === "string"
        ? { targetCommitish: r.target_commitish }
        : {}),
      ...(typeof r.body === "string" ? { body: r.body } : {}),
      assets: (r.assets ?? [])
        .map((a) => a?.name)
        .filter((name): name is string => typeof name === "string"),
    }));

  const mainRef = ghApiJson<{ object?: { sha?: string } }>([
    `repos/${repo}/git/ref/heads/main`,
  ]);
  const mainBranchHeadSha =
    typeof mainRef.object?.sha === "string" && HEX_SHA40_RE.test(mainRef.object.sha)
      ? mainRef.object.sha
      : null;

  return { existingTags, existingReleases, mainBranchHeadSha };
}

function writeGitHubOutputs(
  outputPath: string,
  decision: ReleaseDecision,
  makeLatest: boolean,
): void {
  const lines = [
    `should_build=${decision.shouldBuild ? "true" : "false"}`,
    `should_release=${decision.shouldRelease ? "true" : "false"}`,
    `release_version=${decision.version}`,
    `release_tag=${decision.tag ?? ""}`,
    `create_tag_ref=${decision.createTagRef ? "true" : "false"}`,
    `resume_draft=${decision.resumeDraft ? "true" : "false"}`,
    `make_latest=${makeLatest ? "true" : "false"}`,
  ];
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

export function isCanonicalPublicReleaseRepoUrl(repoUrl: string): boolean {
  return repoUrl.trim().replace(/\/+$/, "").toLowerCase() === CANONICAL_PUBLIC_RELEASE_REPO_URL;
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
    const serverUrl = (process.env.GITHUB_SERVER_URL?.trim() || "https://github.com").replace(
      /\/+$/,
      "",
    );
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

    const isPublicReleaseRepo = isCanonicalPublicReleaseRepoUrl(`${serverUrl}/${repo}`);
    const isDryRunDispatch = !dispatchPublishRelease;
    const { existingTags, existingReleases, mainBranchHeadSha } =
      isPublicReleaseRepo && !isDryRunDispatch
        ? fetchGitHubReleaseContext(repo)
        : { existingTags: [], existingReleases: [], mainBranchHeadSha: null };

    const decision = decideNextReleaseTarget({
      eventName,
      ref,
      headSha,
      packageVersion: pkgJson.version ?? "",
      dispatchPublishRelease,
      isPublicReleaseRepo,
      mainBranchHeadSha,
      existingTags,
      existingReleases,
    });
    const makeLatest =
      decision.shouldRelease && decision.tag
        ? shouldMarkReleaseAsLatest(decision.tag, existingReleases)
        : false;

    console.log(
      `[resolve-release-target] ${decision.reason} (shouldBuild=${decision.shouldBuild}, shouldRelease=${decision.shouldRelease}, version=${decision.version}, tag=${decision.tag ?? "none"}, createTagRef=${decision.createTagRef}, resumeDraft=${decision.resumeDraft}, makeLatest=${makeLatest})`,
    );

    const ghOutput = process.env.GITHUB_OUTPUT?.trim();
    if (ghOutput) {
      writeGitHubOutputs(ghOutput, decision, makeLatest);
    }
  } catch (err) {
    console.error(
      "Failed resolving release target:",
      err instanceof Error ? err.message : String(err),
    );
    process.exit(1);
  }
}
