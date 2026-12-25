import { addDaysToDateKey } from "@/client/slots/timezones";
import { zonedDayStartMs } from "@/client/layout/dateGrid";
import {
  getGoogleEvent,
  GoogleApiError,
  type GoogleCalendarListItem,
  type GoogleEventItem,
  listGoogleCalendars,
  listGoogleEventsPage,
} from "@/server/google/calendar-api";
import type { GoogleFetchLike } from "../auth/googlePkceOAuth";
import {
  allocateNextChangeSeqInTx,
  bumpMinValidSeqInTx,
  CALENDAR_SELECT_SQL,
  type LocalCalendarDatabase,
  mapSqliteCalendarRow,
  type RawCalendarRow,
  readSyncMetaInTx,
  scrubSplitRecoveryForCalendarInTx,
  tombstoneStandaloneEventsByGoogleIdsInTx,
  upsertStandaloneCalendarNaturalInTx,
  upsertStandaloneEventNaturalInTx,
  upsertSyncCursorInTx,
} from "../storage/localDatabase";
import type { SqliteExecutor } from "../storage/sqliteDriver";
import { AccountNotFoundError } from "./errors";
import {
  createMobileGoogleFetch,
  DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
  generateMobileUuid,
  type NormalizedMobileEventDraft,
  normalizeGoogleItemToMobileDraft,
  toCalendarEventRecord,
} from "./googleTransport";
import {
  didGainCachedEventVisibility,
  didLoseCachedEventVisibility,
  didLoseWriteAccess,
  getCalendarAccessCapabilities,
  projectGoogleEventForRole,
} from "./permissions";

export const STANDALONE_SYNC_PAST_HORIZON_DAYS = 90;
export const STANDALONE_SYNC_FORWARD_HORIZON_DAYS = 400;
export const STANDALONE_SYNC_PAST_HORIZON_MS =
  STANDALONE_SYNC_PAST_HORIZON_DAYS * 24 * 60 * 60 * 1000;
export const STANDALONE_SYNC_FORWARD_HORIZON_MS =
  STANDALONE_SYNC_FORWARD_HORIZON_DAYS * 24 * 60 * 60 * 1000;

export interface StandaloneSyncWindow {
  readonly now: Date;
  readonly nowIso: string;
  readonly windowMin: Date;
  readonly windowMax: Date;
  readonly windowMinIso: string;
  readonly windowMaxIso: string;
  readonly windowMinMs: number;
  readonly windowMaxMs: number;
}

export function floorDateToWholeSecond(date: Date): Date {
  const copy = new Date(date.getTime());
  copy.setUTCMilliseconds(0);
  return copy;
}

export function computeStandaloneSyncWindow(nowInput: Date = new Date()): StandaloneSyncWindow {
  const fixedNow = floorDateToWholeSecond(nowInput);
  const windowMin = floorDateToWholeSecond(
    new Date(fixedNow.getTime() - STANDALONE_SYNC_PAST_HORIZON_MS),
  );
  const windowMax = floorDateToWholeSecond(
    new Date(fixedNow.getTime() + STANDALONE_SYNC_FORWARD_HORIZON_MS),
  );
  return {
    now: fixedNow,
    nowIso: fixedNow.toISOString(),
    windowMin,
    windowMax,
    windowMinIso: windowMin.toISOString(),
    windowMaxIso: windowMax.toISOString(),
    windowMinMs: windowMin.getTime(),
    windowMaxMs: windowMax.getTime(),
  };
}

export type StandaloneAccessTokenProvider = (
  accountId: string,
  options?: { forceRefresh?: boolean; rejectedAccessToken?: string },
) => Promise<string>;

export interface StandaloneSyncCalendarSummary {
  subCalendarId: string;
  googleCalendarId: string;
  mode: "incremental" | "full" | "410_recovery" | "revoked" | "error";
  horizonExtended: boolean;
  upserted: number;
  tombstoned: number;
  error?: string;
}

export interface StandaloneSyncAccountResult {
  accountId: string;
  status: "synced" | "partial_error" | "skipped_locked";
  calendars: StandaloneSyncCalendarSummary[];
  error?: string;
}

export interface StandaloneSyncOptions {
  db: LocalCalendarDatabase;
  getAccessToken: StandaloneAccessTokenProvider;
  now?: Date;
  fetchImpl?: GoogleFetchLike;
  timeoutMs?: number;
  generateId?: () => string;
  /**
   * Minimum horizon advance (ms) before running an incremental rolling-window extension request.
   * Defaults to `1_000` (every whole-second advance of the +400d horizon); when larger (e.g. 24h),
   * `sync_cursors.window_max` preserves the last actually fetched horizon until crossed.
   */
  minHorizonAdvanceMs?: number;
  /**
   * Wait for an already-running sync of the same account instead of returning `skipped_locked`.
   */
  waitForInFlight?: boolean;
  /**
   * Invoked after `calendarList` permissions are reconciled and before per-calendar `events.list` runs.
   * Used by Sub-Step 2's `recoverPendingSplitJournals` so recovery always sees fresh `access_role`.
   */
  onAfterCalendarReconcile?: (accountId: string) => Promise<void>;
}

const activeAccountSyncLocks = new Map<string, Promise<unknown>>();

async function withStandaloneAccountSyncLock<T>(
  lockKey: string,
  waitForInFlight: boolean,
  fn: () => Promise<T>,
  onLocked: () => T,
): Promise<T> {
  const existing = activeAccountSyncLocks.get(lockKey);
  if (existing && !waitForInFlight) {
    return onLocked();
  }

  const prior = existing ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prior.then(
    () => gate,
    () => gate,
  );
  activeAccountSyncLocks.set(lockKey, chained);

  await prior.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (activeAccountSyncLocks.get(lockKey) === chained) {
      activeAccountSyncLocks.delete(lockKey);
    }
  }
}

interface ActiveSyncedCalendar {
  id: string;
  googleCalendarId: string;
  accessRole: string;
  timeZone: string;
}

class MidSyncAccessDowngradeError extends Error {
  constructor(
    readonly subCalendarId: string,
    readonly observedAccessRole: string,
  ) {
    super(`Calendar ${subCalendarId} downgraded to ${observedAccessRole} during pagination.`);
    this.name = "MidSyncAccessDowngradeError";
  }
}

