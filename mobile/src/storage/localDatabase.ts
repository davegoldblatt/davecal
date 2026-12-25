import { compareChangeSeq } from "@/client/cache/seq";
import { clampNDays } from "@/client/layout/dateGrid";
import { isValidIanaTimeZone } from "@/client/slots/timezones";
import {
  ACCOUNT_COLOR_PALETTE,
  type AccountRecord,
  type AttendeeRecord,
  type BootstrapResponse,
  type CalendarEventRecord,
  type CalendarProvider,
  type CalendarViewMode,
  type DeltasResponse,
  type EventStatus,
  type PatchAccountRequest,
  type ResponseStatus,
  type SubCalendarRecord,
} from "@/types/calendar";
import { WritebackError } from "../engine/errors";
import {
  didLoseCachedEventVisibility,
  getCalendarAccessCapabilities,
} from "../engine/permissions";
import { isValidThemeId, type ThemeId } from "../theme/nativeTheme";
import {
  type ConnectionTarget,
  runBootDatabaseMigrations,
  runCalendarDatabaseMigrations,
} from "./migrations";
import type { SqliteDriver, SqliteExecutor } from "./sqliteDriver";

export const MAX_SQLITE_INT64 = 9_223_372_036_854_775_807n;

export class StaleSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleSnapshotError";
  }
}

export class CloudBootstrapRequiredError extends Error {
  constructor(message = "Cloud snapshot is uninitialized or invalidated; full bootstrap required.") {
    super(message);
    this.name = "CloudBootstrapRequiredError";
  }
}

export function parseInt64Cursor(raw: string, label = "cursor"): bigint {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new RangeError(`Invalid ${label} "${String(raw)}": expected non-negative decimal integer.`);
  }
  const value = BigInt(raw);
  if (value < 0n || value > MAX_SQLITE_INT64) {
    throw new RangeError(`Out-of-range ${label} "${raw}": exceeds signed 64-bit SQLite integer.`);
  }
  return value;
}

export function normalizeInt64Cursor(raw: string, label = "cursor"): string {
  return parseInt64Cursor(raw, label).toString();
}

export function deriveDefaultAccountShortLabel(
  email: string,
  displayName: string | undefined,
  usedLabels: ReadonlySet<string>,
): string {
  const lowerEmail = email.toLowerCase();
  const domain = lowerEmail.split("@")[1] ?? "";
  let base: string;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    base = usedLabels.has("Personal") ? (lowerEmail.split("@")[0] ?? "Personal") : "Personal";
  } else {
    const domainRoot = domain.split(".")[0] ?? "";
    base = domainRoot
      ? domainRoot.charAt(0).toUpperCase() + domainRoot.slice(1)
      : (displayName?.trim().split(/\s+/)[0] ?? "Work");
  }
  return base.trim().slice(0, 20) || "Calendar";
}

export function pickDistinctAccountColorHex(existingColors: readonly string[]): string {
  const used = new Set(existingColors.map((c) => c.toUpperCase()));
  for (const candidate of ACCOUNT_COLOR_PALETTE) {
    if (!used.has(candidate.toUpperCase())) {
      return candidate;
    }
  }
  return ACCOUNT_COLOR_PALETTE[existingColors.length % ACCOUNT_COLOR_PALETTE.length];
}

const BOOT_KEY_INSTALL_ID = "install_id";
const BOOT_KEY_ACTIVE_CONNECTION = "active_connection";
const BOOT_KEY_THEME_ID = "theme_id";
const BOOT_KEY_STANDALONE_CLIENT_ID = "standalone_oauth_client_id";
const BOOT_KEY_VIEW_MODE = "view_mode";
const BOOT_KEY_VIEW_NDAYS = "view_ndays";
const BOOT_KEY_TZ_GUTTER_OPEN = "timezone_gutter_open";
const BOOT_KEY_SECONDARY_TIMEZONES = "secondary_timezones_json";

export const DEFAULT_MOBILE_VIEW_MODE: CalendarViewMode = "nday";
export const DEFAULT_MOBILE_NDAYS = 3;

export function isValidCalendarViewMode(raw: unknown): raw is CalendarViewMode {
  return raw === "day" || raw === "nday" || raw === "week" || raw === "month";
}

export interface StoredMobileViewPreferences {
  viewMode: CalendarViewMode;
  nDays: number;
  timezoneGutterOpen: boolean;
  secondaryTimeZones: string[];
}

export class BootConfigStore {
  private constructor(readonly driver: SqliteDriver) {}

  static async open(driver: SqliteDriver): Promise<BootConfigStore> {
    await runBootDatabaseMigrations(driver);
    return new BootConfigStore(driver);
  }

  async getPref(key: string): Promise<string | null> {
    const row = await this.driver.getFirst<{ value: string }>(
      `SELECT value FROM kv_prefs WHERE key = ?`,
      [key],
    );
    return row ? row.value : null;
  }

  async setPref(key: string, value: string, nowIso = new Date().toISOString()): Promise<void> {
    await this.driver.run(
      `INSERT INTO kv_prefs (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE
       SET value = excluded.value,
           updated_at = excluded.updated_at`,
      [key, value, nowIso],
    );
  }

  async deletePref(key: string): Promise<void> {
    await this.driver.run(`DELETE FROM kv_prefs WHERE key = ?`, [key]);
  }

  async getInstallId(): Promise<string | null> {
    return this.getPref(BOOT_KEY_INSTALL_ID);
  }

  async setInstallId(installId: string): Promise<void> {
    await this.setPref(BOOT_KEY_INSTALL_ID, installId);
  }

  async getActiveConnection(): Promise<ConnectionTarget | null> {
    const raw = await this.getPref(BOOT_KEY_ACTIVE_CONNECTION);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { mode?: unknown; origin?: unknown };
      if (parsed?.mode === "standalone") {
        return { mode: "standalone" };
      }
      if (parsed?.mode === "cloud" && typeof parsed.origin === "string" && parsed.origin.trim()) {
        return { mode: "cloud", origin: parsed.origin.trim() };
      }
    } catch {
      // Ignore malformed boot preference.
    }
    return null;
  }

  async setActiveConnection(target: ConnectionTarget | null): Promise<void> {
    if (target === null) {
      await this.deletePref(BOOT_KEY_ACTIVE_CONNECTION);
      return;
    }
    await this.setPref(BOOT_KEY_ACTIVE_CONNECTION, JSON.stringify(target));
  }

  async getThemeId(): Promise<ThemeId | null> {
    const raw = await this.getPref(BOOT_KEY_THEME_ID);
    return isValidThemeId(raw) ? raw : null;
  }

  async setThemeId(themeId: ThemeId): Promise<void> {
    await this.setPref(BOOT_KEY_THEME_ID, themeId);
  }

  async getStandaloneOAuthClientId(): Promise<string | null> {
    const raw = await this.getPref(BOOT_KEY_STANDALONE_CLIENT_ID);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }

  async setStandaloneOAuthClientId(clientId: string | null): Promise<void> {
    const trimmed = clientId?.trim() ?? "";
    if (!trimmed) {
      await this.deletePref(BOOT_KEY_STANDALONE_CLIENT_ID);
      return;
    }
    await this.setPref(BOOT_KEY_STANDALONE_CLIENT_ID, trimmed);
  }

  async getViewPreferences(): Promise<StoredMobileViewPreferences> {
    const rawMode = await this.getPref(BOOT_KEY_VIEW_MODE);
    const rawNDays = await this.getPref(BOOT_KEY_VIEW_NDAYS);
    const rawGutterOpen = await this.getPref(BOOT_KEY_TZ_GUTTER_OPEN);
    const rawSecondaries = await this.getPref(BOOT_KEY_SECONDARY_TIMEZONES);

    const viewMode: CalendarViewMode = isValidCalendarViewMode(rawMode)
      ? rawMode
      : DEFAULT_MOBILE_VIEW_MODE;
    const parsedN = rawNDays !== null ? Number.parseInt(rawNDays, 10) : Number.NaN;
    const nDays = Number.isFinite(parsedN) ? clampNDays(parsedN) : DEFAULT_MOBILE_NDAYS;
    const timezoneGutterOpen = rawGutterOpen === "1";

    let secondaryTimeZones: string[] = [];
    if (rawSecondaries) {
      try {
        const parsed = JSON.parse(rawSecondaries);
        if (Array.isArray(parsed)) {
          const seen = new Set<string>();
          for (const entry of parsed) {
            if (typeof entry !== "string") continue;
            const trimmed = entry.trim();
            if (!trimmed || seen.has(trimmed) || !isValidIanaTimeZone(trimmed)) continue;
            seen.add(trimmed);
            secondaryTimeZones.push(trimmed);
            if (secondaryTimeZones.length >= 4) break;
          }
        }
      } catch {
        secondaryTimeZones = [];
      }
    }

    return {
      viewMode,
      nDays,
      timezoneGutterOpen,
      secondaryTimeZones,
    };
  }

  async setViewModePreferences(params: {
    viewMode: CalendarViewMode;
    nDays: number;
  }): Promise<void> {
    const safeMode = isValidCalendarViewMode(params.viewMode)
      ? params.viewMode
      : DEFAULT_MOBILE_VIEW_MODE;
    const safeNDays = clampNDays(params.nDays);
    await this.setPref(BOOT_KEY_VIEW_MODE, safeMode);
    await this.setPref(BOOT_KEY_VIEW_NDAYS, String(safeNDays));
  }

  async setTimezonePreferences(params: {
    timezoneGutterOpen: boolean;
    secondaryTimeZones: readonly string[];
  }): Promise<void> {
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const entry of params.secondaryTimeZones) {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed) || !isValidIanaTimeZone(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
      if (cleaned.length >= 4) break;
    }
    await this.setPref(BOOT_KEY_TZ_GUTTER_OPEN, params.timezoneGutterOpen ? "1" : "0");
    await this.setPref(BOOT_KEY_SECONDARY_TIMEZONES, JSON.stringify(cleaned));
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}

