import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function summarizeCronSyncResponse(httpStatus, rawBody) {
  if (!Number.isFinite(httpStatus) || httpStatus < 200 || httpStatus >= 300) {
    return { exitCode: 1, logLine: `Cron delta sync failed with HTTP ${httpStatus}`, summary: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { exitCode: 1, logLine: "Cron delta sync returned malformed JSON payload", summary: null };
  }
  const rec = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  const results = rec && Array.isArray(rec.results) ? rec.results : null;
  if (!rec || typeof rec.ok !== "boolean" || !results) {
    return { exitCode: 1, logLine: "Cron delta sync response is missing expected summary fields", summary: null };
  }
  let syncedAccounts = 0;
  let partialErrorAccounts = 0;
  let skippedLockedAccounts = 0;
  for (const item of results) {
    const st = item && typeof item === "object" ? item.status : undefined;
    if (st === "ok") syncedAccounts += 1;
    else if (st === "partial_error") partialErrorAccounts += 1;
    else if (st === "skipped_locked") skippedLockedAccounts += 1;
  }
  const ok = rec.ok === true && partialErrorAccounts === 0;
  const summary = {
    ok,
    totalAccounts: results.length,
    syncedAccounts,
    partialErrorAccounts,
    skippedLockedAccounts,
    syncedAt: typeof rec.syncedAt === "string" ? rec.syncedAt : null,
  };
  return { exitCode: ok ? 0 : 1, logLine: JSON.stringify(summary), summary };
}

if (typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const statusArg = process.argv[2] ?? "0";
  const bodyPath = process.argv[3];
  const rawBody = bodyPath ? readFileSync(bodyPath, "utf8") : "";
  const out = summarizeCronSyncResponse(Number(statusArg), rawBody);
  if (out.exitCode === 0) {
    console.log(out.logLine);
  } else {
    console.error(out.logLine);
  }
  process.exit(out.exitCode);
}