async function callWithSingle401Retry<T>(
  accountId: string,
  getAccessToken: StandaloneAccessTokenProvider,
  currentTokenRef: { token: string },
  op: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await op(currentTokenRef.token);
  } catch (err) {
    if (err instanceof GoogleApiError && err.status === 401) {
      const rejected = currentTokenRef.token;
      currentTokenRef.token = await getAccessToken(accountId, {
        forceRefresh: true,
        rejectedAccessToken: rejected,
      });
      return op(currentTokenRef.token);
    }
    throw err;
  }
}

async function purgeDowngradedOrRevokedCalendarInTx(
  tx: SqliteExecutor,
  params: {
    subCalendarId: string;
    prevRole: string;
    nextRole: string;
    nowIso: string;
  },
): Promise<void> {
  await tx.run(`DELETE FROM events WHERE sub_calendar_id = ?`, [params.subCalendarId]);
  await tx.run(`DELETE FROM sync_cursors WHERE sub_calendar_id = ?`, [params.subCalendarId]);
  await scrubSplitRecoveryForCalendarInTx(tx, params.subCalendarId, {
    lostWriteAccess:
      didLoseWriteAccess(params.prevRole, params.nextRole) ||
      !getCalendarAccessCapabilities(params.nextRole).canWriteOrdinary,
    nowIso: params.nowIso,
  });
}

async function reconcileStandaloneCalendarList(
  db: LocalCalendarDatabase,
  accountId: string,
  googleCalendars: readonly GoogleCalendarListItem[],
  nowIso: string,
  generateId?: () => string,
): Promise<{ calendars: ActiveSyncedCalendar[]; changed: boolean }> {
  const incoming: Array<{
    googleCalendarId: string;
    accessRole: string;
    summary: string;
    isPrimary: boolean;
    defaultVisible: boolean;
    timeZone: string;
  }> = [];
  const seenGoogleIds = new Set<string>();

  for (const cal of googleCalendars) {
    if (!cal.id || cal.deleted || seenGoogleIds.has(cal.id)) {
      continue;
    }
    seenGoogleIds.add(cal.id);
    const isPrimary = Boolean(cal.primary);
    incoming.push({
      googleCalendarId: cal.id,
      accessRole: cal.accessRole ?? "none",
      summary: cal.summaryOverride ?? cal.summary ?? cal.id,
      isPrimary,
      defaultVisible: isPrimary ? true : cal.selected !== false,
      timeZone: cal.timeZone ?? "UTC",
    });
  }

  return db.withTransaction(async (tx) => {
    const existingRows = await tx.getAll<RawCalendarRow>(
      `SELECT ${CALENDAR_SELECT_SQL} FROM calendars WHERE account_id = ?`,
      [accountId],
    );
    const existingByGoogleId = new Map(existingRows.map((r) => [r.google_calendar_id, r]));

    const activeCalendars: ActiveSyncedCalendar[] = [];
    let needsMinValidBump = false;
    let changed = false;

    for (const cal of incoming) {
      const prev = existingByGoogleId.get(cal.googleCalendarId);
      if (prev) {
        const lostVisibility = didLoseCachedEventVisibility(prev.access_role, cal.accessRole);
        const gainedVisibility = didGainCachedEventVisibility(prev.access_role, cal.accessRole);
        const lostWrite = didLoseWriteAccess(prev.access_role, cal.accessRole);

        if (lostVisibility) {
          await purgeDowngradedOrRevokedCalendarInTx(tx, {
            subCalendarId: prev.id,
            prevRole: prev.access_role,
            nextRole: cal.accessRole,
            nowIso,
          });
          needsMinValidBump = true;
          changed = true;
        } else {
          if (gainedVisibility) {
            await tx.run(
              `UPDATE sync_cursors
               SET sync_token = NULL, window_min = NULL, window_max = NULL, updated_at = ?
               WHERE sub_calendar_id = ?`,
              [nowIso, prev.id],
            );
            changed = true;
          }
          if (lostWrite) {
            await scrubSplitRecoveryForCalendarInTx(tx, prev.id, {
              lostWriteAccess: true,
              nowIso,
            });
            changed = true;
          }
        }

        const metadataUnchanged =
          prev.summary === cal.summary &&
          (Number(prev.is_primary) !== 0) === cal.isPrimary &&
          prev.access_role === cal.accessRole &&
          prev.time_zone === cal.timeZone;

        if (metadataUnchanged) {
          activeCalendars.push({
            id: prev.id,
            googleCalendarId: prev.google_calendar_id,
            accessRole: prev.access_role,
            timeZone: prev.time_zone,
          });
          continue;
        }
      }

      changed = true;
      const nextSeq = await allocateNextChangeSeqInTx(tx, nowIso);
      const saved = await upsertStandaloneCalendarNaturalInTx(
        tx,
        {
          id: prev?.id ?? generateMobileUuid(generateId),
          accountId,
          googleCalendarId: cal.googleCalendarId,
          summary: cal.summary,
          primary: cal.isPrimary,
          accessRole: cal.accessRole,
          visible: prev ? Number(prev.visible) !== 0 : cal.defaultVisible,
          muted: prev ? Number(prev.muted) !== 0 : false,
          timeZone: cal.timeZone,
          changeSeq: nextSeq,
          updatedAt: nowIso,
        },
        { preserveUserVisibility: Boolean(prev) },
      );

      activeCalendars.push({
        id: saved.id,
        googleCalendarId: saved.googleCalendarId,
        accessRole: saved.accessRole,
        timeZone: saved.timeZone,
      });
    }

    for (const prev of existingRows) {
      if (!seenGoogleIds.has(prev.google_calendar_id)) {
        await tx.run(`DELETE FROM calendars WHERE id = ?`, [prev.id]);
        needsMinValidBump = true;
        changed = true;
      }
    }

    if (needsMinValidBump) {
      await bumpMinValidSeqInTx(tx, nowIso);
    }

    return { calendars: activeCalendars, changed };
  });
}