export interface RawAccountRow extends Record<string, unknown> {
  id: string;
  provider: string;
  provider_sub: string;
  email: string;
  display_name: string;
  short_label: string;
  color_hex: string;
  enabled: number;
  last_synced_at: string | null;
  sync_error: string | null;
  change_seq: string;
  created_at: string;
  updated_at: string;
}

export interface RawCalendarRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  google_calendar_id: string;
  summary: string;
  is_primary: number;
  access_role: string;
  visible: number;
  muted: number;
  time_zone: string;
  change_seq: string;
  updated_at: string;
}

export interface RawEventRow extends Record<string, unknown> {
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
  is_all_day: number;
  time_zone: string | null;
  organizer_email: string | null;
  self_response_status: string | null;
  attendees_json: string;
  recurring_event_id: string | null;
  etag: string | null;
  deleted_at: string | null;
  change_seq: string;
  updated_at: string;
}

export interface SyncCursorRecord {
  subCalendarId: string;
  accountId: string;
  syncToken: string | null;
  windowMin: string | null;
  windowMax: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export type SplitJournalOpKind = "update_following" | "delete_following";

export interface SplitRecoveryJournalRecord {
  splitKey: string;
  opKind: SplitJournalOpKind;
  accountId: string;
  subCalendarId: string;
  masterGoogleEventId: string;
  targetInstanceGoogleEventId: string;
  deterministicSplitGoogleEventId: string;
  originalMasterRecurrence: string[];
  splitPayload: Record<string, unknown>;
  state: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncMetaRecord {
  globalChangeSeq: string;
  minValidSeq: string;
  cloudCursor: string | null;
  invalidatedReason: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface HydratedCalendarSnapshot {
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  syncCursors: SyncCursorRecord[];
  syncMeta: SyncMetaRecord;
}

export const ACCOUNT_SELECT_SQL = `
  id, provider, provider_sub, email, display_name, short_label, color_hex, enabled,
  last_synced_at, sync_error, CAST(change_seq AS TEXT) AS change_seq, created_at, updated_at
`;

export const CALENDAR_SELECT_SQL = `
  id, account_id, google_calendar_id, summary, is_primary, access_role,
  visible, muted, time_zone, CAST(change_seq AS TEXT) AS change_seq, updated_at
`;

export const EVENT_SELECT_SQL = `
  id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
  description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
  time_zone, organizer_email, self_response_status, attendees_json, recurring_event_id,
  etag, deleted_at, CAST(change_seq AS TEXT) AS change_seq, updated_at
`;

export function mapSqliteAccountRow(row: RawAccountRow): AccountRecord {
  const provider: CalendarProvider = row.provider === "microsoft" ? "microsoft" : "google";
  return {
    id: row.id,
    provider,
    email: row.email,
    displayName: row.display_name,
    shortLabel: row.short_label,
    colorHex: row.color_hex,
    enabled: Number(row.enabled) !== 0,
    lastSyncedAt: row.last_synced_at ?? null,
    syncError: row.sync_error ?? null,
    changeSeq: String(row.change_seq),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapSqliteCalendarRow(row: RawCalendarRow): SubCalendarRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    googleCalendarId: row.google_calendar_id,
    summary: row.summary,
    primary: Number(row.is_primary) !== 0,
    accessRole: row.access_role,
    visible: Number(row.visible) !== 0,
    muted: Number(row.muted) !== 0,
    timeZone: row.time_zone,
    changeSeq: String(row.change_seq),
    updatedAt: row.updated_at,
  };
}

function parseAttendeesJson(raw: string): AttendeeRecord[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AttendeeRecord[]) : [];
  } catch {
    return [];
  }
}

export function mapSqliteEventRow(row: RawEventRow): CalendarEventRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    subCalendarId: row.sub_calendar_id,
    googleEventId: row.google_event_id,
    iCalUid: row.ical_uid ?? null,
    status: row.status as EventStatus,
    title: row.title,
    description: row.description ?? null,
    location: row.location ?? null,
    htmlLink: row.html_link ?? null,
    conferenceUrl: row.conference_url ?? null,
    startIso: row.start_iso,
    endIso: row.end_iso,
    isAllDay: Number(row.is_all_day) !== 0,
    timeZone: row.time_zone ?? null,
    organizerEmail: row.organizer_email ?? null,
    selfResponseStatus: (row.self_response_status as ResponseStatus | null) ?? null,
    attendees: parseAttendeesJson(row.attendees_json),
    recurringEventId: row.recurring_event_id ?? null,
    etag: row.etag ?? null,
    deletedAt: row.deleted_at ?? null,
    changeSeq: String(row.change_seq),
    updatedAt: row.updated_at,
  };
}

export async function readSyncMetaInTx(tx: SqliteExecutor): Promise<SyncMetaRecord> {
  const row = await tx.getFirst<{
    global_change_seq: string;
    min_valid_seq: string;
    cloud_cursor: string | null;
    invalidated_reason: string | null;
    last_synced_at: string | null;
    updated_at: string;
  }>(
    `SELECT
       CAST(global_change_seq AS TEXT) AS global_change_seq,
       CAST(min_valid_seq AS TEXT) AS min_valid_seq,
       cloud_cursor,
       invalidated_reason,
       last_synced_at,
       updated_at
     FROM sync_meta
     WHERE id = 1`,
  );
  return {
    globalChangeSeq: row?.global_change_seq ?? "0",
    minValidSeq: row?.min_valid_seq ?? "0",
    cloudCursor: row?.cloud_cursor ?? null,
    invalidatedReason: row?.invalidated_reason ?? null,
    lastSyncedAt: row?.last_synced_at ?? null,
    updatedAt: row?.updated_at ?? "1970-01-01T00:00:00.000Z",
  };
}

export async function allocateNextChangeSeqInTx(
  tx: SqliteExecutor,
  nowIso: string,
): Promise<string> {
  const meta = await readSyncMetaInTx(tx);
  const current = parseInt64Cursor(meta.globalChangeSeq, "global_change_seq");
  if (current >= MAX_SQLITE_INT64) {
    throw new RangeError("SQLite global_change_seq reached signed 64-bit limit.");
  }
  const next = (current + 1n).toString();
  await tx.run(
    `UPDATE sync_meta
     SET global_change_seq = CAST(? AS INTEGER),
         updated_at = ?
     WHERE id = 1`,
    [next, nowIso],
  );
  return next;
}

const allocateNextChangeSeq = allocateNextChangeSeqInTx;

async function ensureGlobalChangeSeqAtLeastInTx(
  tx: SqliteExecutor,
  seq: string,
  nowIso: string,
): Promise<string> {
  const normalized = normalizeInt64Cursor(seq, "changeSeq");
  const target = parseInt64Cursor(normalized, "changeSeq");
  const meta = await readSyncMetaInTx(tx);
  const current = parseInt64Cursor(meta.globalChangeSeq, "global_change_seq");
  if (target > current) {
    await tx.run(
      `UPDATE sync_meta
       SET global_change_seq = CAST(? AS INTEGER),
           updated_at = ?
       WHERE id = 1`,
      [normalized, nowIso],
    );
  }
  return normalized;
}

export async function bumpMinValidSeqInTx(tx: SqliteExecutor, nowIso: string): Promise<string> {
  const next = await allocateNextChangeSeqInTx(tx, nowIso);
  await tx.run(
    `UPDATE sync_meta
     SET min_valid_seq = CAST(? AS INTEGER),
         updated_at = ?
     WHERE id = 1`,
    [next, nowIso],
  );
  return next;
}

