import { randomUUID } from "node:crypto";
import type {
  AttendeeRecord,
  CalendarEventRecord,
  EventStatus,
  ResponseStatus,
} from "../../types/calendar";
import { acquireGlobalSeqLock, type DbClient, type DbExecutor } from "../db/client";
import { bumpMinValidSeq, getCommittedWatermark, mapEventRow } from "../db/queries";
import {
  getGoogleEvent,
  GoogleApiError,
  type GoogleCalendarListItem,
  type GoogleEventItem,
  listGoogleCalendars,
  listGoogleEventsPage,
} from "../google/calendar-api";
import { extractConferenceUrl } from "../google/conference";
import {
  clearCachedGoogleAccessToken,
  getValidGoogleAccessToken,
} from "../google/oauth";
import { normalizeGoogleEventTiming } from "../google/timezone";

export class AccountNotFoundError extends Error {
  constructor(accountId: string) {
    super(`Account ${accountId} not found`);
    this.name = "AccountNotFoundError";
  }
}

export interface SyncAccountOptions {
  now?: Date;
  fetchFn?: typeof fetch;
  envelopeKey?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface SyncCalendarSummary {
  subCalendarId: string;
  googleCalendarId: string;
  mode: "incremental" | "full" | "410_recovery" | "revoked" | "error";
  upserted: number;
  tombstoned: number;
  error?: string;
}

export interface SyncAccountResult {
  accountId: string;
  status: "synced" | "partial_error" | "skipped_locked";
  calendars: SyncCalendarSummary[];
  error?: string;
}

const ACCESS_ROLE_RANK: Record<string, number> = {
  none: 0,
  freeBusyReader: 1,
  reader: 2,
  writer: 3,
  owner: 4,
};

export const SYNC_PAST_HORIZON_DAYS = 90;
export const SYNC_FORWARD_HORIZON_DAYS = 400;
export const SYNC_PAST_HORIZON_MS = SYNC_PAST_HORIZON_DAYS * 24 * 60 * 60 * 1000;
export const SYNC_FORWARD_HORIZON_MS = SYNC_FORWARD_HORIZON_DAYS * 24 * 60 * 60 * 1000;
const UPSERT_BATCH_CHUNK_SIZE = 200;

const inProcessAccountLocks = new Map<string, Promise<unknown>>();

function hashAccountLockKey(accountId: string): number {
  let hash = 553200;
  for (let i = 0; i < accountId.length; i += 1) {
    hash = ((hash << 5) - hash + accountId.charCodeAt(i)) | 0;
  }
  return hash;
}

async function withAccountSyncLock<T>(
  db: DbClient,
  accountId: string,
  fn: () => Promise<T>,
  onLocked: () => T,
): Promise<T> {
  const prior = inProcessAccountLocks.get(accountId) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = prior.then(() => gate);
  inProcessAccountLocks.set(accountId, chained);

  await prior;
  try {
    const releaseRemote = await db.tryAcquireRemoteSessionLock(hashAccountLockKey(accountId));
    if (!releaseRemote) {
      return onLocked();
    }
    try {
      return await fn();
    } finally {
      await releaseRemote();
    }
  } finally {
    releaseInProcess();
    if (inProcessAccountLocks.get(accountId) === chained) {
      inProcessAccountLocks.delete(accountId);
    }
  }
}

function normalizeResponseStatus(raw: string | undefined): ResponseStatus {
  if (raw === "accepted" || raw === "declined" || raw === "tentative" || raw === "needsAction") {
    return raw;
  }
  return "needsAction";
}

function normalizeEventStatus(raw: string | undefined): EventStatus {
  if (raw === "cancelled" || raw === "tentative" || raw === "confirmed") {
    return raw;
  }
  return "confirmed";
}

function normalizeAttendees(
  item: GoogleEventItem,
  accountEmail: string,
): { attendees: AttendeeRecord[]; selfResponseStatus: ResponseStatus | null } {
  const lowerAccountEmail = accountEmail.trim().toLowerCase();
  const validSource = (item.attendees ?? []).filter((att) => Boolean(att.email));
  const explicitSelfIdx = validSource.findIndex((att) => Boolean(att.self));
  const chosenSelfIdx =
    explicitSelfIdx !== -1
      ? explicitSelfIdx
      : validSource.findIndex((att) => att.email!.trim().toLowerCase() === lowerAccountEmail);

  let selfResponseStatus: ResponseStatus | null = null;
  const attendees: AttendeeRecord[] = [];

  for (let idx = 0; idx < validSource.length; idx += 1) {
    const att = validSource[idx];
    const responseStatus = normalizeResponseStatus(att.responseStatus);
    const isSelf = idx === chosenSelfIdx;
    if (isSelf) {
      selfResponseStatus = responseStatus;
    }
    attendees.push({
      email: att.email!,
      displayName: att.displayName ?? null,
      self: isSelf || undefined,
      organizer: att.organizer || undefined,
      responseStatus,
    });
  }

  return { attendees, selfResponseStatus };
}

function floorToWholeSecond(date: Date): Date {
  const copy = new Date(date.getTime());
  copy.setUTCMilliseconds(0);
  return copy;
}

export function computeRecoveryWindow(now: Date): { windowMin: Date; windowMax: Date } {
  const min = new Date(now.getTime() - SYNC_PAST_HORIZON_MS);
  const max = new Date(now.getTime() + SYNC_FORWARD_HORIZON_MS);
  return {
    windowMin: floorToWholeSecond(min),
    windowMax: floorToWholeSecond(max),
  };
}

export interface NormalizedGoogleEventWriteInput {
  accountId: string;
  accountEmail: string;
  subCalendarId: string;
  calendarTimeZone: string;
  item: GoogleEventItem;
}

interface PreparedGoogleEventRow {
  eventId: string;
  accountId: string;
  subCalendarId: string;
  googleEventId: string;
  iCalUid: string | null;
  status: EventStatus;
  title: string;
  description: string | null;
  location: string | null;
  htmlLink: string | null;
  conferenceUrl: string | null;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  windowStartAt: string | null;
  windowEndAt: string | null;
  timeZone: string | null;
  organizerEmail: string | null;
  selfResponseStatus: ResponseStatus | null;
  attendeesJson: string;
  recurringEventId: string | null;
  etag: string | null;
}

interface RawReturnedEventRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  sub_calendar_id: string;
  google_event_id: string;
  ical_uid: string | null;
  status: string;
  title: string;
  description: string | null;
  location: string | null;
  html_link: string | null;
  conference_url: string | null;
  start_iso: string;
  end_iso: string;
  is_all_day: boolean;
  time_zone: string | null;
  organizer_email: string | null;
  self_response_status: string | null;
  attendees: unknown;
  recurring_event_id: string | null;
  etag: string | null;
  deleted_at: string | Date | null;
  change_seq: string;
  updated_at: string | Date;
}