async function fetchPagedWindowEvents(params: {
  accountId: string;
  getAccessToken: StandaloneAccessTokenProvider;
  tokenRef: { token: string };
  subCalendarId: string;
  googleCalendarId: string;
  expectedAccessRole: string;
  windowMinIso: string;
  windowMaxIso: string;
  showDeleted: boolean;
  googleFetch: typeof fetch;
}): Promise<{ items: GoogleEventItem[]; nextSyncToken: string | null }> {
  const items: GoogleEventItem[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  do {
    const page = await callWithSingle401Retry(
      params.accountId,
      params.getAccessToken,
      params.tokenRef,
      (token) =>
        listGoogleEventsPage(
          token,
          params.googleCalendarId,
          {
            mode: "window",
            timeMin: params.windowMinIso,
            timeMax: params.windowMaxIso,
            showDeleted: params.showDeleted,
            pageToken,
          },
          params.googleFetch,
        ),
    );

    if (
      page.accessRole &&
      didLoseCachedEventVisibility(params.expectedAccessRole, page.accessRole)
    ) {
      throw new MidSyncAccessDowngradeError(params.subCalendarId, page.accessRole);
    }

    items.push(...page.items);
    pageToken = page.nextPageToken;
    if (!pageToken && page.nextSyncToken) {
      nextSyncToken = page.nextSyncToken;
    }
  } while (pageToken);

  return { items, nextSyncToken };
}

async function fetchPagedIncrementalEvents(params: {
  accountId: string;
  getAccessToken: StandaloneAccessTokenProvider;
  tokenRef: { token: string };
  subCalendarId: string;
  googleCalendarId: string;
  expectedAccessRole: string;
  syncToken: string;
  googleFetch: typeof fetch;
}): Promise<{ items: GoogleEventItem[]; nextSyncToken: string }> {
  const items: GoogleEventItem[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  do {
    const page = await callWithSingle401Retry(
      params.accountId,
      params.getAccessToken,
      params.tokenRef,
      (token) =>
        listGoogleEventsPage(
          token,
          params.googleCalendarId,
          {
            mode: "incremental",
            syncToken: params.syncToken,
            pageToken,
          },
          params.googleFetch,
        ),
    );

    if (
      page.accessRole &&
      didLoseCachedEventVisibility(params.expectedAccessRole, page.accessRole)
    ) {
      throw new MidSyncAccessDowngradeError(params.subCalendarId, page.accessRole);
    }

    items.push(...page.items);
    pageToken = page.nextPageToken;
    if (!pageToken && page.nextSyncToken) {
      nextSyncToken = page.nextSyncToken;
    }
  } while (pageToken);

  if (!nextSyncToken) {
    throw new Error("Incomplete incremental sync response: missing terminal nextSyncToken.");
  }

  return { items, nextSyncToken };
}

function deduplicateGoogleItems(items: readonly GoogleEventItem[]): GoogleEventItem[] {
  if (items.length <= 1) {
    return items.filter((i) => Boolean(i.id));
  }
  const byId = new Map<string, GoogleEventItem>();
  for (const item of items) {
    if (!item.id) continue;
    if (byId.has(item.id)) {
      byId.delete(item.id);
    }
    byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function computeRowWindowRangeMs(
  row: {
    start_iso: string;
    end_iso: string;
    is_all_day: number;
    time_zone: string | null;
  },
  fallbackTimeZone: string,
): { startMs: number; endMs: number } {
  const tz = row.time_zone || fallbackTimeZone || "UTC";
  if (Number(row.is_all_day) !== 0) {
    const startYmd = row.start_iso.slice(0, 10);
    const rawEndYmd = row.end_iso.slice(0, 10);
    const endYmd = rawEndYmd > startYmd ? rawEndYmd : addDaysToDateKey(startYmd, 1);
    return {
      startMs: zonedDayStartMs(startYmd, tz),
      endMs: zonedDayStartMs(endYmd, tz),
    };
  }
  return {
    startMs: Date.parse(row.start_iso),
    endMs: Date.parse(row.end_iso),
  };
}

function isRecurringDraftAtOrBeyondHorizon(
  draft: NormalizedMobileEventDraft,
  fallbackTimeZone: string,
  horizonMaxMs: number,
): boolean {
  if (!draft.recurringEventId) {
    return false;
  }
  const startMs = draft.isAllDay
    ? zonedDayStartMs(draft.startIso.slice(0, 10), draft.timeZone || fallbackTimeZone || "UTC")
    : Date.parse(draft.startIso);
  // Google timeMax is exclusive: occurrences starting at or beyond horizonMaxMs fall outside the window.
  return Number.isFinite(startMs) && startMs >= horizonMaxMs;
}

function hasValidStoredWindowBounds(
  cursor: {
    syncToken: string | null;
    windowMin: string | null;
    windowMax: string | null;
  } | null,
  window: StandaloneSyncWindow,
): { valid: true; prevMinMs: number; prevMaxMs: number } | { valid: false } {
  if (!cursor || !cursor.syncToken || !cursor.windowMin || !cursor.windowMax) {
    return { valid: false };
  }
  const prevMinMs = Date.parse(cursor.windowMin);
  const prevMaxMs = Date.parse(cursor.windowMax);
  if (!Number.isFinite(prevMinMs) || !Number.isFinite(prevMaxMs) || prevMinMs >= prevMaxMs) {
    return { valid: false };
  }
  // Prolonged offline gap (>490d): prevMax fell behind current windowMin, leaving a discontinuous gap.
  if (prevMaxMs < window.windowMinMs) {
    return { valid: false };
  }
  // If current windowMin precedes prevMinMs (e.g. partial historical coverage), rebuild full window.
  if (window.windowMinMs < prevMinMs) {
    return { valid: false };
  }
  return { valid: true, prevMinMs, prevMaxMs };
}

async function applySyncedPagesToSqlite(params: {
  db: LocalCalendarDatabase;
  accountId: string;
  accountEmail: string;
  calendar: ActiveSyncedCalendar;
  items: readonly GoogleEventItem[];
  isFullRecovery: boolean;
  expectedPriorSyncToken: string | null;
  nextSyncToken: string;
  windowMinIso: string;
  windowMaxIso: string;
  window: StandaloneSyncWindow;
  syncStartSeq: bigint;
  syncStartMinValidSeq: bigint;
  tokenRef: { token: string };
  getAccessToken: StandaloneAccessTokenProvider;
  googleFetch: typeof fetch;
  generateId?: () => string;
}): Promise<{
  upserted: number;
  tombstoned: number;
  unresolvedConflicts: number;
  blockedByPendingSplit: boolean;
  supersededByInvalidation: boolean;
}> {
  const dedupedItems = deduplicateGoogleItems(params.items);
  let upserted = 0;
  let tombstoned = 0;

  const txOutcome = await params.db.withTransaction(async (tx) => {
    const liveMeta = await readSyncMetaInTx(tx);
    if (BigInt(liveMeta.minValidSeq) > params.syncStartMinValidSeq) {
      return {
        superseded: true,
        conflicts: [] as string[],
        blockedByPendingSplit: false,
      };
    }

    const liveCal = await tx.getFirst<{ access_role: string; time_zone: string }>(
      `SELECT access_role, time_zone FROM calendars WHERE id = ? LIMIT 1`,
      [params.calendar.id],
    );
    if (!liveCal) {
      return { superseded: true, conflicts: [] as string[], blockedByPendingSplit: false };
    }
    const liveCaps = getCalendarAccessCapabilities(liveCal.access_role);
    if (
      !liveCaps.canReadFreeBusy ||
      didLoseCachedEventVisibility(params.calendar.accessRole, liveCal.access_role)
    ) {
      return { superseded: true, conflicts: [] as string[], blockedByPendingSplit: false };
    }

    const pendingJournals = await tx.getAll<{
      master_google_event_id: string;
      deterministic_split_google_event_id: string;
    }>(
      `SELECT master_google_event_id, deterministic_split_google_event_id
       FROM split_recovery_journal
       WHERE sub_calendar_id = ?`,
      [params.calendar.id],
    );
    const pendingSplitSeriesIds = new Set<string>();
    for (const j of pendingJournals) {
      pendingSplitSeriesIds.add(j.master_google_event_id);
      pendingSplitSeriesIds.add(j.deterministic_split_google_event_id);
    }
    let blockedByPendingSplit = pendingSplitSeriesIds.size > 0;

    const existingRows = await tx.getAll<{
      id: string;
      google_event_id: string;
      start_iso: string;
      end_iso: string;
      is_all_day: number;
      time_zone: string | null;
      recurring_event_id: string | null;
      etag: string | null;
      deleted_at: string | null;
      status: string;
      change_seq: string;
    }>(
      `SELECT id, google_event_id, start_iso, end_iso, is_all_day, time_zone,
              recurring_event_id, etag, deleted_at, status,
              CAST(change_seq AS TEXT) AS change_seq
       FROM events
       WHERE sub_calendar_id = ?`,
      [params.calendar.id],
    );
    const existingByGoogleId = new Map(
      existingRows.map((r) => [
        r.google_event_id,
        {
          ...r,
          seqBig: BigInt(r.change_seq),
        },
      ]),
    );

    const conflicts: string[] = [];
    const toTombstoneGoogleIds: string[] = [];
    const seenGoogleIds = new Set<string>();

    for (const rawItem of dedupedItems) {
      seenGoogleIds.add(rawItem.id);
      const existing = existingByGoogleId.get(rawItem.id);

      const itemSeriesId = rawItem.recurringEventId ?? existing?.recurring_event_id ?? null;
      if (
        pendingSplitSeriesIds.has(rawItem.id) ||
        (itemSeriesId !== null && pendingSplitSeriesIds.has(itemSeriesId))
      ) {
        blockedByPendingSplit = true;
        continue;
      }

      if (existing && existing.seqBig > params.syncStartSeq) {
        conflicts.push(rawItem.id);
        continue;
      }

      if (rawItem.status === "cancelled") {
        if (existing && (existing.deleted_at === null || existing.status !== "cancelled")) {
          toTombstoneGoogleIds.push(rawItem.id);
        }
        continue;
      }

      const projected = projectGoogleEventForRole(rawItem, liveCal.access_role);
      if (!projected) {
        continue;
      }

      const draft = normalizeGoogleItemToMobileDraft({
        accountId: params.accountId,
        accountEmail: params.accountEmail,
        subCalendarId: params.calendar.id,
        calendarTimeZone: liveCal.time_zone,
        item: projected,
        generateId: params.generateId,
        preserveSourceSelf: true,
      });

      if (
        isRecurringDraftAtOrBeyondHorizon(draft, liveCal.time_zone, params.window.windowMaxMs)
      ) {
        if (existing && existing.deleted_at === null && existing.status !== "cancelled") {
          toTombstoneGoogleIds.push(rawItem.id);
        }
        continue;
      }

      if (
        !params.isFullRecovery &&
        existing &&
        existing.deleted_at === null &&
        existing.status !== "cancelled" &&
        existing.etag !== null &&
        draft.etag !== null &&
        existing.etag === draft.etag
      ) {
        continue;
      }

      const nextSeq = await allocateNextChangeSeqInTx(tx, params.window.nowIso);
      await upsertStandaloneEventNaturalInTx(
        tx,
        toCalendarEventRecord(draft, {
          id: existing?.id ?? draft.id,
          changeSeq: nextSeq,
          updatedAt: params.window.nowIso,
          deletedAt: null,
        }),
      );
      upserted += 1;
    }

    if (params.isFullRecovery) {
      for (const row of existingRows) {
        if (row.deleted_at !== null || row.status === "cancelled") {
          continue;
        }
        if (seenGoogleIds.has(row.google_event_id)) {
          continue;
        }
        if (
          pendingSplitSeriesIds.has(row.google_event_id) ||
          (row.recurring_event_id !== null && pendingSplitSeriesIds.has(row.recurring_event_id))
        ) {
          blockedByPendingSplit = true;
          continue;
        }

        const { startMs, endMs } = computeRowWindowRangeMs(row, liveCal.time_zone);
        const overlapsWindow =
          endMs > params.window.windowMinMs && startMs < params.window.windowMaxMs;
        const recurringBeyondHorizon =
          row.recurring_event_id !== null && startMs >= params.window.windowMaxMs;

        if (!overlapsWindow && !recurringBeyondHorizon) {
          continue;
        }

        if (BigInt(row.change_seq) > params.syncStartSeq) {
          conflicts.push(row.google_event_id);
          continue;
        }
        toTombstoneGoogleIds.push(row.google_event_id);
      }
    }

    if (toTombstoneGoogleIds.length > 0) {
      const tombResult = await tombstoneStandaloneEventsByGoogleIdsInTx(
        tx,
        params.calendar.id,
        toTombstoneGoogleIds,
        params.window.nowIso,
      );
      tombstoned += tombResult.count;
    }

    if (conflicts.length === 0 && !blockedByPendingSplit) {
      const liveCursor = await tx.getFirst<{ sync_token: string | null }>(
        `SELECT sync_token FROM sync_cursors WHERE sub_calendar_id = ? LIMIT 1`,
        [params.calendar.id],
      );
      if (
        params.expectedPriorSyncToken === null ||
        (liveCursor?.sync_token ?? null) === params.expectedPriorSyncToken
      ) {
        await upsertSyncCursorInTx(tx, {
          subCalendarId: params.calendar.id,
          accountId: params.accountId,
          syncToken: params.nextSyncToken,
          windowMin: params.windowMinIso,
          windowMax: params.windowMaxIso,
          lastSyncedAt: params.window.nowIso,
          updatedAt: params.window.nowIso,
        });
      }
    }

    return {
      superseded: false,
      conflicts: Array.from(new Set(conflicts)),
      blockedByPendingSplit,
    };
  });

  if (txOutcome.superseded) {
    return {
      upserted,
      tombstoned,
      unresolvedConflicts: 0,
      blockedByPendingSplit: false,
      supersededByInvalidation: true,
    };
  }

  let remaining = txOutcome.conflicts;
  let blockedByPendingSplit = txOutcome.blockedByPendingSplit;
  let cursorSuperseded = false;

  for (let attempt = 0; attempt < 2 && remaining.length > 0; attempt += 1) {
    const nextRemaining: string[] = [];

    for (const googleEventId of remaining) {
      const refetchMeta = await params.db.getSyncMeta();
      if (BigInt(refetchMeta.minValidSeq) > params.syncStartMinValidSeq) {
        return {
          upserted,
          tombstoned,
          unresolvedConflicts: 0,
          blockedByPendingSplit,
          supersededByInvalidation: true,
        };
      }
      const refetchStartSeq = BigInt(refetchMeta.globalChangeSeq);

      let freshItem: GoogleEventItem | null = null;
      let deletedOnGoogle = false;
      try {
        freshItem = await callWithSingle401Retry(
          params.accountId,
          params.getAccessToken,
          params.tokenRef,
          (token) =>
            getGoogleEvent(
              token,
              params.calendar.googleCalendarId,
              googleEventId,
              params.googleFetch,
            ),
        );
        if (freshItem.status === "cancelled") {
          deletedOnGoogle = true;
        }
      } catch (err) {
        // Event-level 404/410 means THIS single event was deleted — never trigger a whole-calendar purge!
        if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
          deletedOnGoogle = true;
        } else {
          nextRemaining.push(googleEventId);
          continue;
        }
      }

      const resolved = await params.db.withTransaction(async (tx) => {
        const liveMeta = await readSyncMetaInTx(tx);
        if (BigInt(liveMeta.minValidSeq) > params.syncStartMinValidSeq) {
          return "superseded" as const;
        }

        const liveCal = await tx.getFirst<{ access_role: string; time_zone: string }>(
          `SELECT access_role, time_zone FROM calendars WHERE id = ? LIMIT 1`,
          [params.calendar.id],
        );
        if (!liveCal || !getCalendarAccessCapabilities(liveCal.access_role).canReadFreeBusy) {
          return "superseded" as const;
        }

        const existing = await tx.getFirst<{
          id: string;
          recurring_event_id: string | null;
          deleted_at: string | null;
          status: string;
          change_seq: string;
        }>(
          `SELECT id, recurring_event_id, deleted_at, status,
                  CAST(change_seq AS TEXT) AS change_seq
           FROM events
           WHERE sub_calendar_id = ? AND google_event_id = ?
           LIMIT 1`,
          [params.calendar.id, googleEventId],
        );

        const seriesId = freshItem?.recurringEventId ?? existing?.recurring_event_id ?? null;
        const pendingSplit = await tx.getFirst<{ split_key: string }>(
          `SELECT split_key
           FROM split_recovery_journal
           WHERE sub_calendar_id = ?
             AND (master_google_event_id = ? OR deterministic_split_google_event_id = ? OR (? IS NOT NULL AND (master_google_event_id = ? OR deterministic_split_google_event_id = ?)))
           LIMIT 1`,
          [
            params.calendar.id,
            googleEventId,
            googleEventId,
            seriesId,
            seriesId,
            seriesId,
          ],
        );
        if (pendingSplit) {
          blockedByPendingSplit = true;
          return "blocked_split" as const;
        }

        if (existing && BigInt(existing.change_seq) > refetchStartSeq) {
          return "retry" as const;
        }

        if (deletedOnGoogle) {
          const tomb = await tombstoneStandaloneEventsByGoogleIdsInTx(
            tx,
            params.calendar.id,
            [googleEventId],
            params.window.nowIso,
          );
          tombstoned += tomb.count;
          return "resolved" as const;
        }

        const projected = freshItem
          ? projectGoogleEventForRole(freshItem, liveCal.access_role)
          : null;
        if (!projected) {
          return "resolved" as const;
        }

        const draft = normalizeGoogleItemToMobileDraft({
          accountId: params.accountId,
          accountEmail: params.accountEmail,
          subCalendarId: params.calendar.id,
          calendarTimeZone: liveCal.time_zone,
          item: projected,
          generateId: params.generateId,
          preserveSourceSelf: true,
        });

        if (
          isRecurringDraftAtOrBeyondHorizon(draft, liveCal.time_zone, params.window.windowMaxMs)
        ) {
          const tomb = await tombstoneStandaloneEventsByGoogleIdsInTx(
            tx,
            params.calendar.id,
            [googleEventId],
            params.window.nowIso,
          );
          tombstoned += tomb.count;
          return "resolved" as const;
        }

        const nextSeq = await allocateNextChangeSeqInTx(tx, params.window.nowIso);
        await upsertStandaloneEventNaturalInTx(
          tx,
          toCalendarEventRecord(draft, {
            id: existing?.id ?? draft.id,
            changeSeq: nextSeq,
            updatedAt: params.window.nowIso,
            deletedAt: null,
          }),
        );
        upserted += 1;
        return "resolved" as const;
      });

      if (resolved === "superseded") {
        return {
          upserted,
          tombstoned,
          unresolvedConflicts: 0,
          blockedByPendingSplit,
          supersededByInvalidation: true,
        };
      }
      if (resolved === "retry") {
        nextRemaining.push(googleEventId);
      }
    }

    remaining = nextRemaining;
  }

  if (remaining.length === 0 && !blockedByPendingSplit) {
    await params.db.withTransaction(async (tx) => {
      const liveMeta = await readSyncMetaInTx(tx);
      if (BigInt(liveMeta.minValidSeq) > params.syncStartMinValidSeq) {
        cursorSuperseded = true;
        return;
      }
      const liveCal = await tx.getFirst<{ access_role: string }>(
        `SELECT access_role FROM calendars WHERE id = ? LIMIT 1`,
        [params.calendar.id],
      );
      if (!liveCal || !getCalendarAccessCapabilities(liveCal.access_role).canReadFreeBusy) {
        cursorSuperseded = true;
        return;
      }
      const pendingSplit = await tx.getFirst<{ split_key: string }>(
        `SELECT split_key FROM split_recovery_journal WHERE sub_calendar_id = ? LIMIT 1`,
        [params.calendar.id],
      );
      if (pendingSplit) {
        blockedByPendingSplit = true;
        return;
      }
      const liveCursor = await tx.getFirst<{ sync_token: string | null }>(
        `SELECT sync_token FROM sync_cursors WHERE sub_calendar_id = ? LIMIT 1`,
        [params.calendar.id],
      );
      if (
        params.expectedPriorSyncToken === null ||
        (liveCursor?.sync_token ?? null) === params.expectedPriorSyncToken
      ) {
        await upsertSyncCursorInTx(tx, {
          subCalendarId: params.calendar.id,
          accountId: params.accountId,
          syncToken: params.nextSyncToken,
          windowMin: params.windowMinIso,
          windowMax: params.windowMaxIso,
          lastSyncedAt: params.window.nowIso,
          updatedAt: params.window.nowIso,
        });
      }
    });
  }

  return {
    upserted,
    tombstoned,
    unresolvedConflicts: remaining.length,
    blockedByPendingSplit,
    supersededByInvalidation: cursorSuperseded,
  };
}

export async function syncStandaloneAccount(
  accountId: string,
  options: StandaloneSyncOptions,
): Promise<StandaloneSyncAccountResult> {
  const lockKey = `${options.db.driver.databaseName}::${accountId}`;

  return withStandaloneAccountSyncLock<StandaloneSyncAccountResult>(
    lockKey,
    Boolean(options.waitForInFlight),
    async () => {
      const window = computeStandaloneSyncWindow(options.now);
      const googleFetch = createMobileGoogleFetch(
        options.fetchImpl,
        options.timeoutMs ?? DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
      );
      const minHorizonAdvanceMs = Math.max(1_000, options.minHorizonAdvanceMs ?? 1_000);

      const accounts = await options.db.listAccounts();
      const account = accounts.find((a) => a.id === accountId);
      if (!account) {
        throw new AccountNotFoundError(accountId);
      }

      const tokenRef = { token: "" };
      let googleCalendars: GoogleCalendarListItem[];
      try {
        tokenRef.token = await options.getAccessToken(accountId);
        googleCalendars = await callWithSingle401Retry(
          accountId,
          options.getAccessToken,
          tokenRef,
          (token) => listGoogleCalendars(token, googleFetch),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to list Google calendars.";
        await options.db.setAccountSyncError(accountId, message.slice(0, 500), window.nowIso);
        return {
          accountId,
          status: "partial_error",
          calendars: [],
          error: message,
        };
      }

      // 1. Reconcile calendarList & permissions FIRST so downgrades purge cached data before recovery or event paging.
      const calReconcile = await reconcileStandaloneCalendarList(
        options.db,
        accountId,
        googleCalendars,
        window.nowIso,
        options.generateId,
      );

      // 2. Run pending split journal recovery AFTER permissions are refreshed and BEFORE per-calendar syncs.
      if (options.onAfterCalendarReconcile) {
        try {
          await options.onAfterCalendarReconcile(accountId);
        } catch {
          // Individual journal errors remain recorded in split_recovery_journal without aborting healthy calendars.
        }
      }

      const syncStartMeta = await options.db.getSyncMeta();
      const syncStartSeq = BigInt(syncStartMeta.globalChangeSeq);

      const syncSingleCalendar = async (
        initialCal: ActiveSyncedCalendar,
      ): Promise<StandaloneSyncCalendarSummary | null> => {
        let cal = initialCal;

        for (let roleRetry = 0; roleRetry < 2; roleRetry += 1) {
          if (!getCalendarAccessCapabilities(cal.accessRole).canReadFreeBusy) {
            return null;
          }

          const calStartMeta = await options.db.getSyncMeta();
          const calStartMinValidSeq = BigInt(calStartMeta.minValidSeq);
          const cursor = await options.db.getSyncCursor(cal.id);
          const bounds = hasValidStoredWindowBounds(cursor, window);
          let mode: StandaloneSyncCalendarSummary["mode"] = bounds.valid ? "incremental" : "full";
          let horizonExtended = false;

          try {
            if (bounds.valid && cursor?.syncToken) {
              try {
                let horizonItems: GoogleEventItem[] = [];
                let nextWindowMaxIso = cursor.windowMax!;

                // Fetch newly entering forward horizon slice BEFORE incremental syncToken so the incremental
                // delta covers changes occurring during pagination, and only advance window_max when fetched!
                if (window.windowMaxMs - bounds.prevMaxMs >= minHorizonAdvanceMs) {
                  const extFromIso = floorDateToWholeSecond(
                    new Date(bounds.prevMaxMs),
                  ).toISOString();
                  const extPage = await fetchPagedWindowEvents({
                    accountId,
                    getAccessToken: options.getAccessToken,
                    tokenRef,
                    subCalendarId: cal.id,
                    googleCalendarId: cal.googleCalendarId,
                    expectedAccessRole: cal.accessRole,
                    windowMinIso: extFromIso,
                    windowMaxIso: window.windowMaxIso,
                    showDeleted: false,
                    googleFetch,
                  });
                  horizonItems = extPage.items;
                  nextWindowMaxIso = window.windowMaxIso;
                  horizonExtended = true;
                }

                const incResult = await fetchPagedIncrementalEvents({
                  accountId,
                  getAccessToken: options.getAccessToken,
                  tokenRef,
                  subCalendarId: cal.id,
                  googleCalendarId: cal.googleCalendarId,
                  expectedAccessRole: cal.accessRole,
                  syncToken: cursor.syncToken,
                  googleFetch,
                });

                const mergedItems = [...horizonItems, ...incResult.items];
                const applied = await applySyncedPagesToSqlite({
                  db: options.db,
                  accountId,
                  accountEmail: account.email,
                  calendar: cal,
                  items: mergedItems,
                  isFullRecovery: false,
                  expectedPriorSyncToken: cursor.syncToken,
                  nextSyncToken: incResult.nextSyncToken,
                  windowMinIso: cursor.windowMin!,
                  windowMaxIso: nextWindowMaxIso,
                  window,
                  syncStartSeq,
                  syncStartMinValidSeq: calStartMinValidSeq,
                  tokenRef,
                  getAccessToken: options.getAccessToken,
                  googleFetch,
                  generateId: options.generateId,
                });

                if (applied.supersededByInvalidation) {
                  const refreshedCal = await options.db.driver.getFirst<{
                    access_role: string;
                    time_zone: string;
                  }>(`SELECT access_role, time_zone FROM calendars WHERE id = ? LIMIT 1`, [cal.id]);
                  if (
                    !refreshedCal ||
                    !getCalendarAccessCapabilities(refreshedCal.access_role).canReadFreeBusy
                  ) {
                    return {
                      subCalendarId: cal.id,
                      googleCalendarId: cal.googleCalendarId,
                      mode: "revoked",
                      horizonExtended: false,
                      upserted: 0,
                      tombstoned: 0,
                    };
                  }
                  if (roleRetry === 0) {
                    cal = {
                      ...cal,
                      accessRole: refreshedCal.access_role,
                      timeZone: refreshedCal.time_zone,
                    };
                    continue;
                  }
                  return {
                    subCalendarId: cal.id,
                    googleCalendarId: cal.googleCalendarId,
                    mode: "error",
                    horizonExtended,
                    upserted: 0,
                    tombstoned: 0,
                    error: `Sync for calendar ${cal.googleCalendarId} was superseded by a concurrent invalidation.`,
                  };
                }

                if (applied.unresolvedConflicts > 0) {
                  return {
                    subCalendarId: cal.id,
                    googleCalendarId: cal.googleCalendarId,
                    mode: "error",
                    horizonExtended,
                    upserted: applied.upserted,
                    tombstoned: applied.tombstoned,
                    error: `Unresolved concurrent edit conflict on calendar ${cal.googleCalendarId}.`,
                  };
                }

                if (applied.blockedByPendingSplit) {
                  return {
                    subCalendarId: cal.id,
                    googleCalendarId: cal.googleCalendarId,
                    mode: "error",
                    horizonExtended,
                    upserted: applied.upserted,
                    tombstoned: applied.tombstoned,
                    error: `Sync token deferred for ${cal.googleCalendarId} while recurring split recovery is unresolved.`,
                  };
                }

                return {
                  subCalendarId: cal.id,
                  googleCalendarId: cal.googleCalendarId,
                  mode: "incremental",
                  horizonExtended,
                  upserted: applied.upserted,
                  tombstoned: applied.tombstoned,
                };
              } catch (err) {
                if (!(err instanceof GoogleApiError && err.isSyncTokenExpired)) {
                  throw err;
                }
                mode = "410_recovery";
                horizonExtended = false;
                // Google invalidates syncTokens on permission changes as well as expiry: immediately
                // clear sync_token and remove stale non-local events before fetching the recovery window
                // so a failed replacement cannot leave potentially unauthorized cached records visible.
                await options.db.withTransaction(async (tx) => {
                  await tx.run(
                    `DELETE FROM events
                     WHERE sub_calendar_id = ?
                       AND change_seq <= CAST(? AS INTEGER)`,
                    [cal.id, syncStartSeq.toString()],
                  );
                  await tx.run(`DELETE FROM sync_cursors WHERE sub_calendar_id = ?`, [cal.id]);
                  await bumpMinValidSeqInTx(tx, window.nowIso);
                });
              }
            }

            const postPurgeMeta = await options.db.getSyncMeta();
            const effectiveMinValidSeq =
              mode === "410_recovery" || roleRetry > 0
                ? BigInt(postPurgeMeta.minValidSeq)
                : calStartMinValidSeq;

            const fullResult = await fetchPagedWindowEvents({
              accountId,
              getAccessToken: options.getAccessToken,
              tokenRef,
              subCalendarId: cal.id,
              googleCalendarId: cal.googleCalendarId,
              expectedAccessRole: cal.accessRole,
              windowMinIso: window.windowMinIso,
              windowMaxIso: window.windowMaxIso,
              showDeleted: true,
              googleFetch,
            });

            if (!fullResult.nextSyncToken) {
              throw new Error(
                `Incomplete full window sync for ${cal.googleCalendarId}: missing terminal nextSyncToken.`,
              );
            }

            const applied = await applySyncedPagesToSqlite({
              db: options.db,
              accountId,
              accountEmail: account.email,
              calendar: cal,
              items: fullResult.items,
              isFullRecovery: true,
              expectedPriorSyncToken: mode === "410_recovery" ? null : (cursor?.syncToken ?? null),
              nextSyncToken: fullResult.nextSyncToken,
              windowMinIso: window.windowMinIso,
              windowMaxIso: window.windowMaxIso,
              window,
              syncStartSeq,
              syncStartMinValidSeq: effectiveMinValidSeq,
              tokenRef,
              getAccessToken: options.getAccessToken,
              googleFetch,
              generateId: options.generateId,
            });

            if (applied.supersededByInvalidation) {
              const refreshedCal = await options.db.driver.getFirst<{
                access_role: string;
                time_zone: string;
              }>(`SELECT access_role, time_zone FROM calendars WHERE id = ? LIMIT 1`, [cal.id]);
              if (
                !refreshedCal ||
                !getCalendarAccessCapabilities(refreshedCal.access_role).canReadFreeBusy
              ) {
                return {
                  subCalendarId: cal.id,
                  googleCalendarId: cal.googleCalendarId,
                  mode: "revoked",
                  horizonExtended: false,
                  upserted: 0,
                  tombstoned: 0,
                };
              }
              if (roleRetry === 0) {
                cal = {
                  ...cal,
                  accessRole: refreshedCal.access_role,
                  timeZone: refreshedCal.time_zone,
                };
                continue;
              }
              return {
                subCalendarId: cal.id,
                googleCalendarId: cal.googleCalendarId,
                mode: "error",
                horizonExtended: false,
                upserted: 0,
                tombstoned: 0,
                error: `Sync for calendar ${cal.googleCalendarId} was superseded by a concurrent invalidation.`,
              };
            }

            if (applied.unresolvedConflicts > 0) {
              return {
                subCalendarId: cal.id,
                googleCalendarId: cal.googleCalendarId,
                mode: "error",
                horizonExtended: false,
                upserted: applied.upserted,
                tombstoned: applied.tombstoned,
                error: `Unresolved concurrent edit conflict on calendar ${cal.googleCalendarId}.`,
              };
            }

            if (applied.blockedByPendingSplit) {
              return {
                subCalendarId: cal.id,
                googleCalendarId: cal.googleCalendarId,
                mode: "error",
                horizonExtended: false,
                upserted: applied.upserted,
                tombstoned: applied.tombstoned,
                error: `Sync token deferred for ${cal.googleCalendarId} while recurring split recovery is unresolved.`,
              };
            }

            return {
              subCalendarId: cal.id,
              googleCalendarId: cal.googleCalendarId,
              mode,
              horizonExtended: false,
              upserted: applied.upserted,
              tombstoned: applied.tombstoned,
            };
          } catch (err) {
            if (err instanceof MidSyncAccessDowngradeError && roleRetry === 0) {
              const newRole = err.observedAccessRole;
              await options.db.withTransaction(async (tx) => {
                await purgeDowngradedOrRevokedCalendarInTx(tx, {
                  subCalendarId: cal.id,
                  prevRole: cal.accessRole,
                  nextRole: newRole,
                  nowIso: window.nowIso,
                });
                const seq = await allocateNextChangeSeqInTx(tx, window.nowIso);
                await tx.run(
                  `UPDATE calendars
                   SET access_role = ?, change_seq = CAST(? AS INTEGER), updated_at = ?
                   WHERE id = ?`,
                  [newRole, seq, window.nowIso, cal.id],
                );
                await bumpMinValidSeqInTx(tx, window.nowIso);
              });
              cal = { ...cal, accessRole: newRole };
              continue;
            }

            if (err instanceof GoogleApiError && err.isAccessRevokedOrNotFound) {
              await options.db.withTransaction(async (tx) => {
                await purgeDowngradedOrRevokedCalendarInTx(tx, {
                  subCalendarId: cal.id,
                  prevRole: cal.accessRole,
                  nextRole: "none",
                  nowIso: window.nowIso,
                });
                const seq = await allocateNextChangeSeqInTx(tx, window.nowIso);
                await tx.run(
                  `UPDATE calendars
                   SET access_role = 'none', change_seq = CAST(? AS INTEGER), updated_at = ?
                   WHERE id = ?`,
                  [seq, window.nowIso, cal.id],
                );
                await bumpMinValidSeqInTx(tx, window.nowIso);
              });
              return {
                subCalendarId: cal.id,
                googleCalendarId: cal.googleCalendarId,
                mode: "revoked",
                horizonExtended: false,
                upserted: 0,
                tombstoned: 0,
                error: err.message,
              };
            }

            const msg = err instanceof Error ? err.message : "Calendar sync failed.";
            return {
              subCalendarId: cal.id,
              googleCalendarId: cal.googleCalendarId,
              mode: "error",
              horizonExtended: false,
              upserted: 0,
              tombstoned: 0,
              error: msg,
            };
          }
        }

        return null;
      };

      const summaries: StandaloneSyncCalendarSummary[] = [];
      for (const cal of calReconcile.calendars) {
        const res = await syncSingleCalendar(cal);
        if (res) {
          summaries.push(res);
        }
      }

      const firstError = summaries.find((s) => s.mode === "error" && s.error)?.error;
      const nextSyncError = firstError ? firstError.slice(0, 500) : null;
      const hadChanges =
        calReconcile.changed ||
        summaries.some((s) => s.upserted > 0 || s.tombstoned > 0 || s.mode === "revoked");
      const syncErrorChanged = (account.syncError ?? null) !== nextSyncError;
      const isInitialSync = account.lastSyncedAt === null && nextSyncError === null;

      await options.db.withTransaction(async (tx) => {
        if (hadChanges || syncErrorChanged || isInitialSync) {
          const nextSeq = await allocateNextChangeSeqInTx(tx, window.nowIso);
          await tx.run(
            `UPDATE accounts
             SET last_synced_at = CASE WHEN ? IS NULL THEN ? ELSE last_synced_at END,
                 sync_error = ?,
                 change_seq = CAST(? AS INTEGER),
                 updated_at = ?
             WHERE id = ?`,
            [nextSyncError, window.nowIso, nextSyncError, nextSeq, window.nowIso, accountId],
          );
        } else if (nextSyncError === null) {
          await tx.run(`UPDATE accounts SET last_synced_at = ? WHERE id = ?`, [
            window.nowIso,
            accountId,
          ]);
        }
        if (nextSyncError === null) {
          await tx.run(
            `UPDATE sync_meta SET last_synced_at = ?, updated_at = ? WHERE id = 1`,
            [window.nowIso, window.nowIso],
          );
        }
      });

      return {
        accountId,
        status: firstError ? "partial_error" : "synced",
        calendars: summaries,
        error: firstError,
      };
    },
    () => ({
      accountId,
      status: "skipped_locked",
      calendars: [],
    }),
  );
}

export async function syncAllStandaloneAccounts(
  options: StandaloneSyncOptions & { accountId?: string },
): Promise<StandaloneSyncAccountResult[]> {
  if (options.accountId) {
    return [await syncStandaloneAccount(options.accountId, options)];
  }
  const accounts = await options.db.listAccounts();
  const enabledGoogleAccounts = accounts.filter(
    (a) => a.enabled && (a.provider ?? "google") === "google",
  );
  const results: StandaloneSyncAccountResult[] = [];
  for (const acct of enabledGoogleAccounts) {
    results.push(await syncStandaloneAccount(acct.id, options));
  }
  return results;
}
