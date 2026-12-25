import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface HygieneViolation {
  file: string;
  line: number;
  category: string;
  detail: string;
}

const BUNDLE_ID_ALLOWED_FILES = new Set([
  "README.md",
  "electron/credentials.ts",
  "mobile/app.config.ts",
  "scripts/build-ios-artifacts.ts",
  "scripts/build-mac-app.ts",
  "scripts/check-oss-hygiene.ts",
  "src/server/vault/keychain.ts",
  "tests/desktop-build.test.ts",
  "tests/vault-cli.test.ts",
]);

const FORBIDDEN_TRACKED_ARTIFACT_RE =
  /(?:^|\/)bundled-oauth\.json$|\.(?:p12|p8|mobileprovision|ipa|cer)$/i;

const APPROVED_BUNDLE_ID_RE =
  /\bcom\.davegoldblatt\.davecal(?:\.ios)?\b(?![-A-Za-z0-9_.])/gi;

const APPROVED_PUBLIC_REPO_URL_RE =
  /(?:https?:\/\/)?github\.com\/davegoldblatt\/davecal(?:\.git)?(?=$|[/"'#?&\s),;\]>]|%2[3fF])|(?:https?:\/\/)?davegoldblatt\.github\.io\/davecal(?=$|[/"'#?&\s),;\]>]|%2[3fF])/gi;

export function isForbiddenTrackedArtifactPath(relPath: string): boolean {
  return FORBIDDEN_TRACKED_ARTIFACT_RE.test(relPath.trim());
}

const ALLOWED_EXACT_EMAIL_DOMAINS = new Set([
  "example.com", "example.org", "example.net", "localhost",
  "google.com", "group.calendar.google.com", "group.v.calendar.google.com", "import.calendar.google.com",
]);

const ALLOWED_GMAIL_LOCAL_PARTS = new Set([
  "alex.personal", "backup", "cas", "http", "jordan.personal", "missing",
  "owner", "personal", "second", "second.personal", "sync", "user", "work",
]);

const ALLOWED_SYNTHETIC_MEET_CODES = new Set([
  "aaa-bbbb-ccc", "abc-defg-hij", "active-call", "all-day", "declined-call", "des-chk-now",
  "hidden-account", "hidden-subcal", "inv-sync-now", "muted-call", "new", "old-link-zzz",
  "one-twoo-thr", "xyz-abcd-efg",
]);

function isAllowedEmailDomain(localPart: string, domain: string): boolean {
  const lowerLocal = localPart.toLowerCase();
  const lowerDomain = domain.toLowerCase();
  if (ALLOWED_EXACT_EMAIL_DOMAINS.has(lowerDomain)) {
    return !(lowerDomain === "google.com" && /^[a-v0-9]{24,32}$/.test(lowerLocal));
  }
  if (lowerDomain.endsWith(".example") || lowerDomain.endsWith(".test")) return true;
  if (lowerDomain === "gmail.com" || lowerDomain === "googlemail.com") {
    return ALLOWED_GMAIL_LOCAL_PARTS.has(lowerLocal);
  }
  return false;
}

export function scanFileContentForHygiene(relPath: string, content: string): HygieneViolation[] {
  const violations: HygieneViolation[] = [];
  const push = (line: number, category: string, detail: string) =>
    violations.push({ file: relPath, line, category, detail });

  if (/\b(?:dav|p-dav)-\d+\b/i.test(relPath)) {
    push(0, "internal-ticket-filename", "Tracked filename contains internal Linear ticket identifier.");
  }
  if (isForbiddenTrackedArtifactPath(relPath)) {
    push(
      0,
      "forbidden-signing-or-oauth-artifact",
      "Tracked signing certificate, provisioning profile, archive, or bundled OAuth file is forbidden.",
    );
    return violations;
  }
  if (relPath === "package-lock.json") return violations;

  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];

    if (/\/(?:Users|home)\/[A-Za-z0-9._-]+/.test(line)) {
      push(lineNo, "local-home-path", "Contains hardcoded local user home directory path.");
    }
    if (/\b(?:P-DAV-\d+|DAV-\d+)\b/i.test(line)) {
      push(lineNo, "internal-ticket-id", "Contains internal Linear ticket/project identifier.");
    }
    if (/\bgpt-6\.[0-9A-Za-z.-]*\b/i.test(line) || /\bastra\b/i.test(line)) {
      push(lineNo, "internal-model-ref", "Contains internal model or review harness reference.");
    }
    if (/\b[a-z0-9-]+\.vercel\.app\b/i.test(line)) {
      push(lineNo, "live-deployment-url", "Contains hardcoded *.vercel.app deployment hostname.");
    }
    if (/https?:\/\/(?:[a-z0-9-]+\.)?davegoldblatt\.com\b/i.test(line)) {
      push(lineNo, "personal-domain-url", "Contains personal domain URL.");
    }
    let lineForHandleCheck = line.replace(APPROVED_PUBLIC_REPO_URL_RE, " ");
    if (BUNDLE_ID_ALLOWED_FILES.has(relPath)) {
      lineForHandleCheck = lineForHandleCheck.replace(APPROVED_BUNDLE_ID_RE, " ");
    }
    if (
      /davegoldblatt/i.test(lineForHandleCheck) &&
      relPath !== "scripts/check-oss-hygiene.ts" &&
      !(relPath === "LICENSE" && /Copyright \(c\)/i.test(line))
    ) {
      push(lineNo, "personal-identifier", "Contains personal author handle outside LICENSE, GitHub URL, or bundle ID.");
    }
    if (
      /\bGOCSPX-[A-Za-z0-9_-]{8,}/.test(line) ||
      /\bya29\.[A-Za-z0-9._-]{12,}/.test(line) ||
      /\b1\/\/[A-Za-z0-9_-]{16,}/.test(line) ||
      /\b[0-9]{8,}-[a-z0-9]{16,}\.apps\.googleusercontent\.com\b/i.test(line) ||
      /\bAIza[0-9A-Za-z_-]{20,}/.test(line) ||
      /\bsk-[A-Za-z0-9_-]{20,}/.test(line) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line) ||
      /postgres(?:ql)?:\/\/(?!\.\.\.)[^\s"'`]+@(?!localhost|127\.0\.0\.1|db\.example|ep-example)[^\s"'`]+/i.test(line)
    ) {
      push(lineNo, "credential-pattern", "Matches recognizable credential or connection-string format.");
    }

    for (const m of line.matchAll(/https?:\/\/meet\.google\.com(?::\d+)?\/([A-Za-z0-9-]+)/gi)) {
      if (!ALLOWED_SYNTHETIC_MEET_CODES.has(m[1].toLowerCase())) {
        push(lineNo, "unapproved-meet-code", `Meet fixture code "${m[1].toLowerCase()}" is not allowlisted.`);
      }
    }

    const stripped = line
      .replace(/https?:\/\/[^\s/"'`<>]+@[^\s/"'`<>]+/gi, " ")
      .replace(/\bicon_[0-9x]+@2x\.png\b/gi, " ");
    for (const m of stripped.matchAll(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      if (!isAllowedEmailDomain(m[1], m[2])) {
        push(lineNo, "unapproved-email-domain", `Email domain "${m[2].toLowerCase()}" is not an approved fixture.`);
      }
    }
  }
  return violations;
}

export function runRepoHygieneCheck(repoRoot: string = process.cwd()) {
  const relFiles = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .map((f) => f.trim())
    .filter(Boolean);

  const violations: HygieneViolation[] = [];
  let scannedFiles = 0;
  for (const relPath of relFiles) {
    if (isForbiddenTrackedArtifactPath(relPath)) {
      scannedFiles += 1;
      violations.push({
        file: relPath,
        line: 0,
        category: "forbidden-signing-or-oauth-artifact",
        detail:
          "Tracked signing certificate, provisioning profile, archive, or bundled OAuth file is forbidden.",
      });
      continue;
    }
    const absPath = path.join(repoRoot, relPath);
    if (!existsSync(absPath) || !lstatSync(absPath).isFile()) continue;
    scannedFiles += 1;
    violations.push(...scanFileContentForHygiene(relPath, readFileSync(absPath, "utf8")));
  }
  return { ok: violations.length === 0, scannedFiles, violations };
}

export function runTreeHygieneCheck(repoRoot: string, treeish: string) {
  const lsTreeRaw = execFileSync("git", ["ls-tree", "-r", "-z", treeish], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const entries: Array<{ blobSha: string; relPath: string }> = [];
  for (const record of lsTreeRaw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = record.slice(tabIdx + 1).trim();
    const mode = meta[0] ?? "";
    const objType = meta[1] ?? "";
    const blobSha = meta[2] ?? "";
    // Skip symlinks (120000) and submodules (160000), matching lstatSync().isFile() on disk.
    if (objType !== "blob" || mode === "120000" || !blobSha || !relPath) continue;
    entries.push({ blobSha, relPath });
  }

  const violations: HygieneViolation[] = [];
  const textEntries: Array<{ blobSha: string; relPath: string }> = [];
  for (const entry of entries) {
    if (isForbiddenTrackedArtifactPath(entry.relPath)) {
      violations.push({
        file: entry.relPath,
        line: 0,
        category: "forbidden-signing-or-oauth-artifact",
        detail:
          "Tracked signing certificate, provisioning profile, archive, or bundled OAuth file is forbidden.",
      });
    } else {
      textEntries.push(entry);
    }
  }
  if (textEntries.length === 0) {
    return { ok: violations.length === 0, scannedFiles: entries.length, violations };
  }

  const batchInput = `${textEntries.map((e) => e.blobSha).join("\n")}\n`;
  const batchBuf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: batchInput,
    maxBuffer: 128 * 1024 * 1024,
  });

  let offset = 0;
  for (const entry of textEntries) {
    const headerEnd = batchBuf.indexOf(0x0a, offset);
    if (headerEnd === -1) {
      throw new Error(`Unexpected EOF reading git cat-file header for ${entry.relPath}`);
    }
    const header = batchBuf.subarray(offset, headerEnd).toString("utf8");
    const parts = header.trim().split(/\s+/);
    const size = Number(parts[2]);
    if (parts[1] !== "blob" || !Number.isFinite(size) || size < 0) {
      throw new Error(`Unexpected git cat-file header for ${entry.relPath}: ${header}`);
    }
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd > batchBuf.length) {
      throw new Error(`Truncated git cat-file blob output for ${entry.relPath}`);
    }
    const content = batchBuf.subarray(contentStart, contentEnd).toString("utf8");
    violations.push(...scanFileContentForHygiene(entry.relPath, content));
    offset = contentEnd + 1; // Advance past trailing newline after blob payload.
  }

  return { ok: violations.length === 0, scannedFiles: entries.length, violations };
}

if (typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runRepoHygieneCheck(process.cwd());
  if (!report.ok) {
    console.error(`OSS hygiene check failed with ${report.violations.length} violation(s):`);
    for (const v of report.violations) {
      console.error(`  - ${v.line > 0 ? `${v.file}:${v.line}` : v.file} [${v.category}]: ${v.detail}`);
    }
    process.exit(1);
  }
  console.log(`OSS hygiene check passed (${report.scannedFiles} tracked files clean).`);
}