function prepareNormalizedGoogleEvent(
  params: NormalizedGoogleEventWriteInput,
): PreparedGoogleEventRow {
  const { accountId, accountEmail, subCalendarId, calendarTimeZone, item } = params;
  const timing = normalizeGoogleEventTiming(item.start, item.end, calendarTimeZone);
  const { attendees, selfResponseStatus } = normalizeAttendees(item, accountEmail);
  const status = normalizeEventStatus(item.status);
  const conferenceUrl = extractConferenceUrl(item);

  return {
    eventId: randomUUID(),
    accountId,
    subCalendarId,
    googleEventId: item.id,
    iCalUid: item.iCalUID ?? null,
    status,
    title: item.summary?.trim() || "(No title)",
    description: item.description ?? null,
    location: item.location ?? null,
    htmlLink: item.htmlLink ?? null,
    conferenceUrl,
    startIso: timing.startIso,
    endIso: timing.endIso,
    isAllDay: timing.isAllDay,
    windowStartAt: timing.windowStartAt,
    windowEndAt: timing.windowEndAt,
    timeZone: timing.timeZone,
    organizerEmail: item.organizer?.email ?? null,
    selfResponseStatus,
    attendeesJson: JSON.stringify(attendees),
    recurringEventId: item.recurringEventId ?? null,
    etag: item.etag ?? null,
  };
}

function deduplicatePreparedEventRows(
  rows: readonly PreparedGoogleEventRow[],
): PreparedGoogleEventRow[] {
  if (rows.length <= 1) {
    return [...rows];
  }
  const byTargetKey = new Map<string, PreparedGoogleEventRow>();
  for (const row of rows) {
    const key = `${row.subCalendarId}::${row.googleEventId}`;
    if (byTargetKey.has(key)) {
      // Delete and re-insert so final iteration order matches the latest duplicate occurrence.
      byTargetKey.delete(key);
    }
    byTargetKey.set(key, row);
  }
  return Array.from(byTargetKey.values());
}