export async function upsertStandaloneCalendarNaturalInTx(
  tx: SqliteExecutor,
  cal: SubCalendarRecord,
  options?: { preserveUserVisibility?: boolean },
): Promise<SubCalendarRecord> {
  const changeSeq = normalizeInt64Cursor(cal.changeSeq, "calendar.changeSeq");
  const preserveUserVisibility = options?.preserveUserVisibility ?? false;
  await tx.run(
    `INSERT INTO calendars (
       id, account_id, google_calendar_id, summary, is_primary, access_role,
       visible, muted, time_zone, change_seq, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?)
     ON CONFLICT (account_id, google_calendar_id) DO UPDATE SET
       summary = excluded.summary,
       is_primary = excluded.is_primary,
       access_role = excluded.access_role,
       visible = CASE WHEN ? = 1 THEN calendars.visible ELSE excluded.visible END,
       muted = CASE WHEN ? = 1 THEN calendars.muted ELSE excluded.muted END,
       time_zone = excluded.time_zone,
       change_seq = excluded.change_seq,
       updated_at = excluded.updated_at`,
    [
      cal.id,
      cal.accountId,
      cal.googleCalendarId,
      cal.summary,
      cal.primary ? 1 : 0,
      cal.accessRole,
      cal.visible ? 1 : 0,
      cal.muted ? 1 : 0,
      cal.timeZone,
      changeSeq,
      cal.updatedAt,
      preserveUserVisibility ? 1 : 0,
      preserveUserVisibility ? 1 : 0,
    ],
  );
  const persisted = await tx.getFirst<RawCalendarRow>(
    `SELECT ${CALENDAR_SELECT_SQL}
     FROM calendars
     WHERE account_id = ? AND google_calendar_id = ?
     LIMIT 1`,
    [cal.accountId, cal.googleCalendarId],
  );
  return persisted ? mapSqliteCalendarRow(persisted) : cal;
}

export async function upsertStandaloneEventNaturalInTx(
  tx: SqliteExecutor,
  event: CalendarEventRecord,
): Promise<CalendarEventRecord> {
  const changeSeq = normalizeInt64Cursor(event.changeSeq, "event.changeSeq");
  await tx.run(
    `INSERT INTO events (
       id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
       description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
       time_zone, organizer_email, self_response_status, attendees_json, recurring_event_id,
       etag, deleted_at, change_seq, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?)
     ON CONFLICT (sub_calendar_id, google_event_id) DO UPDATE SET
       account_id = excluded.account_id,
       ical_uid = excluded.ical_uid,
       status = excluded.status,
       title = excluded.title,
       description = excluded.description,
       location = excluded.location,
       html_link = excluded.html_link,
       conference_url = excluded.conference_url,
       start_iso = excluded.start_iso,
       end_iso = excluded.end_iso,
       is_all_day = excluded.is_all_day,
       time_zone = excluded.time_zone,
       organizer_email = excluded.organizer_email,
       self_response_status = excluded.self_response_status,
       attendees_json = excluded.attendees_json,
       recurring_event_id = excluded.recurring_event_id,
       etag = excluded.etag,
       deleted_at = excluded.deleted_at,
       change_seq = excluded.change_seq,
       updated_at = excluded.updated_at`,
    [
      event.id,
      event.accountId,
      event.subCalendarId,
      event.googleEventId,
      event.iCalUid,
      event.status,
      event.title,
      event.description,
      event.location,
      event.htmlLink,
      event.conferenceUrl,
      event.startIso,
      event.endIso,
      event.isAllDay ? 1 : 0,
      event.timeZone,
      event.organizerEmail,
      event.selfResponseStatus,
      JSON.stringify(event.attendees ?? []),
      event.recurringEventId,
      event.etag,
      event.deletedAt,
      changeSeq,
      event.updatedAt,
    ],
  );
  const persisted = await tx.getFirst<RawEventRow>(
    `SELECT ${EVENT_SELECT_SQL}
     FROM events
     WHERE sub_calendar_id = ? AND google_event_id = ?
     LIMIT 1`,
    [event.subCalendarId, event.googleEventId],
  );
  return persisted ? mapSqliteEventRow(persisted) : event;
}

export async function tombstoneStandaloneEventsByGoogleIdsInTx(
  tx: SqliteExecutor,
  subCalendarId: string,
  googleEventIds: readonly string[],
  nowIso: string,
): Promise<{ count: number; tombstonedRowIds: string[]; lastChangeSeq: string | null }> {
  const unique = Array.from(new Set(googleEventIds.filter(Boolean)));
  if (unique.length === 0) {
    return { count: 0, tombstonedRowIds: [], lastChangeSeq: null };
  }
  const tombstonedRowIds: string[] = [];
  let lastChangeSeq: string | null = null;

  for (const googleEventId of unique) {
    const existing = await tx.getFirst<{
      id: string;
      deleted_at: string | null;
      status: string;
    }>(
      `SELECT id, deleted_at, status
       FROM events
       WHERE sub_calendar_id = ? AND google_event_id = ?
       LIMIT 1`,
      [subCalendarId, googleEventId],
    );
    if (!existing) {
      continue;
    }
    if (existing.deleted_at !== null && existing.status === "cancelled") {
      continue;
    }
    const nextSeq = await allocateNextChangeSeqInTx(tx, nowIso);
    lastChangeSeq = nextSeq;
    await tx.run(
      `UPDATE events
       SET status = 'cancelled',
           deleted_at = COALESCE(deleted_at, ?),
           change_seq = CAST(? AS INTEGER),
           updated_at = ?
       WHERE id = ?`,
      [nowIso, nextSeq, nowIso, existing.id],
    );
    tombstonedRowIds.push(existing.id);
  }

  return {
    count: tombstonedRowIds.length,
    tombstonedRowIds,
    lastChangeSeq,
  };
}

export async function upsertSyncCursorInTx(
  tx: SqliteExecutor,
  params: {
    subCalendarId: string;
    accountId: string;
    syncToken: string | null;
    windowMin?: string | null;
    windowMax?: string | null;
    lastSyncedAt?: string | null;
    updatedAt?: string;
  },
): Promise<void> {
  const nowIso = params.updatedAt ?? new Date().toISOString();
  await tx.run(
    `INSERT INTO sync_cursors (
       sub_calendar_id, account_id, sync_token, window_min, window_max, last_synced_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (sub_calendar_id) DO UPDATE SET
       account_id = excluded.account_id,
       sync_token = excluded.sync_token,
       window_min = excluded.window_min,
       window_max = excluded.window_max,
       last_synced_at = excluded.last_synced_at,
       updated_at = excluded.updated_at`,
    [
      params.subCalendarId,
      params.accountId,
      params.syncToken,
      params.windowMin ?? null,
      params.windowMax ?? null,
      params.lastSyncedAt ?? nowIso,
      nowIso,
    ],
  );
}

const SPLIT_STATE_RANK: Record<string, number> = {
  pending: 0,
  master_truncating: 1,
  master_truncated: 2,
  needs_rollback: 2,
  blocked_permission: 2,
  conflict: 2,
  split_inserted: 3,
};

interface RawSplitJournalRow extends Record<string, unknown> {
  split_key: string;
  op_kind: string;
  account_id: string;
  sub_calendar_id: string;
  master_google_event_id: string;
  target_instance_google_event_id: string;
  deterministic_split_google_event_id: string;
  original_master_recurrence_json: string;
  split_payload_json: string;
  state: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapSplitJournalRow(row: RawSplitJournalRow): SplitRecoveryJournalRecord {
  let originalMasterRecurrence: string[] = [];
  let splitPayload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.original_master_recurrence_json);
    if (Array.isArray(parsed)) {
      originalMasterRecurrence = parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    originalMasterRecurrence = [];
  }
  try {
    const parsed = JSON.parse(row.split_payload_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      splitPayload = parsed as Record<string, unknown>;
    }
  } catch {
    splitPayload = {};
  }

