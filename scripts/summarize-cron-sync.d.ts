export interface RedactedCronSyncSummary {
  ok: boolean;
  totalAccounts: number;
  syncedAccounts: number;
  partialErrorAccounts: number;
  skippedLockedAccounts: number;
  syncedAt: string | null;
}

export function summarizeCronSyncResponse(
  httpStatus: number,
  rawBody: string,
): {
  exitCode: 0 | 1;
  logLine: string;
  summary: RedactedCronSyncSummary | null;
};