async function executePreparedEventsUpsertBatch(
  tx: DbExecutor,
  rows: readonly PreparedGoogleEventRow[],
  options: { returnRecords?: boolean } = {},
): Promise<CalendarEventRecord[]> {
  const deduped = deduplicatePreparedEventRows(rows);
  if (deduped.length === 0) {
    return [];
  }
  const returnRecords = options.returnRecords ?? true;
  const returnedByKey = returnRecords ? new Map<string, CalendarEventRecord>() : null;

  for (let offset = 0; offset < deduped.length; offset += UPSERT_BATCH_CHUNK_SIZE) {
    const chunk = deduped.slice(offset, offset + UPSERT_BATCH_CHUNK_SIZE);
    const valuesSql: string[] = [];
    const params: unknown[] = [];

    for (let i = 0; i < chunk.length; i += 1) {
      const r = chunk[i];
      const base = i * 22;
      valuesSql.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, ` +
          `$${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, ` +
          `$${base + 15}::timestamptz, $${base + 16}::timestamptz, $${base + 17}, $${base + 18}, $${base + 19}, ` +
          `$${base + 20}::jsonb, $${base + 21}, $${base + 22}, NULL, nextval('global_change_seq'), NOW())`,
      );
      params.push(
        r.eventId,
        r.accountId,
        r.subCalendarId,
        r.googleEventId,
        r.iCalUid,
        r.status,
        r.title,
        r.description,
        r.location,
        r.htmlLink,
        r.conferenceUrl,
        r.startIso,
        r.endIso,
        r.isAllDay,
        r.windowStartAt,
        r.windowEndAt,
        r.timeZone,
        r.organizerEmail,
        r.selfResponseStatus,
        r.attendeesJson,
        r.recurringEventId,
        r.etag,
      );
    }

    const returningClause = returnRecords
      ? `RETURNING id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
                   description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
                   time_zone, organizer_email, self_response_status, attendees, recurring_event_id,
                   etag, deleted_at, change_seq::text AS change_seq, updated_at`
      : "";

    const sql = `
      INSERT INTO events (
        id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
        description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
        window_start_at, window_end_at, time_zone, organizer_email, self_response_status,
        attendees, recurring_event_id, etag, deleted_at, change_seq, updated_at
      )
      VALUES ${valuesSql.join(",\n")}
      ON CONFLICT (sub_calendar_id, google_event_id) DO UPDATE
      SET ical_uid = EXCLUDED.ical_uid,
          status = EXCLUDED.status,
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          location = EXCLUDED.location,
          html_link = EXCLUDED.html_link,
          conference_url = EXCLUDED.conference_url,
          start_iso = EXCLUDED.start_iso,
          end_iso = EXCLUDED.end_iso,
          is_all_day = EXCLUDED.is_all_day,
          window_start_at = EXCLUDED.window_start_at,
          window_end_at = EXCLUDED.window_end_at,
          time_zone = EXCLUDED.time_zone,
          organizer_email = EXCLUDED.organizer_email,
          self_response_status = EXCLUDED.self_response_status,
          attendees = EXCLUDED.attendees,
          recurring_event_id = EXCLUDED.recurring_event_id,
          etag = EXCLUDED.etag,
          deleted_at = NULL,
          change_seq = nextval('global_change_seq'),
          updated_at = NOW()
      ${returningClause}
    `;

    if (returnRecords && returnedByKey) {
      const res = await tx.query<RawReturnedEventRow>(sql, params);
      for (const row of res.rows) {
        returnedByKey.set(`${row.sub_calendar_id}::${row.google_event_id}`, mapEventRow(row));
      }
    } else {
      await tx.query(sql, params);
    }
  }

  if (!returnRecords || !returnedByKey) {
    return [];
  }
  const ordered: CalendarEventRecord[] = [];
  for (const r of deduped) {
    const mapped = returnedByKey.get(`${r.subCalendarId}::${r.googleEventId}`);
    if (mapped) {
      ordered.push(mapped);
    }
  }
  return ordered;
}

export async function upsertNormalizedGoogleEventsBatch(
  tx: DbExecutor,
  inputs: readonly NormalizedGoogleEventWriteInput[],
  options: { returnRecords?: boolean } = {},
): Promise<CalendarEventRecord[]> {
  if (inputs.length === 0) {
    return [];
  }
  const prepared = inputs.map(prepareNormalizedGoogleEvent);
  return executePreparedEventsUpsertBatch(tx, prepared, options);
}

export async function upsertNormalizedGoogleEvent(
  tx: DbExecutor,
  params: NormalizedGoogleEventWriteInput,
): Promise<CalendarEventRecord> {
  const [saved] = await executePreparedEventsUpsertBatch(
    tx,
    [prepareNormalizedGoogleEvent(params)],
    { returnRecords: true },
  );
  return saved;
}

export async function tombstoneEventsBatch(
  tx: DbExecutor,
  subCalendarId: string,
  googleEventIds: readonly string[],
): Promise<number> {
  const uniqueIds = Array.from(new Set(googleEventIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return 0;
  }
  const res = await tx.query<{ id: string }>(
    `UPDATE events
     SET status = 'cancelled',
         deleted_at = COALESCE(deleted_at, NOW()),
         change_seq = nextval('global_change_seq'),
         updated_at = NOW()
     WHERE sub_calendar_id = $1
       AND google_event_id = ANY($2::text[])
       AND (deleted_at IS NULL OR status <> 'cancelled')
     RETURNING id`,
    [subCalendarId, uniqueIds],
  );
  return res.rows.length;
}

export async function tombstoneEvent(
  tx: DbExecutor,
  subCalendarId: string,
  googleEventId: string,
): Promise<boolean> {
  return (await tombstoneEventsBatch(tx, subCalendarId, [googleEventId])) > 0;
}

interface StoredCalendarState {
  id: string;
  googleCalendarId: string;
  accessRole: string;
  timeZone: string;
}

async function reconcileCalendarList(
  db: DbClient,
  accountId: string,
  googleCalendars: GoogleCalendarListItem[],
): Promise<{ calendars: StoredCalendarState[]; changed: boolean }> {
  interface ExistingCalendarRow extends Record<string, unknown> {
    id: string;
    google_calendar_id: string;
    summary: string;
    is_primary: boolean;
    access_role: string;
    time_zone: string;
  }

  const normalizedIncoming: Array<{
    googleCalendarId: string;
    accessRole: string;
    summary: string;
    isPrimary: boolean;
    defaultVisible: boolean;
    timeZone: string;
  }> = [];
  const activeGoogleIds = new Set<string>();
  for (const cal of googleCalendars) {
    if (!cal.id || cal.deleted || activeGoogleIds.has(cal.id)) {
      continue;
    }
    activeGoogleIds.add(cal.id);
    const isPrimary = Boolean(cal.primary);
    normalizedIncoming.push({
      googleCalendarId: cal.id,
      accessRole: cal.accessRole ?? "reader",
      summary: cal.summaryOverride ?? cal.summary ?? cal.id,
      isPrimary,
      defaultVisible: isPrimary ? true : cal.selected !== false,
      timeZone: cal.timeZone ?? "UTC",
    });
  }

  // Fast lock-free read check: skip acquiring the global write lock when calendar metadata is unchanged.
  const preExistingRes = await db.query<ExistingCalendarRow>(
    `SELECT id, google_calendar_id, summary, is_primary, access_role, time_zone
     FROM calendars WHERE account_id = $1`,
    [accountId],
  );
  if (preExistingRes.rows.length === normalizedIncoming.length) {
    const preByGoogleId = new Map(preExistingRes.rows.map((r) => [r.google_calendar_id, r]));
    let anyDiff = false;
    const unchangedCalendars: StoredCalendarState[] = [];
    for (const cal of normalizedIncoming) {
      const prev = preByGoogleId.get(cal.googleCalendarId);
      if (
        !prev ||
        prev.summary !== cal.summary ||
        Boolean(prev.is_primary) !== cal.isPrimary ||
        prev.access_role !== cal.accessRole ||
        prev.time_zone !== cal.timeZone
      ) {
        anyDiff = true;
        break;
      }
      unchangedCalendars.push({
        id: prev.id,
        googleCalendarId: prev.google_calendar_id,
        accessRole: prev.access_role,
        timeZone: prev.time_zone,
      });
    }
    if (!anyDiff) {
      return { calendars: unchangedCalendars, changed: false };
    }
  }

  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);

    const existingRes = await tx.query<ExistingCalendarRow>(
      `SELECT id, google_calendar_id, summary, is_primary, access_role, time_zone
       FROM calendars WHERE account_id = $1`,
      [accountId],
    );
    const existingByGoogleId = new Map(existingRes.rows.map((r) => [r.google_calendar_id, r]));

    const activeCalendars: StoredCalendarState[] = [];
    let needsReset = false;
    let changed = false;

    for (const cal of normalizedIncoming) {
      const prev = existingByGoogleId.get(cal.googleCalendarId);
      if (prev) {
        const prevRank = ACCESS_ROLE_RANK[prev.access_role] ?? 2;
        const nextRank = ACCESS_ROLE_RANK[cal.accessRole] ?? 2;
        const lostPrivateEventAccess =
          nextRank < prevRank && (nextRank <= 1 || (prevRank >= 3 && nextRank <= 2));
        if (lostPrivateEventAccess) {
          // Access downgraded (e.g. writer -> reader or any -> freeBusyReader): purge cached details and reset clients.
          await tx.query(`DELETE FROM events WHERE sub_calendar_id = $1`, [prev.id]);
          await tx.query(
            `UPDATE sync_cursors SET sync_token = NULL, updated_at = NOW() WHERE sub_calendar_id = $1`,
            [prev.id],
          );
          needsReset = true;
          changed = true;
        }

        const metadataUnchanged =
          prev.summary === cal.summary &&
          Boolean(prev.is_primary) === cal.isPrimary &&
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
      const calId = prev?.id ?? randomUUID();
      const upsertRes = await tx.query<{
        id: string;
        google_calendar_id: string;
        access_role: string;
        time_zone: string;
      }>(
        `INSERT INTO calendars (
           id, account_id, google_calendar_id, summary, is_primary, access_role,
           visible, muted, time_zone, change_seq, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, nextval('global_change_seq'), NOW())
         ON CONFLICT (account_id, google_calendar_id) DO UPDATE
         SET summary = EXCLUDED.summary,
             is_primary = EXCLUDED.is_primary,
             access_role = EXCLUDED.access_role,
             time_zone = EXCLUDED.time_zone,
             change_seq = nextval('global_change_seq'),
             updated_at = NOW()
         RETURNING id, google_calendar_id, access_role, time_zone`,
        [
          calId,
          accountId,
          cal.googleCalendarId,
          cal.summary,
          cal.isPrimary,
          cal.accessRole,
          cal.defaultVisible,
          cal.timeZone,
        ],
      );

      const saved = upsertRes.rows[0];
      activeCalendars.push({
        id: saved.id,
        googleCalendarId: saved.google_calendar_id,
        accessRole: saved.access_role,
        timeZone: saved.time_zone,
      });
    }

    for (const prev of existingRes.rows) {
      if (!activeGoogleIds.has(prev.google_calendar_id)) {
        await tx.query(`DELETE FROM calendars WHERE id = $1`, [prev.id]);
        needsReset = true;
        changed = true;
      }
    }

    if (needsReset) {
      await bumpMinValidSeq(tx);
    }

    return { calendars: activeCalendars, changed };
  });
}

async function fetchAllWindowEvents(
  accessToken: string,
  googleCalendarId: string,
  windowMinIso: string,
  windowMaxIso: string,
  showDeleted: boolean,
  fetchFn: typeof fetch,
): Promise<{ items: GoogleEventItem[]; nextSyncToken: string | null }> {
  const items: GoogleEventItem[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  do {
    const page = await listGoogleEventsPage(
      accessToken,
      googleCalendarId,
      {
        mode: "window",
        timeMin: windowMinIso,
        timeMax: windowMaxIso,
        showDeleted,
        pageToken,
      },
      fetchFn,
    );
    items.push(...page.items);
    pageToken = page.nextPageToken;
    if (!pageToken && page.nextSyncToken) {
      nextSyncToken = page.nextSyncToken;
    }
  } while (pageToken);

  return { items, nextSyncToken };
}

async function fetchAllIncrementalEvents(
  accessToken: string,
  googleCalendarId: string,
  syncToken: string,
  fetchFn: typeof fetch,
): Promise<{ items: GoogleEventItem[]; nextSyncToken: string | null }> {
  const items: GoogleEventItem[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  do {
    const page = await listGoogleEventsPage(
      accessToken,
      googleCalendarId,
      {
        mode: "incremental",
        syncToken,
        pageToken,
      },
      fetchFn,
    );
    items.push(...page.items);
    pageToken = page.nextPageToken;
    if (!pageToken && page.nextSyncToken) {
      nextSyncToken = page.nextSyncToken;
    }
  } while (pageToken);

  return { items, nextSyncToken };
}

function deduplicateGoogleEventItems(items: readonly GoogleEventItem[]): GoogleEventItem[] {
  if (items.length === 0) {
    return [];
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

function isRecurringItemBeyondHorizon(
  prepared: PreparedGoogleEventRow,
  horizonMaxMs: number,
): boolean {
  if (!prepared.recurringEventId || !prepared.windowStartAt) {
    return false;
  }
  const startMs = Date.parse(prepared.windowStartAt);
  return Number.isFinite(startMs) && startMs > horizonMaxMs;
}

async function upsertSyncCursorRow(
  exec: DbExecutor,
  params: {
    subCalendarId: string;
    accountId: string;
    nextSyncToken: string;
    windowMinIso: string | null;
    windowMaxIso: string | null;
  },
): Promise<void> {
  await exec.query(
    `INSERT INTO sync_cursors (
       sub_calendar_id, account_id, sync_token, window_min, window_max, last_synced_at, updated_at
     )
     VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, NOW(), NOW())
     ON CONFLICT (sub_calendar_id) DO UPDATE
     SET sync_token = EXCLUDED.sync_token,
         window_min = COALESCE(EXCLUDED.window_min, sync_cursors.window_min),
         window_max = COALESCE(EXCLUDED.window_max, sync_cursors.window_max),
         last_synced_at = NOW(),
         updated_at = NOW()`,
    [
      params.subCalendarId,
      params.accountId,
      params.nextSyncToken,
      params.windowMinIso,
      params.windowMaxIso,
    ],
  );
}

async function applySyncedCalendarPages(
  db: DbClient,
  params: {
    accountId: string;
    accountEmail: string;
    calendar: StoredCalendarState;
    items: GoogleEventItem[];
    isFullRecovery: boolean;
    windowMinIso: string | null;
    windowMaxIso: string | null;
    nextSyncToken: string | null;
    syncStartSeq: bigint;
    horizonMaxMs: number;
    accessToken: string;
    fetchFn: typeof fetch;
  },
): Promise<{ upserted: number; tombstoned: number; unresolvedConflicts: number }> {
  let upserted = 0;
  let tombstoned = 0;

  if (params.isFullRecovery && !params.nextSyncToken) {
    throw new Error("Incomplete full recovery response: missing nextSyncToken");
  }

  const dedupedItems = deduplicateGoogleEventItems(params.items);

  // Fast 0-item incremental sync path: advance sync_cursors without acquiring the global sequence lock
  // or scanning existing events in the sub-calendar.
  if (!params.isFullRecovery && dedupedItems.length === 0) {
    if (params.nextSyncToken) {
      await upsertSyncCursorRow(db, {
        subCalendarId: params.calendar.id,
        accountId: params.accountId,
        nextSyncToken: params.nextSyncToken,
        windowMinIso: params.windowMinIso,
        windowMaxIso: params.windowMaxIso,
      });
    }
    return { upserted: 0, tombstoned: 0, unresolvedConflicts: 0 };
  }

  // Pre-normalize event payloads outside the global write lock to minimize lock hold time.
  type PreprocessedSyncItem =
    | { kind: "cancelled"; googleEventId: string }
    | {
        kind: "active";
        googleEventId: string;
        prepared: PreparedGoogleEventRow;
        beyondHorizon: boolean;
      };

  const preprocessed: PreprocessedSyncItem[] = [];
  const incomingGoogleIds: string[] = [];
  const seenGoogleIds = new Set<string>();

  for (const item of dedupedItems) {
    seenGoogleIds.add(item.id);
    incomingGoogleIds.push(item.id);
    if (item.status === "cancelled") {
      preprocessed.push({ kind: "cancelled", googleEventId: item.id });
    } else {
      const prepared = prepareNormalizedGoogleEvent({
        accountId: params.accountId,
        accountEmail: params.accountEmail,
        subCalendarId: params.calendar.id,
        calendarTimeZone: params.calendar.timeZone,
        item,
      });
      preprocessed.push({
        kind: "active",
        googleEventId: item.id,
        prepared,
        beyondHorizon: isRecurringItemBeyondHorizon(prepared, params.horizonMaxMs),
      });
    }
  }

  const conflictedIds = await db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const conflicts: string[] = [];

    const existingRows =
      incomingGoogleIds.length > 0
        ? await tx.query<{
            google_event_id: string;
            change_seq: string;
            etag: string | null;
            deleted_at: string | Date | null;
          }>(
            `SELECT google_event_id, change_seq::text AS change_seq, etag, deleted_at
             FROM events
             WHERE sub_calendar_id = $1
               AND google_event_id = ANY($2::text[])`,
            [params.calendar.id, incomingGoogleIds],
          )
        : { rows: [] };

    const existingByGoogleId = new Map(
      existingRows.rows.map((r) => [
        r.google_event_id,
        {
          seq: BigInt(r.change_seq),
          etag: r.etag,
          deletedAt: r.deleted_at,
        },
      ]),
    );

    const toTombstoneIds: string[] = [];
    const toUpsertRows: PreparedGoogleEventRow[] = [];

    for (const entry of preprocessed) {
      const existing = existingByGoogleId.get(entry.googleEventId);
      // Always check concurrent writeback conflict before applying horizon skips or tombstones.
      if (existing !== undefined && existing.seq > params.syncStartSeq) {
        conflicts.push(entry.googleEventId);
        continue;
      }

      if (entry.kind === "cancelled") {
        if (existing) {
          toTombstoneIds.push(entry.googleEventId);
        }
        continue;
      }

      if (entry.beyondHorizon) {
        if (existing && existing.deletedAt === null) {
          // A previously stored near-term recurring occurrence moved beyond the +400d horizon:
          // tombstone its local row so the old slot does not remain as a stale ghost.
          toTombstoneIds.push(entry.googleEventId);
        }
        continue;
      }

      if (
        existing &&
        existing.deletedAt === null &&
        existing.etag !== null &&
        Boolean(entry.prepared.etag) &&
        existing.etag === entry.prepared.etag
      ) {
        continue;
      }
      toUpsertRows.push(entry.prepared);
    }

    if (params.isFullRecovery && params.windowMinIso && params.windowMaxIso) {
      const candidates = await tx.query<{
        google_event_id: string;
        change_seq: string;
      }>(
        `SELECT google_event_id, change_seq::text AS change_seq
         FROM events
         WHERE sub_calendar_id = $1
           AND deleted_at IS NULL
           AND status <> 'cancelled'
           AND window_end_at IS NOT NULL
           AND window_start_at IS NOT NULL
           AND window_end_at > $2::timestamptz
           AND window_start_at < $3::timestamptz`,
        [params.calendar.id, params.windowMinIso, params.windowMaxIso],
      );

      for (const row of candidates.rows) {
        if (seenGoogleIds.has(row.google_event_id)) {
          continue;
        }
        if (BigInt(row.change_seq) > params.syncStartSeq) {
          // Locally written/edited during this scan; resolve by re-fetching before advancing token.
          conflicts.push(row.google_event_id);
          continue;
        }
        toTombstoneIds.push(row.google_event_id);
      }
    }

    if (toTombstoneIds.length > 0) {
      tombstoned += await tombstoneEventsBatch(tx, params.calendar.id, toTombstoneIds);
    }
    if (toUpsertRows.length > 0) {
      await executePreparedEventsUpsertBatch(tx, toUpsertRows, { returnRecords: false });
      upserted += toUpsertRows.length;
    }

    if (conflicts.length === 0 && params.nextSyncToken) {
      await upsertSyncCursorRow(tx, {
        subCalendarId: params.calendar.id,
        accountId: params.accountId,
        nextSyncToken: params.nextSyncToken,
        windowMinIso: params.windowMinIso,
        windowMaxIso: params.windowMaxIso,
      });
    }

    return Array.from(new Set(conflicts));
  });

  if (conflictedIds.length > 0) {
    let remaining = [...conflictedIds];
    for (let attempt = 0; attempt < 2 && remaining.length > 0; attempt += 1) {
      const nextRemaining: string[] = [];
      for (const googleEventId of remaining) {
        const refetchStartSeq = BigInt((await getCommittedWatermark(db)).cursor);
        let freshItem: GoogleEventItem | null = null;
        let deletedOnGoogle = false;
        try {
          freshItem = await getGoogleEvent(
            params.accessToken,
            params.calendar.googleCalendarId,
            googleEventId,
            params.fetchFn,
          );
          if (freshItem.status === "cancelled") {
            deletedOnGoogle = true;
          }
        } catch (err) {
          if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
            deletedOnGoogle = true;
          } else {
            nextRemaining.push(googleEventId);
            continue;
          }
        }

        const preparedFresh =
          !deletedOnGoogle && freshItem
            ? prepareNormalizedGoogleEvent({
                accountId: params.accountId,
                accountEmail: params.accountEmail,
                subCalendarId: params.calendar.id,
                calendarTimeZone: params.calendar.timeZone,
                item: freshItem,
              })
            : null;
        const freshBeyondHorizon =
          preparedFresh !== null && isRecurringItemBeyondHorizon(preparedFresh, params.horizonMaxMs);

        const resolved = await db.withTransaction(async (tx) => {
          await acquireGlobalSeqLock(tx);
          const check = await tx.query<{
            change_seq: string;
            deleted_at: string | Date | null;
          }>(
            `SELECT change_seq::text AS change_seq, deleted_at
             FROM events
             WHERE sub_calendar_id = $1 AND google_event_id = $2`,
            [params.calendar.id, googleEventId],
          );
          const currentRow = check.rows[0];
          const currentSeq = currentRow ? BigInt(currentRow.change_seq) : 0n;
          if (currentSeq > refetchStartSeq) {
            return false;
          }
          if (deletedOnGoogle || freshBeyondHorizon) {
            if (currentRow && currentRow.deleted_at === null) {
              if (await tombstoneEvent(tx, params.calendar.id, googleEventId)) {
                tombstoned += 1;
              }
            }
          } else if (preparedFresh) {
            await executePreparedEventsUpsertBatch(tx, [preparedFresh], { returnRecords: false });
            upserted += 1;
          }
          return true;
        });

        if (!resolved) {
          nextRemaining.push(googleEventId);
        }
      }
      remaining = nextRemaining;
    }

    if (remaining.length === 0 && params.nextSyncToken) {
      await upsertSyncCursorRow(db, {
        subCalendarId: params.calendar.id,
        accountId: params.accountId,
        nextSyncToken: params.nextSyncToken,
        windowMinIso: params.windowMinIso,
        windowMaxIso: params.windowMaxIso,
      });
    }
    return { upserted, tombstoned, unresolvedConflicts: remaining.length };
  }

  return { upserted, tombstoned, unresolvedConflicts: 0 };
}

export async function syncAccount(
  db: DbClient,
  accountId: string,
  options: SyncAccountOptions = {},
): Promise<SyncAccountResult> {
  return withAccountSyncLock<SyncAccountResult>(
    db,
    accountId,
    async () => {
      const fetchFn = options.fetchFn ?? fetch;
      const now = options.now ?? new Date();

      const acctRes = await db.query<{
        id: string;
        email: string;
        last_synced_at: string | Date | null;
        sync_error: string | null;
      }>(`SELECT id, email, last_synced_at, sync_error FROM accounts WHERE id = $1`, [accountId]);
      if (acctRes.rows.length === 0) {
        throw new AccountNotFoundError(accountId);
      }
      const acctRow = acctRes.rows[0];
      const accountEmail = acctRow.email;

      let accessToken: string;
      let googleCalendars: GoogleCalendarListItem[];
      let syncStartSeq: bigint;
      try {
        accessToken = await getValidGoogleAccessToken(db, accountId, {
          fetchFn,
          envelopeKey: options.envelopeKey,
          clientId: options.clientId,
          clientSecret: options.clientSecret,
        });
        syncStartSeq = BigInt((await getCommittedWatermark(db)).cursor);
        try {
          googleCalendars = await listGoogleCalendars(accessToken, fetchFn);
        } catch (err) {
          if (err instanceof GoogleApiError && err.status === 401) {
            clearCachedGoogleAccessToken(accountId);
            accessToken = await getValidGoogleAccessToken(db, accountId, {
              forceRefresh: true,
              fetchFn,
              envelopeKey: options.envelopeKey,
              clientId: options.clientId,
              clientSecret: options.clientSecret,
            });
            googleCalendars = await listGoogleCalendars(accessToken, fetchFn);
          } else {
            throw err;
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to list Google calendars";
        await db.withTransaction(async (tx) => {
          await acquireGlobalSeqLock(tx);
          await tx.query(
            `UPDATE accounts
             SET sync_error = $2,
                 change_seq = nextval('global_change_seq'),
                 updated_at = NOW()
             WHERE id = $1`,
            [accountId, message.slice(0, 500)],
          );
        });
        return {
          accountId,
          status: "partial_error",
          calendars: [],
          error: message,
        };
      }

      const calendarReconcile = await reconcileCalendarList(db, accountId, googleCalendars);
      const activeCalendars = calendarReconcile.calendars;
      const horizonMaxMs = computeRecoveryWindow(now).windowMax.getTime();
      const calendarConcurrency = db.driver === "pg" ? 3 : 1;

      const syncOneSubCalendar = async (
        cal: (typeof activeCalendars)[number],
      ): Promise<SyncCalendarSummary | null> => {
        if ((ACCESS_ROLE_RANK[cal.accessRole] ?? 2) === 0) {
          return null;
        }

        const cursorRes = await db.query<{
          sync_token: string | null;
          window_min: string | Date | null;
          window_max: string | Date | null;
        }>(
          `SELECT sync_token, window_min, window_max
           FROM sync_cursors
           WHERE sub_calendar_id = $1`,
          [cal.id],
        );
        const existingCursor = cursorRes.rows[0];
        let syncMode: SyncCalendarSummary["mode"] = existingCursor?.sync_token
          ? "incremental"
          : "full";

        try {
          if (existingCursor?.sync_token) {
            try {
              const incResult = await fetchAllIncrementalEvents(
                accessToken,
                cal.googleCalendarId,
                existingCursor.sync_token,
                fetchFn,
              );

              // Extend rolling 365-day horizon when window_max trails by > 24h so newly entering events appear.
              const rolling = computeRecoveryWindow(now);
              const prevMax = existingCursor.window_max ? new Date(existingCursor.window_max) : null;
              let horizonItems: GoogleEventItem[] = [];
              let updatedWindowMaxIso: string | null = null;
              if (prevMax && rolling.windowMax.getTime() - prevMax.getTime() > 24 * 60 * 60 * 1000) {
                const horizonFetch = await fetchAllWindowEvents(
                  accessToken,
                  cal.googleCalendarId,
                  floorToWholeSecond(prevMax).toISOString(),
                  rolling.windowMax.toISOString(),
                  false,
                  fetchFn,
                );
                horizonItems = horizonFetch.items;
                updatedWindowMaxIso = rolling.windowMax.toISOString();
              }

              const applied = await applySyncedCalendarPages(db, {
                accountId,
                accountEmail,
                calendar: cal,
                items: [...incResult.items, ...horizonItems],
                isFullRecovery: false,
                windowMinIso: existingCursor.window_min
                  ? new Date(existingCursor.window_min).toISOString()
                  : null,
                windowMaxIso:
                  updatedWindowMaxIso ??
                  (existingCursor.window_max
                    ? new Date(existingCursor.window_max).toISOString()
                    : null),
                nextSyncToken: incResult.nextSyncToken,
                syncStartSeq,
                horizonMaxMs,
                accessToken,
                fetchFn,
              });

              if (applied.unresolvedConflicts > 0) {
                const conflictMsg = `Unresolved concurrent edit conflict on calendar ${cal.googleCalendarId}`;
                return {
                  subCalendarId: cal.id,
                  googleCalendarId: cal.googleCalendarId,
                  mode: "error",
                  upserted: applied.upserted,
                  tombstoned: applied.tombstoned,
                  error: conflictMsg,
                };
              }
              return {
                subCalendarId: cal.id,
                googleCalendarId: cal.googleCalendarId,
                mode: "incremental",
                upserted: applied.upserted,
                tombstoned: applied.tombstoned,
              };
            } catch (err) {
              if (!(err instanceof GoogleApiError && err.isSyncTokenExpired)) {
                throw err;
              }
              syncMode = "410_recovery";
            }
          }

          const { windowMin, windowMax } = computeRecoveryWindow(now);
          const windowMinIso = windowMin.toISOString();
          const windowMaxIso = windowMax.toISOString();

          const fullResult = await fetchAllWindowEvents(
            accessToken,
            cal.googleCalendarId,
            windowMinIso,
            windowMaxIso,
            true,
            fetchFn,
          );

          const applied = await applySyncedCalendarPages(db, {
            accountId,
            accountEmail,
            calendar: cal,
            items: fullResult.items,
            isFullRecovery: true,
            windowMinIso,
            windowMaxIso,
            nextSyncToken: fullResult.nextSyncToken,
            syncStartSeq,
            horizonMaxMs,
            accessToken,
            fetchFn,
          });

          if (applied.unresolvedConflicts > 0) {
            const conflictMsg = `Unresolved concurrent edit conflict on calendar ${cal.googleCalendarId}`;
            return {
              subCalendarId: cal.id,
              googleCalendarId: cal.googleCalendarId,
              mode: "error",
              upserted: applied.upserted,
              tombstoned: applied.tombstoned,
              error: conflictMsg,
            };
          }
          return {
            subCalendarId: cal.id,
            googleCalendarId: cal.googleCalendarId,
            mode: syncMode,
            upserted: applied.upserted,
            tombstoned: applied.tombstoned,
          };
        } catch (err) {
          if (err instanceof GoogleApiError && err.isAccessRevokedOrNotFound) {
            await db.withTransaction(async (tx) => {
              await acquireGlobalSeqLock(tx);
              await tx.query(`DELETE FROM events WHERE sub_calendar_id = $1`, [cal.id]);
              await tx.query(
                `UPDATE calendars
                 SET access_role = 'none',
                     change_seq = nextval('global_change_seq'),
                     updated_at = NOW()
                 WHERE id = $1`,
                [cal.id],
              );
              await tx.query(
                `UPDATE sync_cursors SET sync_token = NULL, updated_at = NOW() WHERE sub_calendar_id = $1`,
                [cal.id],
              );
              await bumpMinValidSeq(tx);
            });
            return {
              subCalendarId: cal.id,
              googleCalendarId: cal.googleCalendarId,
              mode: "revoked",
              upserted: 0,
              tombstoned: 0,
              error: err.message,
            };
          }

          const msg = err instanceof Error ? err.message : "Calendar sync failed";
          return {
            subCalendarId: cal.id,
            googleCalendarId: cal.googleCalendarId,
            mode: "error",
            upserted: 0,
            tombstoned: 0,
            error: msg,
          };
        }
      };

      const rawSummaries = await mapWithConcurrency(
        activeCalendars,
        calendarConcurrency,
        syncOneSubCalendar,
      );
      const summaries = rawSummaries.filter((s): s is SyncCalendarSummary => s !== null);
      const firstError = summaries.find((s) => s.mode === "error" && s.error)?.error;
      const nextSyncError = firstError ? firstError.slice(0, 500) : null;
      const hadCalendarOrEventChanges =
        calendarReconcile.changed ||
        summaries.some((s) => s.upserted > 0 || s.tombstoned > 0 || s.mode === "revoked");
      const syncErrorChanged = (acctRow.sync_error ?? null) !== nextSyncError;
      const isInitialSuccessfulSync = acctRow.last_synced_at === null && nextSyncError === null;

      if (hadCalendarOrEventChanges || syncErrorChanged || isInitialSuccessfulSync) {
        await db.withTransaction(async (tx) => {
          await acquireGlobalSeqLock(tx);
          await tx.query(
            `UPDATE accounts
             SET last_synced_at = CASE WHEN $2::text IS NULL THEN NOW() ELSE last_synced_at END,
                 sync_error = $2,
                 change_seq = nextval('global_change_seq'),
                 updated_at = NOW()
             WHERE id = $1`,
            [accountId, nextSyncError],
          );
        });
      } else if (nextSyncError === null) {
        // Record fresh last_synced_at without advancing global_change_seq on an unchanged idle sync.
        await db.query(`UPDATE accounts SET last_synced_at = NOW() WHERE id = $1`, [accountId]);
      }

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

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function syncAllAccounts(
  db: DbClient,
  options: SyncAccountOptions & { accountId?: string } = {},
): Promise<SyncAccountResult[]> {
  if (options.accountId) {
    return [await syncAccount(db, options.accountId, options)];
  }
  const res = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE enabled = TRUE ORDER BY created_at ASC, id ASC`,
  );
  const accountConcurrency = db.driver === "pg" ? 2 : 1;
  return mapWithConcurrency(res.rows, accountConcurrency, (row) =>
    syncAccount(db, row.id, options),
  );
}