  return {
    splitKey: row.split_key,
    opKind: row.op_kind === "delete_following" ? "delete_following" : "update_following",
    accountId: row.account_id,
    subCalendarId: row.sub_calendar_id,
    masterGoogleEventId: row.master_google_event_id,
    targetInstanceGoogleEventId: row.target_instance_google_event_id,
    deterministicSplitGoogleEventId: row.deterministic_split_google_event_id,
    originalMasterRecurrence,
    splitPayload,
    state: row.state,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function upsertSplitRecoveryEntryInTx(
  tx: SqliteExecutor,
  params: {
    splitKey: string;
    opKind?: SplitJournalOpKind;
    accountId: string;
    subCalendarId: string;
    masterGoogleEventId: string;
    targetInstanceGoogleEventId: string;
    deterministicSplitGoogleEventId: string;
    originalMasterRecurrence: readonly string[];
    splitPayload: Record<string, unknown>;
    state: string;
    lastError?: string | null;
    nowIso?: string;
  },
): Promise<void> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const opKind: SplitJournalOpKind = params.opKind ?? "update_following";

  const existingByKey = await tx.getFirst<RawSplitJournalRow>(
    `SELECT * FROM split_recovery_journal WHERE split_key = ? LIMIT 1`,
    [params.splitKey],
  );
  if (existingByKey) {
    if (
      existingByKey.account_id !== params.accountId ||
      existingByKey.sub_calendar_id !== params.subCalendarId ||
      existingByKey.master_google_event_id !== params.masterGoogleEventId ||
      existingByKey.target_instance_google_event_id !== params.targetInstanceGoogleEventId ||
      existingByKey.deterministic_split_google_event_id !== params.deterministicSplitGoogleEventId ||
      (existingByKey.op_kind || "update_following") !== opKind
    ) {
      throw new WritebackError(
        409,
        "INVALID_SPLIT_KEY_REUSE",
        `Split recovery key "${params.splitKey}" is already bound to another recurring operation.`,
      );
    }

    const prevRank = SPLIT_STATE_RANK[existingByKey.state] ?? 0;
    const nextRank = SPLIT_STATE_RANK[params.state] ?? 0;
    if (nextRank < prevRank) {
      // Never regress a completed or more-advanced journal state backwards.
      return;
    }

    await tx.run(
      `UPDATE split_recovery_journal
       SET split_payload_json = ?,
           state = ?,
           last_error = ?,
           updated_at = ?
       WHERE split_key = ?`,
      [
        JSON.stringify(params.splitPayload),
        params.state,
        params.lastError ?? null,
        nowIso,
        params.splitKey,
      ],
    );
    return;
  }

  const conflictingSeriesEntry = await tx.getFirst<{ split_key: string }>(
    `SELECT split_key
     FROM split_recovery_journal
     WHERE sub_calendar_id = ? AND master_google_event_id = ?
     LIMIT 1`,
    [params.subCalendarId, params.masterGoogleEventId],
  );
  if (conflictingSeriesEntry && conflictingSeriesEntry.split_key !== params.splitKey) {
    throw new WritebackError(
      409,
      "SPLIT_RECOVERY_PENDING",
      `Recurring series ${params.masterGoogleEventId} already has an unresolved split recovery entry.`,
    );
  }

  await tx.run(
    `INSERT INTO split_recovery_journal (
       split_key, op_kind, account_id, sub_calendar_id, master_google_event_id,
       target_instance_google_event_id, deterministic_split_google_event_id,
       original_master_recurrence_json, split_payload_json, state, last_error,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.splitKey,
      opKind,
      params.accountId,
      params.subCalendarId,
      params.masterGoogleEventId,
      params.targetInstanceGoogleEventId,
      params.deterministicSplitGoogleEventId,
      JSON.stringify(params.originalMasterRecurrence),
      JSON.stringify(params.splitPayload),
      params.state,
      params.lastError ?? null,
      nowIso,
      nowIso,
    ],
  );
}

export async function scrubSplitRecoveryForCalendarInTx(
  tx: SqliteExecutor,
  subCalendarId: string,
  options: { lostWriteAccess: boolean; nowIso: string },
): Promise<void> {
  const rows = await tx.getAll<RawSplitJournalRow>(
    `SELECT * FROM split_recovery_journal WHERE sub_calendar_id = ?`,
    [subCalendarId],
  );
  for (const raw of rows) {
    const entry = mapSplitJournalRow(raw);
    const minimalPayload: Record<string, unknown> = {
      opKind: entry.opKind,
      googleCalendarId:
        typeof entry.splitPayload.googleCalendarId === "string"
          ? entry.splitPayload.googleCalendarId
          : "",
      calendarTimeZone:
        typeof entry.splitPayload.calendarTimeZone === "string"
          ? entry.splitPayload.calendarTimeZone
          : "UTC",
      originalStartBoundaryMs:
        typeof entry.splitPayload.originalStartBoundaryMs === "number"
          ? entry.splitPayload.originalStartBoundaryMs
          : 0,
      originalMasterEtag:
        typeof entry.splitPayload.originalMasterEtag === "string"
          ? entry.splitPayload.originalMasterEtag
          : null,
      truncatedMasterEtag:
        typeof entry.splitPayload.truncatedMasterEtag === "string"
          ? entry.splitPayload.truncatedMasterEtag
          : null,
      truncatedMasterRecurrence: Array.isArray(entry.splitPayload.truncatedMasterRecurrence)
        ? entry.splitPayload.truncatedMasterRecurrence
        : [],
      originalMasterContentHash:
        typeof entry.splitPayload.originalMasterContentHash === "string"
          ? entry.splitPayload.originalMasterContentHash
          : null,
      scrubbed: true,
    };
    const nextState = options.lostWriteAccess ? "blocked_permission" : entry.state;
    await tx.run(
      `UPDATE split_recovery_journal
       SET split_payload_json = ?,
           state = ?,
           updated_at = ?
       WHERE split_key = ?`,
      [JSON.stringify(minimalPayload), nextState, options.nowIso, entry.splitKey],
    );
  }
}

async function recordCloudDeletedEventSeqInTx(
  tx: SqliteExecutor,
  eventId: string,
  deleteSeqRaw: string,
  nowIso: string,
): Promise<void> {
  const deleteSeq = normalizeInt64Cursor(deleteSeqRaw, "deleted_change_seq");
  const existingLedger = await tx.getFirst<{ deleted_change_seq: string }>(
    `SELECT CAST(deleted_change_seq AS TEXT) AS deleted_change_seq
     FROM deleted_event_seqs
     WHERE event_id = ?`,
    [eventId],
  );
  const effectiveSeq =
    existingLedger && compareChangeSeq(existingLedger.deleted_change_seq, deleteSeq) > 0
      ? existingLedger.deleted_change_seq
      : deleteSeq;

  await tx.run(
    `INSERT INTO deleted_event_seqs (event_id, deleted_change_seq, updated_at)
     VALUES (?, CAST(? AS INTEGER), ?)
     ON CONFLICT (event_id) DO UPDATE SET
       deleted_change_seq = excluded.deleted_change_seq,
       updated_at = excluded.updated_at`,
    [eventId, effectiveSeq, nowIso],
  );

  const existingEvent = await tx.getFirst<{ change_seq: string }>(
    `SELECT CAST(change_seq AS TEXT) AS change_seq FROM events WHERE id = ?`,
    [eventId],
  );
  if (existingEvent && compareChangeSeq(effectiveSeq, existingEvent.change_seq) >= 0) {
    await tx.run(`DELETE FROM events WHERE id = ?`, [eventId]);
  }
}

async function upsertCloudAccountMonotonicInTx(
  tx: SqliteExecutor,
  account: AccountRecord,
): Promise<void> {
  const incomingSeq = normalizeInt64Cursor(account.changeSeq, "account.changeSeq");
  const existing = await tx.getFirst<{ change_seq: string; provider_sub: string }>(
    `SELECT CAST(change_seq AS TEXT) AS change_seq, provider_sub
     FROM accounts
     WHERE id = ?`,
    [account.id],
  );
  if (existing && compareChangeSeq(incomingSeq, existing.change_seq) < 0) {
    return;
  }
  await upsertAccountRowInTx(tx, account, existing?.provider_sub ?? `cloud:${account.id}`);
}

async function invalidateCloudSnapshotInTx(
  tx: SqliteExecutor,
  reason: string,
  nowIso: string,
): Promise<void> {
  await tx.run(`DELETE FROM deleted_event_seqs`);
  await tx.run(`DELETE FROM events`);
  await tx.run(`DELETE FROM calendars`);
  await tx.run(`DELETE FROM accounts`);
  await tx.run(
    `UPDATE sync_meta
     SET cloud_cursor = NULL,
         invalidated_reason = ?,
         min_valid_seq = min_valid_seq + 1,
         updated_at = ?
     WHERE id = 1`,
    [reason, nowIso],
  );
}

async function upsertCloudCalendarMonotonicInTx(
  tx: SqliteExecutor,
  calendar: SubCalendarRecord,
): Promise<{ status: "ok"; lostVisibility: boolean } | { status: "unique_conflict" }> {
  const incomingSeq = normalizeInt64Cursor(calendar.changeSeq, "calendar.changeSeq");
  const existingById = await tx.getFirst<{ change_seq: string; access_role: string }>(
    `SELECT CAST(change_seq AS TEXT) AS change_seq, access_role FROM calendars WHERE id = ?`,
    [calendar.id],
  );
  if (existingById && compareChangeSeq(incomingSeq, existingById.change_seq) < 0) {
    return { status: "ok", lostVisibility: false };
  }
  const naturalCollision = await tx.getFirst<{ id: string }>(
    `SELECT id
     FROM calendars
     WHERE account_id = ? AND google_calendar_id = ? AND id <> ?
     LIMIT 1`,
    [calendar.accountId, calendar.googleCalendarId, calendar.id],
  );
  if (naturalCollision) {
    return { status: "unique_conflict" };
  }

  const lostVisibility = existingById
    ? didLoseCachedEventVisibility(existingById.access_role, calendar.accessRole) ||
      !getCalendarAccessCapabilities(calendar.accessRole).canReadFreeBusy
    : !getCalendarAccessCapabilities(calendar.accessRole).canReadFreeBusy;

  await upsertCalendarRowInTx(tx, calendar);
  if (lostVisibility) {
    // Immediately purge cached events on downgraded/revoked calendars in the same SQLite transaction
    // so private or inaccessible event details never remain visible if a subsequent sync fails.
    await tx.run(`DELETE FROM events WHERE sub_calendar_id = ?`, [calendar.id]);
  }
  return { status: "ok", lostVisibility };
}

async function upsertCloudEventMonotonicInTx(
  tx: SqliteExecutor,
  event: CalendarEventRecord,
  nowIso: string,
): Promise<"ok" | "unique_conflict"> {
  const incomingSeq = normalizeInt64Cursor(event.changeSeq, "event.changeSeq");
  if (event.deletedAt !== null || event.status === "cancelled") {
    await recordCloudDeletedEventSeqInTx(tx, event.id, incomingSeq, nowIso);
    return "ok";
  }

  const tombstone = await tx.getFirst<{ deleted_change_seq: string }>(
    `SELECT CAST(deleted_change_seq AS TEXT) AS deleted_change_seq
     FROM deleted_event_seqs
     WHERE event_id = ?`,
    [event.id],
  );
  if (tombstone && compareChangeSeq(incomingSeq, tombstone.deleted_change_seq) <= 0) {
    return "ok";
  }

  const existingById = await tx.getFirst<{ change_seq: string }>(
    `SELECT CAST(change_seq AS TEXT) AS change_seq FROM events WHERE id = ?`,
    [event.id],
  );
  if (existingById && compareChangeSeq(incomingSeq, existingById.change_seq) < 0) {
    return "ok";
  }

  const naturalCollision = await tx.getFirst<{ id: string }>(
    `SELECT id
     FROM events
     WHERE sub_calendar_id = ? AND google_event_id = ? AND id <> ?
     LIMIT 1`,
    [event.subCalendarId, event.googleEventId, event.id],
  );
  if (naturalCollision) {
    return "unique_conflict";
  }

  if (tombstone) {
    await tx.run(`DELETE FROM deleted_event_seqs WHERE event_id = ?`, [event.id]);
  }
  await upsertEventRowInTx(tx, event);
  return "ok";
}

async function upsertAccountRowInTx(
  tx: SqliteExecutor,
  account: AccountRecord,
  providerSubFallback: string,
): Promise<void> {
  const changeSeq = normalizeInt64Cursor(account.changeSeq, "account.changeSeq");
  const provider: CalendarProvider = account.provider === "microsoft" ? "microsoft" : "google";
  await tx.run(
    `INSERT INTO accounts (
       id, provider, provider_sub, email, display_name, short_label, color_hex,
       enabled, last_synced_at, sync_error, change_seq, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       provider = excluded.provider,
       provider_sub = excluded.provider_sub,
       email = excluded.email,
       display_name = excluded.display_name,
       short_label = excluded.short_label,
       color_hex = excluded.color_hex,
       enabled = excluded.enabled,
       last_synced_at = excluded.last_synced_at,
       sync_error = excluded.sync_error,
       change_seq = excluded.change_seq,
       updated_at = excluded.updated_at`,
    [
      account.id,
      provider,
      providerSubFallback,
      account.email.toLowerCase(),
      account.displayName,
      account.shortLabel,
      account.colorHex,
      account.enabled ? 1 : 0,
      account.lastSyncedAt,
      account.syncError,
      changeSeq,
      account.createdAt,
      account.updatedAt,
    ],
  );
}

async function upsertCalendarRowInTx(tx: SqliteExecutor, cal: SubCalendarRecord): Promise<void> {
  const changeSeq = normalizeInt64Cursor(cal.changeSeq, "calendar.changeSeq");
  await tx.run(
    `INSERT INTO calendars (
       id, account_id, google_calendar_id, summary, is_primary, access_role,
       visible, muted, time_zone, change_seq, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?)
     ON CONFLICT (id) DO UPDATE SET
       account_id = excluded.account_id,
       google_calendar_id = excluded.google_calendar_id,
       summary = excluded.summary,
       is_primary = excluded.is_primary,
       access_role = excluded.access_role,
       visible = excluded.visible,
       muted = excluded.muted,
       time_zone = excluded.time_zone,
       change_seq = excluded.change_seq,
       updated_at = excluded.updated_at`,
    [
      cal.id,
      cal.accountId,
      cal.googleCalendarId,
      cal.summary,
      cal.primary ? 1 : 0,
      cal.accessRole,
      cal.visible ? 1 : 0,
      cal.muted ? 1 : 0,
      cal.timeZone,
      changeSeq,
      cal.updatedAt,
    ],
  );
}

async function upsertEventRowInTx(tx: SqliteExecutor, event: CalendarEventRecord): Promise<void> {
  const changeSeq = normalizeInt64Cursor(event.changeSeq, "event.changeSeq");
  await tx.run(
    `INSERT INTO events (
       id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
       description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
       time_zone, organizer_email, self_response_status, attendees_json, recurring_event_id,
       etag, deleted_at, change_seq, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?)
     ON CONFLICT (id) DO UPDATE SET
       account_id = excluded.account_id,
       sub_calendar_id = excluded.sub_calendar_id,
       google_event_id = excluded.google_event_id,
       ical_uid = excluded.ical_uid,
       status = excluded.status,
       title = excluded.title,
       description = excluded.description,
       location = excluded.location,
       html_link = excluded.html_link,
       conference_url = excluded.conference_url,
       start_iso = excluded.start_iso,
       end_iso = excluded.end_iso,
       is_all_day = excluded.is_all_day,
       time_zone = excluded.time_zone,
       organizer_email = excluded.organizer_email,
       self_response_status = excluded.self_response_status,
       attendees_json = excluded.attendees_json,
       recurring_event_id = excluded.recurring_event_id,
       etag = excluded.etag,
       deleted_at = excluded.deleted_at,
       change_seq = excluded.change_seq,
       updated_at = excluded.updated_at`,
    [
      event.id,
      event.accountId,
      event.subCalendarId,
      event.googleEventId,
      event.iCalUid,
      event.status,
      event.title,
      event.description,
      event.location,
      event.htmlLink,
      event.conferenceUrl,
      event.startIso,
      event.endIso,
      event.isAllDay ? 1 : 0,
      event.timeZone,
      event.organizerEmail,
      event.selfResponseStatus,
      JSON.stringify(event.attendees ?? []),
      event.recurringEventId,
      event.etag,
      event.deletedAt,
      changeSeq,
      event.updatedAt,
    ],
  );
}

export class LocalCalendarDatabase {
  private constructor(readonly driver: SqliteDriver) {}

  static async open(driver: SqliteDriver): Promise<LocalCalendarDatabase> {
    await runCalendarDatabaseMigrations(driver);
    return new LocalCalendarDatabase(driver);
  }

  async withTransaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.driver.withTransaction(fn);
  }

  async getSyncMeta(): Promise<SyncMetaRecord> {
    return readSyncMetaInTx(this.driver);
  }

  async listAccounts(): Promise<AccountRecord[]> {
    const rows = await this.driver.getAll<RawAccountRow>(
      `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(mapSqliteAccountRow);
  }

  async listCalendars(): Promise<SubCalendarRecord[]> {
    const rows = await this.driver.getAll<RawCalendarRow>(
      `SELECT ${CALENDAR_SELECT_SQL}
       FROM calendars
       ORDER BY is_primary DESC, summary ASC, id ASC`,
    );
    return rows.map(mapSqliteCalendarRow);
  }

  async listActiveEvents(): Promise<CalendarEventRecord[]> {
    const rows = await this.driver.getAll<RawEventRow>(
      `SELECT ${EVENT_SELECT_SQL}
       FROM events
       WHERE deleted_at IS NULL AND status <> 'cancelled'
       ORDER BY start_iso ASC, id ASC`,
    );
    return rows.map(mapSqliteEventRow);
  }

  async loadSnapshot(): Promise<HydratedCalendarSnapshot> {
    return this.driver.withTransaction(async (tx) => {
      const syncMeta = await readSyncMetaInTx(tx);
      const accountRows = await tx.getAll<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts ORDER BY created_at ASC, id ASC`,
      );
      const calendarRows = await tx.getAll<RawCalendarRow>(
        `SELECT ${CALENDAR_SELECT_SQL}
         FROM calendars
         ORDER BY is_primary DESC, summary ASC, id ASC`,
      );
      const eventRows = await tx.getAll<RawEventRow>(
        `SELECT ${EVENT_SELECT_SQL}
         FROM events
         WHERE deleted_at IS NULL AND status <> 'cancelled'
         ORDER BY start_iso ASC, id ASC`,
      );
      const cursorRows = await tx.getAll<{
        sub_calendar_id: string;
        account_id: string;
        sync_token: string | null;
        window_min: string | null;
        window_max: string | null;
        last_synced_at: string | null;
        updated_at: string;
      }>(
        `SELECT sub_calendar_id, account_id, sync_token, window_min, window_max, last_synced_at, updated_at
         FROM sync_cursors
         ORDER BY sub_calendar_id ASC`,
      );
      return {
        accounts: accountRows.map(mapSqliteAccountRow),
        calendars: calendarRows.map(mapSqliteCalendarRow),
        events: eventRows.map(mapSqliteEventRow),
        syncCursors: cursorRows.map((row) => ({
          subCalendarId: row.sub_calendar_id,
          accountId: row.account_id,
          syncToken: row.sync_token ?? null,
          windowMin: row.window_min ?? null,
          windowMax: row.window_max ?? null,
          lastSyncedAt: row.last_synced_at ?? null,
          updatedAt: row.updated_at,
        })),
        syncMeta,
      };
    });
  }

  async invalidateCloudSnapshot(
    reason: string,
    nowIso = new Date().toISOString(),
  ): Promise<void> {
    await this.driver.withTransaction(async (tx) => {
      await invalidateCloudSnapshotInTx(tx, reason, nowIso);
    });
  }

  async replaceBootstrapSnapshot(
    bootstrap: BootstrapResponse,
    options?: {
      lastSyncedAt?: string;
      allowCursorRegression?: boolean;
      isResetRecovery?: boolean;
      expectedPrevCursor?: string | null;
    },
  ): Promise<void> {
    const cursor = normalizeInt64Cursor(bootstrap.cursor, "bootstrap.cursor");
    const lastSyncedAt = options?.lastSyncedAt ?? bootstrap.serverTimeIso ?? new Date().toISOString();

    await this.driver.withTransaction(async (tx) => {
      const meta = await readSyncMetaInTx(tx);
      if (
        options?.expectedPrevCursor !== undefined &&
        meta.cloudCursor !== options.expectedPrevCursor
      ) {
        throw new StaleSnapshotError(
          `Bootstrap snapshot superseded: expected cursor ${String(options.expectedPrevCursor)}, found ${String(meta.cloudCursor)}.`,
        );
      }
      if (
        !options?.allowCursorRegression &&
        meta.cloudCursor !== null &&
        compareChangeSeq(cursor, meta.cloudCursor) < 0
      ) {
        throw new StaleSnapshotError(
          `Refusing older bootstrap cursor ${cursor} behind committed cursor ${meta.cloudCursor}.`,
        );
      }

      const shouldPreserveNewerConfirmed =
        !options?.isResetRecovery &&
        !options?.allowCursorRegression &&
        meta.cloudCursor !== null;

      // Capture any locally confirmed mutation rows / tombstones newer than bootstrap.cursor before replacing.
      const newerAccounts = shouldPreserveNewerConfirmed
        ? (
            await tx.getAll<RawAccountRow>(
              `SELECT ${ACCOUNT_SELECT_SQL}
               FROM accounts
               WHERE change_seq > CAST(? AS INTEGER)`,
              [cursor],
            )
          ).map(mapSqliteAccountRow)
        : [];
      const newerCalendars = shouldPreserveNewerConfirmed
        ? (
            await tx.getAll<RawCalendarRow>(
              `SELECT ${CALENDAR_SELECT_SQL}
               FROM calendars
               WHERE change_seq > CAST(? AS INTEGER)`,
              [cursor],
            )
          ).map(mapSqliteCalendarRow)
        : [];
      const newerEvents = shouldPreserveNewerConfirmed
        ? (
            await tx.getAll<RawEventRow>(
              `SELECT ${EVENT_SELECT_SQL}
               FROM events
               WHERE change_seq > CAST(? AS INTEGER)
                 AND deleted_at IS NULL
                 AND status <> 'cancelled'`,
              [cursor],
            )
          ).map(mapSqliteEventRow)
        : [];
      const newerTombstones = shouldPreserveNewerConfirmed
        ? await tx.getAll<{ event_id: string; deleted_change_seq: string }>(
            `SELECT event_id, CAST(deleted_change_seq AS TEXT) AS deleted_change_seq
             FROM deleted_event_seqs
             WHERE deleted_change_seq > CAST(? AS INTEGER)`,
            [cursor],
          )
        : [];

      await tx.run(`DELETE FROM deleted_event_seqs`);
      await tx.run(`DELETE FROM events`);
      await tx.run(`DELETE FROM calendars`);
      await tx.run(`DELETE FROM accounts`);

      for (const account of bootstrap.accounts) {
        await upsertAccountRowInTx(tx, account, `cloud:${account.id}`);
      }
      for (const calendar of bootstrap.calendars) {
        await upsertCalendarRowInTx(tx, calendar);
      }
      for (const event of bootstrap.events) {
        if (event.deletedAt === null && event.status !== "cancelled") {
          await upsertEventRowInTx(tx, event);
        }
      }

      let maxSeq = cursor;
      for (const acct of newerAccounts) {
        await upsertCloudAccountMonotonicInTx(tx, acct);
        if (compareChangeSeq(acct.changeSeq, maxSeq) > 0) maxSeq = acct.changeSeq;
      }
      for (const cal of newerCalendars) {
        await upsertCloudCalendarMonotonicInTx(tx, cal);
        if (compareChangeSeq(cal.changeSeq, maxSeq) > 0) maxSeq = cal.changeSeq;
      }
      for (const tomb of newerTombstones) {
        await recordCloudDeletedEventSeqInTx(tx, tomb.event_id, tomb.deleted_change_seq, lastSyncedAt);
        if (compareChangeSeq(tomb.deleted_change_seq, maxSeq) > 0) {
          maxSeq = tomb.deleted_change_seq;
        }
      }
      for (const ev of newerEvents) {
        await upsertCloudEventMonotonicInTx(tx, ev, lastSyncedAt);
        if (compareChangeSeq(ev.changeSeq, maxSeq) > 0) maxSeq = ev.changeSeq;
      }

      const bumpResetTimeline = Boolean(
        options?.isResetRecovery || options?.allowCursorRegression,
      );
      await tx.run(
        `UPDATE sync_meta
         SET global_change_seq = CAST(? AS INTEGER),
             cloud_cursor = ?,
             invalidated_reason = NULL,
             min_valid_seq = min_valid_seq + ?,
             last_synced_at = ?,
             updated_at = ?
         WHERE id = 1`,
        [maxSeq, cursor, bumpResetTimeline ? 1 : 0, lastSyncedAt, lastSyncedAt],
      );
    });
  }

  async applyCloudDelta(
    delta: DeltasResponse,
    options?: {
      expectedCursor?: string;
      lastSyncedAt?: string;
    },
  ): Promise<{ applied: boolean; resetRequired: boolean; cursor: string | null }> {
    const nowIso = options?.lastSyncedAt ?? delta.serverTimeIso ?? new Date().toISOString();
    const nextCursor = delta.resetRequired
      ? null
      : normalizeInt64Cursor(delta.cursor, "delta.cursor");

    return this.driver.withTransaction(async (tx) => {
      const meta = await readSyncMetaInTx(tx);
      if (meta.cloudCursor === null) {
        throw new CloudBootstrapRequiredError();
      }
      if (options?.expectedCursor !== undefined && meta.cloudCursor !== options.expectedCursor) {
        throw new StaleSnapshotError(
          `Delta superseded: expected cursor ${options.expectedCursor}, found ${meta.cloudCursor}.`,
        );
      }

      const invalidateForReset = async (): Promise<{
        applied: false;
        resetRequired: true;
        cursor: null;
      }> => {
        await invalidateCloudSnapshotInTx(tx, "reset_required", nowIso);
        return { applied: false, resetRequired: true, cursor: null };
      };

      if (delta.resetRequired) {
        // Immediately wipe & mark the snapshot invalid inside the cursor-checked transaction
        // so revoked events vanish right away while late resets cannot erase newer snapshots.
        return invalidateForReset();
      }

      if (compareChangeSeq(nextCursor!, meta.cloudCursor) < 0) {
        throw new StaleSnapshotError(
          `Delta cursor ${nextCursor!} regressed behind committed cursor ${meta.cloudCursor}.`,
        );
      }

      for (const account of delta.accounts) {
        await upsertCloudAccountMonotonicInTx(tx, account);
      }
      for (const calendar of delta.calendars) {
        const calRes = await upsertCloudCalendarMonotonicInTx(tx, calendar);
        if (calRes.status === "unique_conflict") {
          return invalidateForReset();
        }
      }
      for (const event of delta.events) {
        const evStatus = await upsertCloudEventMonotonicInTx(tx, event, nowIso);
        if (evStatus === "unique_conflict") {
          return invalidateForReset();
        }
      }
      for (const deletedId of delta.deletedEventIds) {
        await recordCloudDeletedEventSeqInTx(tx, deletedId, nextCursor!, nowIso);
      }

      // Prune tombstone ledger entries at or behind the newly committed Cloud cursor.
      await tx.run(
        `DELETE FROM deleted_event_seqs WHERE deleted_change_seq <= CAST(? AS INTEGER)`,
        [nextCursor!],
      );

      const nextGlobalSeq =
        compareChangeSeq(nextCursor!, meta.globalChangeSeq) >= 0
          ? nextCursor!
          : meta.globalChangeSeq;

      await tx.run(
        `UPDATE sync_meta
         SET global_change_seq = CAST(? AS INTEGER),
             cloud_cursor = ?,
             invalidated_reason = NULL,
             last_synced_at = ?,
             updated_at = ?
         WHERE id = 1`,
        [nextGlobalSeq, nextCursor!, nowIso, nowIso],
      );
      return { applied: true, resetRequired: false, cursor: nextCursor! };
    });
  }

  async applyCloudConfirmedChanges(params: {
    accounts?: readonly AccountRecord[];
    calendars?: readonly SubCalendarRecord[];
    upsertEvents?: readonly CalendarEventRecord[];
    deletedEventIds?: readonly string[];
    deletedChangeSeq?: string | null;
    expectedMinValidSeq?: string;
    nowIso?: string;
  }): Promise<{ applied: boolean; resetRequired: boolean; lostVisibility: boolean }> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    return this.driver.withTransaction(async (tx) => {
      const meta = await readSyncMetaInTx(tx);
      if (meta.cloudCursor === null) {
        return { applied: false, resetRequired: false, lostVisibility: false };
      }
      if (
        params.expectedMinValidSeq !== undefined &&
        meta.minValidSeq !== params.expectedMinValidSeq
      ) {
        return { applied: false, resetRequired: false, lostVisibility: false };
      }

      let maxSeq = meta.globalChangeSeq;
      let lostVisibility = false;
      for (const acct of params.accounts ?? []) {
        await upsertCloudAccountMonotonicInTx(tx, acct);
        if (compareChangeSeq(acct.changeSeq, maxSeq) > 0) maxSeq = acct.changeSeq;
      }
      for (const cal of params.calendars ?? []) {
        const res = await upsertCloudCalendarMonotonicInTx(tx, cal);
        if (res.status === "unique_conflict") {
          await invalidateCloudSnapshotInTx(tx, "reset_required", nowIso);
          return { applied: false, resetRequired: true, lostVisibility: false };
        }
        if (res.lostVisibility) {
          lostVisibility = true;
        }
        if (compareChangeSeq(cal.changeSeq, maxSeq) > 0) maxSeq = cal.changeSeq;
      }

      const deleteSeq =
        params.deletedChangeSeq && /^\d+$/.test(params.deletedChangeSeq)
          ? params.deletedChangeSeq
          : meta.cloudCursor;
      for (const delId of params.deletedEventIds ?? []) {
        if (!delId) continue;
        await recordCloudDeletedEventSeqInTx(tx, delId, deleteSeq, nowIso);
        if (compareChangeSeq(deleteSeq, maxSeq) > 0) maxSeq = deleteSeq;
      }

      for (const ev of params.upsertEvents ?? []) {
        // Guard missing-row confirmations against stale responses older than committed cloudCursor.
        const existing = await tx.getFirst<{ id: string }>(
          `SELECT id FROM events WHERE id = ?`,
          [ev.id],
        );
        if (!existing && compareChangeSeq(ev.changeSeq, meta.cloudCursor) < 0) {
          continue;
        }
        const res = await upsertCloudEventMonotonicInTx(tx, ev, nowIso);
        if (res === "unique_conflict") {
          await invalidateCloudSnapshotInTx(tx, "reset_required", nowIso);
          return { applied: false, resetRequired: true, lostVisibility: false };
        }
        if (compareChangeSeq(ev.changeSeq, maxSeq) > 0) maxSeq = ev.changeSeq;
      }

      await tx.run(
        `UPDATE sync_meta
         SET global_change_seq = CAST(? AS INTEGER),
             updated_at = ?
         WHERE id = 1`,
        [maxSeq, nowIso],
      );
      return { applied: true, resetRequired: false, lostVisibility };
    });
  }

  async deleteCloudAccountLocally(
    accountId: string,
    nowIso = new Date().toISOString(),
  ): Promise<boolean> {
    return this.driver.withTransaction(async (tx) => {
      const del = await tx.run(`DELETE FROM accounts WHERE id = ?`, [accountId]);
      if (del.changes > 0) {
        await tx.run(`UPDATE sync_meta SET updated_at = ? WHERE id = 1`, [nowIso]);
        return true;
      }
      return false;
    });
  }

  async findAccountByProviderSub(
    provider: CalendarProvider,
    providerSub: string,
  ): Promise<AccountRecord | null> {
    const row = await this.driver.getFirst<RawAccountRow>(
      `SELECT ${ACCOUNT_SELECT_SQL}
       FROM accounts
       WHERE provider = ? AND provider_sub = ?
       LIMIT 1`,
      [provider, providerSub],
    );
    return row ? mapSqliteAccountRow(row) : null;
  }

  async upsertStandaloneAccount(params: {
    provider?: CalendarProvider;
    providerSub: string;
    email: string;
    displayName: string;
    generateId: () => string;
    nowIso?: string;
  }): Promise<{ account: AccountRecord; isNewAccount: boolean }> {
    const provider: CalendarProvider = params.provider ?? "google";
    const normalizedEmail = params.email.trim().toLowerCase();
    const nowIso = params.nowIso ?? new Date().toISOString();

    return this.driver.withTransaction(async (tx) => {
      const nextSeq = await allocateNextChangeSeq(tx, nowIso);
      const existing = await tx.getFirst<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL}
         FROM accounts
         WHERE provider = ? AND provider_sub = ?
         LIMIT 1`,
        [provider, params.providerSub],
      );

      if (existing) {
        await tx.run(
          `UPDATE accounts
           SET email = ?,
               display_name = ?,
               sync_error = NULL,
               change_seq = CAST(? AS INTEGER),
               updated_at = ?
           WHERE id = ?`,
          [normalizedEmail, params.displayName, nextSeq, nowIso, existing.id],
        );
        const updated = await tx.getFirst<RawAccountRow>(
          `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts WHERE id = ?`,
          [existing.id],
        );
        return {
          account: mapSqliteAccountRow(updated!),
          isNewAccount: false,
        };
      }

      const existingMeta = await tx.getAll<{ color_hex: string; short_label: string }>(
        `SELECT color_hex, short_label FROM accounts`,
      );
      const colorHex = pickDistinctAccountColorHex(existingMeta.map((r) => r.color_hex));
      const shortLabel = deriveDefaultAccountShortLabel(
        normalizedEmail,
        params.displayName,
        new Set(existingMeta.map((r) => r.short_label)),
      );
      const accountId = params.generateId();

      await tx.run(
        `INSERT INTO accounts (
           id, provider, provider_sub, email, display_name, short_label,
           color_hex, enabled, last_synced_at, sync_error, change_seq, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, CAST(? AS INTEGER), ?, ?)`,
        [
          accountId,
          provider,
          params.providerSub,
          normalizedEmail,
          params.displayName,
          shortLabel,
          colorHex,
          nextSeq,
          nowIso,
          nowIso,
        ],
      );
      const inserted = await tx.getFirst<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts WHERE id = ?`,
        [accountId],
      );
      return {
        account: mapSqliteAccountRow(inserted!),
        isNewAccount: true,
      };
    });
  }

  async restoreStandaloneAccountRow(account: AccountRecord): Promise<void> {
    await this.driver.withTransaction(async (tx) => {
      const existing = await tx.getFirst<{ provider_sub: string }>(
        `SELECT provider_sub FROM accounts WHERE id = ?`,
        [account.id],
      );
      await upsertAccountRowInTx(tx, account, existing?.provider_sub ?? `google:${account.id}`);
    });
  }

  async setAccountSyncError(
    accountId: string,
    syncError: string | null,
    nowIso = new Date().toISOString(),
  ): Promise<AccountRecord | null> {
    return this.driver.withTransaction(async (tx) => {
      const existing = await tx.getFirst<{ id: string }>(
        `SELECT id FROM accounts WHERE id = ?`,
        [accountId],
      );
      if (!existing) return null;
      const nextSeq = await allocateNextChangeSeq(tx, nowIso);
      await tx.run(
        `UPDATE accounts
         SET sync_error = ?,
             change_seq = CAST(? AS INTEGER),
             updated_at = ?
         WHERE id = ?`,
        [syncError, nextSeq, nowIso, accountId],
      );
      const row = await tx.getFirst<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts WHERE id = ?`,
        [accountId],
      );
      return row ? mapSqliteAccountRow(row) : null;
    });
  }

  async patchStandaloneAccount(
    accountId: string,
    patch: PatchAccountRequest,
    nowIso = new Date().toISOString(),
  ): Promise<{ account: AccountRecord; calendars: SubCalendarRecord[] } | null> {
    return this.driver.withTransaction(async (tx) => {
      const existing = await tx.getFirst<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts WHERE id = ?`,
        [accountId],
      );
      if (!existing) return null;

      if (
        patch.shortLabel !== undefined ||
        patch.colorHex !== undefined ||
        patch.enabled !== undefined
      ) {
        const nextSeq = await allocateNextChangeSeq(tx, nowIso);
        await tx.run(
          `UPDATE accounts
           SET short_label = COALESCE(?, short_label),
               color_hex = COALESCE(?, color_hex),
               enabled = COALESCE(?, enabled),
               change_seq = CAST(? AS INTEGER),
               updated_at = ?
           WHERE id = ?`,
          [
            patch.shortLabel ?? null,
            patch.colorHex ?? null,
            patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
            nextSeq,
            nowIso,
            accountId,
          ],
        );
      }

      if (patch.calendars && patch.calendars.length > 0) {
        for (const calPatch of patch.calendars) {
          if (calPatch.visible === undefined && calPatch.muted === undefined) {
            continue;
          }
          const calSeq = await allocateNextChangeSeq(tx, nowIso);
          await tx.run(
            `UPDATE calendars
             SET visible = COALESCE(?, visible),
                 muted = COALESCE(?, muted),
                 change_seq = CAST(? AS INTEGER),
                 updated_at = ?
             WHERE id = ? AND account_id = ?`,
            [
              calPatch.visible === undefined ? null : calPatch.visible ? 1 : 0,
              calPatch.muted === undefined ? null : calPatch.muted ? 1 : 0,
              calSeq,
              nowIso,
              calPatch.id,
              accountId,
            ],
          );
        }
      }

      const updatedAccount = await tx.getFirst<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_SQL} FROM accounts WHERE id = ?`,
        [accountId],
      );
      const updatedCalendars = await tx.getAll<RawCalendarRow>(
        `SELECT ${CALENDAR_SELECT_SQL}
         FROM calendars
         WHERE account_id = ?
         ORDER BY is_primary DESC, summary ASC, id ASC`,
        [accountId],
      );
      return {
        account: mapSqliteAccountRow(updatedAccount!),
        calendars: updatedCalendars.map(mapSqliteCalendarRow),
      };
    });
  }

  async deleteStandaloneAccount(
    accountId: string,
    nowIso = new Date().toISOString(),
  ): Promise<boolean> {
    return this.driver.withTransaction(async (tx) => {
      const del = await tx.run(`DELETE FROM accounts WHERE id = ?`, [accountId]);
      if (del.changes === 0) {
        return false;
      }
      const nextSeq = await allocateNextChangeSeq(tx, nowIso);
      await tx.run(
        `UPDATE sync_meta
         SET min_valid_seq = CAST(? AS INTEGER),
             updated_at = ?
         WHERE id = 1`,
        [nextSeq, nowIso],
      );
      return true;
    });
  }

  async seedGlobalChangeSeq(cursorDecimal: string, nowIso = new Date().toISOString()): Promise<void> {
    const normalized = normalizeInt64Cursor(cursorDecimal, "global_change_seq");
    await this.driver.run(
      `UPDATE sync_meta
       SET global_change_seq = CAST(? AS INTEGER),
           updated_at = ?
       WHERE id = 1`,
      [normalized, nowIso],
    );
  }

  async upsertStandaloneCalendar(
    cal: Omit<SubCalendarRecord, "changeSeq" | "updatedAt"> & {
      changeSeq?: string;
      updatedAt?: string;
    },
  ): Promise<SubCalendarRecord> {
    const nowIso = cal.updatedAt ?? new Date().toISOString();
    return this.driver.withTransaction(async (tx) => {
      const seq = cal.changeSeq
        ? await ensureGlobalChangeSeqAtLeastInTx(tx, cal.changeSeq, nowIso)
        : await allocateNextChangeSeqInTx(tx, nowIso);
      const record: SubCalendarRecord = {
        ...cal,
        changeSeq: seq,
        updatedAt: nowIso,
      };
      return upsertStandaloneCalendarNaturalInTx(tx, record);
    });
  }

  async upsertStandaloneEvent(
    event: Omit<CalendarEventRecord, "changeSeq" | "updatedAt"> & {
      changeSeq?: string;
      updatedAt?: string;
    },
  ): Promise<CalendarEventRecord> {
    const nowIso = event.updatedAt ?? new Date().toISOString();
    return this.driver.withTransaction(async (tx) => {
      const seq = event.changeSeq
        ? await ensureGlobalChangeSeqAtLeastInTx(tx, event.changeSeq, nowIso)
        : await allocateNextChangeSeqInTx(tx, nowIso);
      const record: CalendarEventRecord = {
        ...event,
        changeSeq: seq,
        updatedAt: nowIso,
      };
      return upsertStandaloneEventNaturalInTx(tx, record);
    });
  }

  async getSyncCursor(subCalendarId: string): Promise<SyncCursorRecord | null> {
    const row = await this.driver.getFirst<{
      sub_calendar_id: string;
      account_id: string;
      sync_token: string | null;
      window_min: string | null;
      window_max: string | null;
      last_synced_at: string | null;
      updated_at: string;
    }>(
      `SELECT sub_calendar_id, account_id, sync_token, window_min, window_max, last_synced_at, updated_at
       FROM sync_cursors
       WHERE sub_calendar_id = ?
       LIMIT 1`,
      [subCalendarId],
    );
    if (!row) return null;
    return {
      subCalendarId: row.sub_calendar_id,
      accountId: row.account_id,
      syncToken: row.sync_token ?? null,
      windowMin: row.window_min ?? null,
      windowMax: row.window_max ?? null,
      lastSyncedAt: row.last_synced_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  async upsertSyncCursor(params: {
    subCalendarId: string;
    accountId: string;
    syncToken: string | null;
    windowMin?: string | null;
    windowMax?: string | null;
    lastSyncedAt?: string | null;
    updatedAt?: string;
  }): Promise<void> {
    await upsertSyncCursorInTx(this.driver, params);
  }

  async listSplitRecoveryEntries(accountId?: string): Promise<SplitRecoveryJournalRecord[]> {
    const rows = accountId
      ? await this.driver.getAll<RawSplitJournalRow>(
          `SELECT * FROM split_recovery_journal WHERE account_id = ? ORDER BY created_at ASC`,
          [accountId],
        )
      : await this.driver.getAll<RawSplitJournalRow>(
          `SELECT * FROM split_recovery_journal ORDER BY created_at ASC`,
        );
    return rows.map(mapSplitJournalRow);
  }

  async getSplitRecoveryEntry(splitKey: string): Promise<SplitRecoveryJournalRecord | null> {
    const row = await this.driver.getFirst<RawSplitJournalRow>(
      `SELECT * FROM split_recovery_journal WHERE split_key = ? LIMIT 1`,
      [splitKey],
    );
    return row ? mapSplitJournalRow(row) : null;
  }

  async deleteSplitRecoveryEntry(splitKey: string): Promise<void> {
    await this.driver.run(`DELETE FROM split_recovery_journal WHERE split_key = ?`, [splitKey]);
  }

  async upsertSplitRecoveryEntry(params: {
    splitKey: string;
    opKind?: SplitJournalOpKind;
    accountId: string;
    subCalendarId: string;
    masterGoogleEventId: string;
    targetInstanceGoogleEventId: string;
    deterministicSplitGoogleEventId: string;
    originalMasterRecurrence: readonly string[];
    splitPayload: Record<string, unknown>;
    state: string;
    lastError?: string | null;
    nowIso?: string;
  }): Promise<void> {
    await this.driver.withTransaction(async (tx) => {
      await upsertSplitRecoveryEntryInTx(tx, params);
    });
  }

  async getKvPref(key: string): Promise<string | null> {
    const row = await this.driver.getFirst<{ value: string }>(
      `SELECT value FROM kv_prefs WHERE key = ?`,
      [key],
    );
    return row ? row.value : null;
  }

  async setKvPref(key: string, value: string, nowIso = new Date().toISOString()): Promise<void> {
    await this.driver.run(
      `INSERT INTO kv_prefs (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [key, value, nowIso],
    );
  }

  async deleteKvPref(key: string): Promise<void> {
    await this.driver.run(`DELETE FROM kv_prefs WHERE key = ?`, [key]);
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}
