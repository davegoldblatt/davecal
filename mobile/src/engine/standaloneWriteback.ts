import { zonedDayStartMs } from "@/client/layout/dateGrid";
import { addDaysToDateKey } from "@/client/slots/timezones";
import {
  GoogleApiError,
  type GoogleEventAttendee,
  type GoogleEventItem,
} from "@/server/google/calendar-api";
import {
  deleteGoogleEvent,
  fetchGoogleEventById,
  type GoogleConferencePayload,
  type GoogleEventWithRecurrence,
  type GoogleEventWritePayload,
  insertGoogleEvent,
  listGoogleEventInstances,
  patchGoogleEvent,
} from "@/server/google/calendar-write-api";
import {
  DAVECAL_CONFERENCE_URL_PROP,
  extractConferenceUrl,
  normalizeCustomConferenceUrl,
} from "@/server/google/conference";
import {
  buildSplitRecurrenceRules,
  countScheduledRruleSlotsBefore,
  type GoogleDateField,
  getGoogleDateComparableMs,
  parseOriginalStartMsFromGoogleInstanceId,
  parseRruleCount,
  shiftRecurrenceRulesForNewStart,
  UnsupportedRecurrenceDayShiftError,
} from "@/server/writeback/recurrence";
import type {
  AttendeeRecord,
  CalendarEventRecord,
  CreateEventRequest,
  ResponseStatus,
  RsvpEventRequest,
  UpdateEventRequest,
  VideoCallMode,
} from "@/types/calendar";
import type { GoogleFetchLike } from "../auth/googlePkceOAuth";
import {
  allocateNextChangeSeqInTx,
  EVENT_SELECT_SQL,
  type LocalCalendarDatabase,
  mapSqliteEventRow,
  type RawEventRow,
  scrubSplitRecoveryForCalendarInTx,
  type SplitRecoveryJournalRecord,
  tombstoneStandaloneEventsByGoogleIdsInTx,
  upsertSplitRecoveryEntryInTx,
  upsertStandaloneEventNaturalInTx,
} from "../storage/localDatabase";
import { sha256Hex } from "../storage/sha256";
import type { SqliteExecutor } from "../storage/sqliteDriver";
import { WritebackError } from "./errors";
import {
  createMobileGoogleFetch,
  DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
  generateMobileUuid,
  normalizeGoogleItemToMobileDraft,
  toCalendarEventRecord,
} from "./googleTransport";
import {
  getCalendarAccessCapabilities,
  projectGoogleEventForRole,
} from "./permissions";
import {
  computeStandaloneSyncWindow,
  type StandaloneAccessTokenProvider,
} from "./standaloneSync";

const MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH = 1024;

export interface StandaloneWritebackContext {
  db: LocalCalendarDatabase;
  getAccessToken: StandaloneAccessTokenProvider;
  fetchImpl?: GoogleFetchLike;
  timeoutMs?: number;
  generateId?: () => string;
  now?: Date;
}

export interface StandaloneWritebackOptions {
  idempotencyKey?: string | null;
  previousRequestFingerprint?: string | null;
  expectedEtag?: string | null;
  now?: Date;
}

export interface SplitJournalRecoverySummary {
  splitKey: string;
  opKind: "update_following" | "delete_following";
  outcome:
    | "completed_forward"
    | "restored_master"
    | "cleaned_no_op"
    | "preserved_external_delete"
    | "blocked_permission"
    | "conflict"
    | "deferred_error"
    | "skipped_locked";
  error?: string;
}

/**
 * Generates a deterministic Google Calendar v3 event ID using only lowercase hex (`[0-9a-f]{32}`),
 * which is a strict subset of Google's base32hex `[a-v0-9]{5,1024}` event ID character set.
 */
export function deriveDeterministicGoogleEventId(
  scopeKey: string,
  idempotencyKey: string,
): string {
  return sha256Hex(`${scopeKey}:${idempotencyKey.trim()}`).slice(0, 32);
}

const activeWriteLocks = new Set<string>();

function tryAcquireSortedLocks(keys: readonly string[]): (() => void) | null {
  const sorted = Array.from(new Set(keys.filter(Boolean))).sort();
  for (const key of sorted) {
    if (activeWriteLocks.has(key)) {
      return null;
    }
  }
  for (const key of sorted) {
    activeWriteLocks.add(key);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of sorted) {
      activeWriteLocks.delete(key);
    }
  };
}

function buildWriteLockKeys(params: {
  dbName: string;
  subCalendarId: string;
  googleCalendarId: string;
  googleEventId: string;
  recurringEventId?: string | null;
  iCalUid?: string | null;
}): string[] {
  const calLower = params.googleCalendarId.trim().toLowerCase();
  const keys = [
    `${params.dbName}::cal-event::${calLower}::${params.googleEventId}`,
  ];
  const masterId = params.recurringEventId?.trim() || null;
  if (masterId) {
    keys.push(`${params.dbName}::cal-series::${calLower}::${masterId}`);
    keys.push(`${params.dbName}::subcal-series::${params.subCalendarId}::${masterId}`);
    const cleanUid = params.iCalUid?.trim() || "";
    if (cleanUid) {
      keys.push(`${params.dbName}::uid-series::${cleanUid}`);
    }
  }
  return keys;
}

async function withAccountWriteToken<T>(
  ctx: StandaloneWritebackContext,
  accountId: string,
  op: (accessToken: string, googleFetch: typeof fetch) => Promise<T>,
): Promise<T> {
  const googleFetch = createMobileGoogleFetch(
    ctx.fetchImpl,
    ctx.timeoutMs ?? DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
  );
  let token = await ctx.getAccessToken(accountId);
  try {
    return await op(token, googleFetch);
  } catch (err) {
    if (err instanceof GoogleApiError && err.status === 401) {
      const rejected = token;
      token = await ctx.getAccessToken(accountId, {
        forceRefresh: true,
        rejectedAccessToken: rejected,
      });
      return op(token, googleFetch);
    }
    throw err;
  }
}

function mapGoogleWriteError(err: unknown): WritebackError {
  if (err instanceof WritebackError) return err;
  if (err instanceof GoogleApiError) {
    if (err.status === 400) {
      return new WritebackError(400, "GOOGLE_BAD_REQUEST", err.message);
    }
    if (err.status === 403) {
      return new WritebackError(403, "GOOGLE_FORBIDDEN", err.message);
    }
    if (err.status === 404 || err.status === 410) {
      return new WritebackError(404, "GOOGLE_NOT_FOUND", err.message);
    }
    if (err.status === 409 || err.status === 412) {
      return new WritebackError(409, "GOOGLE_CONFLICT", err.message);
    }
    return new WritebackError(502, "GOOGLE_API_ERROR", err.message);
  }
  return new WritebackError(
    502,
    "GOOGLE_WRITE_FAILED",
    err instanceof Error ? err.message : "Google Calendar write failed.",
  );
}

function isoToCalendarYmd(iso: string, timeZone: string): string {
  const trimmed = iso.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const midnightMatch = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/.exec(trimmed);
  if (midnightMatch) {
    return midnightMatch[1];
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new WritebackError(400, "INVALID_DATE", `Invalid event date: ${iso}`);
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const mo = parts.find((p) => p.type === "month")?.value ?? "01";
  const da = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${mo}-${da}`;
}

function buildGoogleTimingFields(params: {
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string;
  clearOpposite?: boolean;
}): { start: GoogleDateField; end: GoogleDateField } {
  if (params.isAllDay) {
    const startDate = isoToCalendarYmd(params.startIso, params.timeZone);
    let endDate = isoToCalendarYmd(params.endIso, params.timeZone);
    if (endDate <= startDate) {
      endDate = addDaysToDateKey(startDate, 1);
    }
    return {
      start: params.clearOpposite ? { date: startDate, dateTime: null } : { date: startDate },
      end: params.clearOpposite ? { date: endDate, dateTime: null } : { date: endDate },
    };
  }

  const startMs = Date.parse(params.startIso);
  const endMs = Date.parse(params.endIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new WritebackError(
      400,
      "INVALID_TIME_RANGE",
      "Timed event endIso must be strictly after startIso.",
    );
  }
  const startDt = new Date(startMs).toISOString();
  const endDt = new Date(endMs).toISOString();
  return {
    start: params.clearOpposite
      ? { dateTime: startDt, timeZone: params.timeZone, date: null }
      : { dateTime: startDt, timeZone: params.timeZone },
    end: params.clearOpposite
      ? { dateTime: endDt, timeZone: params.timeZone, date: null }
      : { dateTime: endDt, timeZone: params.timeZone },
  };
}

function normalizeEmailList(emails: readonly string[] | undefined): string[] | undefined {
  if (!emails) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    const norm = raw.trim().toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function buildAttendeesFromEmails(
  emails: readonly string[],
  existingAttendees: readonly AttendeeRecord[] = [],
  organizerEmail?: string | null,
): GoogleEventAttendee[] {
  const existingByEmail = new Map(
    existingAttendees.map((a) => [a.email.toLowerCase(), a]),
  );
  const normOrg = organizerEmail?.trim().toLowerCase() || null;
  return emails.map((email) => {
    const prior = existingByEmail.get(email);
    const isOrg = Boolean(prior?.organizer) || (normOrg !== null && email === normOrg);
    return {
      email,
      ...(prior?.displayName ? { displayName: prior.displayName } : {}),
      ...(isOrg ? { organizer: true } : {}),
      ...(prior?.responseStatus
        ? { responseStatus: prior.responseStatus }
        : isOrg
          ? { responseStatus: "accepted" }
          : {}),
    };
  });
}

function resolveCreateVideoCall(req: CreateEventRequest): {
  mode: VideoCallMode;
  customUrl: string | null;
} {
  if (req.videoCallMode === "custom_url") {
    const normalized = normalizeCustomConferenceUrl(req.customConferenceUrl);
    if (!normalized) {
      throw new WritebackError(
        400,
        "INVALID_CONFERENCE_URL",
        "Enter a valid https:// video call link.",
      );
    }
    if (normalized.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
      throw new WritebackError(
        400,
        "INVALID_CONFERENCE_URL",
        "Custom video call link exceeds Google Calendar's 1,024-character property limit.",
      );
    }
    return { mode: "custom_url", customUrl: normalized };
  }
  if (
    req.videoCallMode === "google_meet" ||
    (req.videoCallMode === undefined && Boolean(req.createMeetLink))
  ) {
    return { mode: "google_meet", customUrl: null };
  }
  return { mode: "none", customUrl: null };
}

function appendVideoCallLineToDescription(
  description: string | null | undefined,
  customUrl: string,
): string {
  const existing = description ?? "";
  if (existing.includes(customUrl)) {
    return existing;
  }
  const trimmed = existing.trim();
  return trimmed ? `${trimmed}\n\nVideo call: ${customUrl}` : `Video call: ${customUrl}`;
}

function stripPriorConferenceUrlFromDescription(
  description: string | null | undefined,
  priorUrl: string | null | undefined,
): string | null | undefined {
  if (description === undefined || description === null || !priorUrl) {
    return description;
  }
  const trimmedUrl = priorUrl.trim();
  if (!trimmedUrl || !description.includes(trimmedUrl)) {
    return description;
  }
  const escaped = trimmedUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const labeledLineRe = new RegExp(
    `(?:^|\\r?\\n)\\s*Video call:\\s*${escaped}\\s*(?=\\r?\\n|$)`,
    "gi",
  );
  let next = description.replace(labeledLineRe, "");
  if (next === description) {
    const standaloneLineRe = new RegExp(
      `(?:^|\\r?\\n)\\s*${escaped}\\s*(?=\\r?\\n|$)`,
      "g",
    );
    next = description.replace(standaloneLineRe, "");
  }
  return next.replace(/\n{3,}/g, "\n\n").trim();
}

function canonicalizeGuestTokensForSignature(
  attendees: readonly GoogleEventAttendee[] | undefined,
  ownerEmailLower: string | null,
): string[] {
  if (!attendees || attendees.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const att of attendees) {
    const email = att.email?.trim().toLowerCase() ?? "";
    if (!email) continue;
    if (ownerEmailLower && email === ownerEmailLower && (att.self || att.organizer)) {
      continue;
    }
    if (ownerEmailLower && email === ownerEmailLower) {
      continue;
    }
    if (!ownerEmailLower && (att.self || att.organizer)) {
      continue;
    }
    const status = att.responseStatus?.trim() || "needsAction";
    const tok = `${email}:${status}`;
    if (!seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  return tokens.sort();
}

function computeContentSignatureHash(params: {
  summary: string;
  isAllDay: boolean;
  startToken: string;
  endToken: string;
  location: string | null;
  description: string | null;
  guestTokens?: readonly string[];
  hasGoogleMeet?: boolean;
  customConferenceUrl?: string | null;
  visibility?: string;
  transparency?: string;
}): string {
  return sha256Hex(
    JSON.stringify({
      summary: params.summary.trim(),
      isAllDay: params.isAllDay,
      startToken: params.startToken,
      endToken: params.endToken,
      location: params.location?.trim() || null,
      description: params.description ?? null,
      guestTokens: params.guestTokens ?? [],
      hasGoogleMeet: Boolean(params.hasGoogleMeet),
      customConferenceUrl: params.customConferenceUrl?.trim() || null,
      visibility: params.visibility ?? "default",
      transparency: params.transparency ?? "opaque",
    }),
  ).slice(0, 32);
}

function computeGoogleItemContentHash(
  item: GoogleEventWithRecurrence,
  ownerEmail?: string | null,
): string {
  const isAllDay = Boolean(item.start?.date && !item.start?.dateTime);
  const startToken = isAllDay
    ? (item.start?.date?.slice(0, 10) ?? "")
    : item.start?.dateTime
      ? new Date(item.start.dateTime).toISOString()
      : "";
  const endToken = isAllDay
    ? (item.end?.date?.slice(0, 10) ?? "")
    : item.end?.dateTime
      ? new Date(item.end.dateTime).toISOString()
      : "";
  const ownerEmailLower =
    ownerEmail?.trim().toLowerCase() ||
    item.organizer?.email?.trim().toLowerCase() ||
    null;
  const hasGoogleMeet = Boolean(item.conferenceData || item.hangoutLink);
  const customConferenceUrl =
    item.extendedProperties?.shared?.[DAVECAL_CONFERENCE_URL_PROP]?.trim() || null;

  return computeContentSignatureHash({
    summary: item.summary ?? "",
    isAllDay,
    startToken,
    endToken,
    location: item.location ?? null,
    description: item.description ?? null,
    guestTokens: canonicalizeGuestTokensForSignature(item.attendees, ownerEmailLower),
    hasGoogleMeet,
    customConferenceUrl,
    visibility: item.visibility ?? "default",
    transparency: item.transparency ?? "opaque",
  });
}

function computeCreateFingerprint(
  req: CreateEventRequest,
  timing: { start: GoogleDateField; end: GoogleDateField },
  video: { mode: VideoCallMode; customUrl: string | null },
  effectiveLocation: string | null,
  effectiveDescription: string | undefined,
  ownerEmail: string,
): { reqFingerprint: string; contentHash: string } {
  const isAllDay = Boolean(req.isAllDay);
  const startToken = isAllDay ? (timing.start.date ?? "") : (timing.start.dateTime ?? "");
  const endToken = isAllDay ? (timing.end.date ?? "") : (timing.end.dateTime ?? "");
  const ownerEmailLower = ownerEmail.trim().toLowerCase();
  const normalizedInvitees = (normalizeEmailList(req.attendeeEmails) ?? []).slice().sort();
  const guestTokens = normalizedInvitees
    .filter((email) => email !== ownerEmailLower)
    .map((email) => `${email}:needsAction`);

  const contentHash = computeContentSignatureHash({
    summary: req.title.trim(),
    isAllDay,
    startToken,
    endToken,
    location: effectiveLocation,
    description: effectiveDescription ?? null,
    guestTokens,
    hasGoogleMeet: video.mode === "google_meet",
    customConferenceUrl: video.mode === "custom_url" ? video.customUrl : null,
    visibility: "default",
    transparency: "opaque",
  });
  const canonical = {
    accountId: req.accountId,
    subCalendarId: req.subCalendarId ?? null,
    contentHash,
    attendeeEmails: normalizedInvitees,
    videoMode: video.mode,
    customUrl: video.customUrl,
  };
  return {
    reqFingerprint: sha256Hex(JSON.stringify(canonical)).slice(0, 32),
    contentHash,
  };
}

export function computeStandaloneCreateRequestFingerprint(
  req: CreateEventRequest,
  ownerEmail: string,
  fallbackTimeZone = "UTC",
): string {
  const timeZone = req.timeZone || fallbackTimeZone || "UTC";
  const isAllDay = Boolean(req.isAllDay);
  const timing = buildGoogleTimingFields({
    startIso: req.startIso,
    endIso: req.endIso,
    isAllDay,
    timeZone,
  });
  const video = resolveCreateVideoCall(req);
  const trimmedLocation = req.location?.trim() || null;
  const effectiveLocation =
    video.mode === "custom_url" && video.customUrl && !trimmedLocation
      ? video.customUrl
      : trimmedLocation;
  const effectiveDescription =
    video.mode === "custom_url" &&
    video.customUrl &&
    trimmedLocation &&
    trimmedLocation !== video.customUrl
      ? appendVideoCallLineToDescription(req.description, video.customUrl)
      : req.description;
  return computeCreateFingerprint(
    req,
    timing,
    video,
    effectiveLocation,
    effectiveDescription,
    ownerEmail,
  ).reqFingerprint;
}

interface JoinedSqliteEventContext {
  event: CalendarEventRecord;
  accountEmail: string;
  accountEnabled: boolean;
  googleCalendarId: string;
  calendarAccessRole: string;
  calendarTimeZone: string;
}

async function loadEventContextFromSqlite(
  db: LocalCalendarDatabase,
  eventId: string,
  options?: { allowDeleted?: boolean },
): Promise<JoinedSqliteEventContext> {
  const raw = await db.driver.getFirst<
    RawEventRow & {
      account_email: string;
      account_enabled: number;
      google_calendar_id: string;
      calendar_access_role: string;
      calendar_time_zone: string;
    }
  >(
    `SELECT e.id, e.account_id, e.sub_calendar_id, e.google_event_id, e.ical_uid,
            e.status, e.title, e.description, e.location, e.html_link, e.conference_url,
            e.start_iso, e.end_iso, e.is_all_day, e.time_zone, e.organizer_email,
            e.self_response_status, e.attendees_json, e.recurring_event_id, e.etag,
            e.deleted_at, CAST(e.change_seq AS TEXT) AS change_seq, e.updated_at,
            a.email AS account_email, a.enabled AS account_enabled,
            c.google_calendar_id, c.access_role AS calendar_access_role,
            c.time_zone AS calendar_time_zone
     FROM events e
     JOIN accounts a ON a.id = e.account_id
     JOIN calendars c ON c.id = e.sub_calendar_id
     WHERE e.id = ?
     LIMIT 1`,
    [eventId],
  );
  if (!raw) {
    throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found.`);
  }
  const event = mapSqliteEventRow(raw);
  if (!options?.allowDeleted && (event.deletedAt !== null || event.status === "cancelled")) {
    throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found.`);
  }
  return {
    event,
    accountEmail: raw.account_email,
    accountEnabled: Number(raw.account_enabled) !== 0,
    googleCalendarId: raw.google_calendar_id,
    calendarAccessRole: raw.calendar_access_role,
    calendarTimeZone: raw.calendar_time_zone,
  };
}

function assertWritableEventContext(ctxRow: JoinedSqliteEventContext): void {
  if (!ctxRow.accountEnabled) {
    throw new WritebackError(403, "ACCOUNT_DISABLED", "Owning Google account is disabled.");
  }
  if (!getCalendarAccessCapabilities(ctxRow.calendarAccessRole).canWriteOrdinary) {
    throw new WritebackError(
      403,
      "CALENDAR_READ_ONLY",
      `Calendar access role '${ctxRow.calendarAccessRole}' does not allow modifications.`,
    );
  }
}

async function assertLiveCalendarAccessInTx(
  tx: SqliteExecutor,
  subCalendarId: string,
  requireWritable: boolean,
): Promise<{ accessRole: string; timeZone: string }> {
  const row = await tx.getFirst<{ access_role: string; time_zone: string }>(
    `SELECT access_role, time_zone FROM calendars WHERE id = ? LIMIT 1`,
    [subCalendarId],
  );
  const caps = getCalendarAccessCapabilities(row?.access_role);
  if (!row || !caps.canReadFreeBusy) {
    throw new WritebackError(
      403,
      "CALENDAR_ACCESS_REVOKED",
      "Calendar access was revoked while the mutation was in flight.",
    );
  }
  if (requireWritable && !caps.canWriteOrdinary) {
    throw new WritebackError(
      403,
      "READ_ONLY_CALENDAR",
      "Calendar write permission was downgraded while the mutation was in flight.",
    );
  }
  return { accessRole: row.access_role, timeZone: row.time_zone };
}

interface MirrorCalendarRow extends Record<string, unknown> {
  sub_calendar_id: string;
  account_id: string;
  google_calendar_id: string;
  access_role: string;
  time_zone: string;
  account_email: string;
}

async function findSameGoogleCalendarMirrorsInTx(
  tx: SqliteExecutor,
  googleCalendarId: string,
  excludeSubCalendarId: string,
): Promise<MirrorCalendarRow[]> {
  const trimmed = googleCalendarId.trim();
  if (!trimmed || trimmed.toLowerCase() === "primary") {
    return [];
  }
  const rows = await tx.getAll<MirrorCalendarRow>(
    `SELECT c.id AS sub_calendar_id,
            c.account_id,
            c.google_calendar_id,
            c.access_role,
            c.time_zone,
            a.email AS account_email
     FROM calendars c
     JOIN accounts a ON a.id = c.account_id
     WHERE LOWER(c.google_calendar_id) = LOWER(?)
       AND LOWER(c.google_calendar_id) <> 'primary'
       AND c.id <> ?`,
    [trimmed, excludeSubCalendarId],
  );
  return rows.filter((r) => getCalendarAccessCapabilities(r.access_role).canReadFreeBusy);
}

async function propagateSameCalendarMirrorUpsertsInTx(
  tx: SqliteExecutor,
  params: {
    googleCalendarId: string;
    excludeSubCalendarId: string;
    items: readonly GoogleEventItem[];
    nowIso: string;
    generateId?: () => string;
  },
): Promise<CalendarEventRecord[]> {
  if (params.items.length === 0) return [];
  const mirrors = await findSameGoogleCalendarMirrorsInTx(
    tx,
    params.googleCalendarId,
    params.excludeSubCalendarId,
  );
  if (mirrors.length === 0) return [];

  const savedMirrors: CalendarEventRecord[] = [];
  for (const mirror of mirrors) {
    for (const item of params.items) {
      const projected = projectGoogleEventForRole(item, mirror.access_role, {
        stripSelf: true,
        isCrossAccountMirror: true,
        destinationAccountEmail: mirror.account_email,
      });
      if (!projected) continue;

      const draft = normalizeGoogleItemToMobileDraft({
        accountId: mirror.account_id,
        accountEmail: mirror.account_email,
        subCalendarId: mirror.sub_calendar_id,
        calendarTimeZone: mirror.time_zone,
        item: projected,
        generateId: params.generateId,
        preserveSourceSelf: false,
      });
      const nextSeq = await allocateNextChangeSeqInTx(tx, params.nowIso);
      const saved = await upsertStandaloneEventNaturalInTx(
        tx,
        toCalendarEventRecord(draft, {
          changeSeq: nextSeq,
          updatedAt: params.nowIso,
          deletedAt: null,
        }),
      );
      savedMirrors.push(saved);
    }
  }
  return savedMirrors;
}

async function propagateSameCalendarMirrorTombstonesInTx(
  tx: SqliteExecutor,
  params: {
    googleCalendarId: string;
    excludeSubCalendarId: string;
    googleEventIds: readonly string[];
    nowIso: string;
  },
): Promise<string[]> {
  if (params.googleEventIds.length === 0) return [];
  const mirrors = await findSameGoogleCalendarMirrorsInTx(
    tx,
    params.googleCalendarId,
    params.excludeSubCalendarId,
  );
  const deletedIds: string[] = [];
  for (const mirror of mirrors) {
    const res = await tombstoneStandaloneEventsByGoogleIdsInTx(
      tx,
      mirror.sub_calendar_id,
      params.googleEventIds,
      params.nowIso,
    );
    deletedIds.push(...res.tombstonedRowIds);
  }
  return deletedIds;
}

function isContextSelfOrganized(ctxRow: JoinedSqliteEventContext): boolean {
  const org = ctxRow.event.organizerEmail?.trim().toLowerCase() ?? "";
  return Boolean(org) && org === ctxRow.accountEmail.trim().toLowerCase();
}

async function propagateOrganizerICalUidUpdateInTx(
  tx: SqliteExecutor,
  params: {
    sourceContext: JoinedSqliteEventContext;
    updatedItem: GoogleEventWithRecurrence;
    nowIso: string;
    generateId?: () => string;
  },
): Promise<CalendarEventRecord[]> {
  const cleanUid = params.sourceContext.event.iCalUid?.trim() ?? "";
  if (!cleanUid || !isContextSelfOrganized(params.sourceContext)) {
    return [];
  }

  const siblings = await tx.getAll<{
    id: string;
    google_event_id: string;
    recurring_event_id: string | null;
    etag: string | null;
    html_link: string | null;
    self_response_status: string | null;
    sub_calendar_id: string;
    account_id: string;
    account_email: string;
    access_role: string;
    time_zone: string;
  }>(
    `SELECT e.id, e.google_event_id, e.recurring_event_id, e.etag, e.html_link,
            e.self_response_status, e.sub_calendar_id, e.account_id,
            a.email AS account_email, c.access_role, c.time_zone
     FROM events e
     JOIN calendars c ON c.id = e.sub_calendar_id
     JOIN accounts a ON a.id = e.account_id
     WHERE e.ical_uid = ?
       AND e.start_iso = ?
       AND LOWER(c.google_calendar_id) <> LOWER(?)
       AND e.deleted_at IS NULL
       AND e.status <> 'cancelled'`,
    [
      cleanUid,
      params.sourceContext.event.startIso,
      params.sourceContext.googleCalendarId,
    ],
  );

  const updatedMirrors: CalendarEventRecord[] = [];
  for (const sib of siblings) {
    if (!getCalendarAccessCapabilities(sib.access_role).canReadFreeBusy) {
      continue;
    }
    const projected = projectGoogleEventForRole(
      {
        ...params.updatedItem,
        id: sib.google_event_id,
        recurringEventId: sib.recurring_event_id ?? params.updatedItem.recurringEventId,
        etag: sib.etag ?? undefined,
        htmlLink: sib.html_link ?? undefined,
      },
      sib.access_role,
      {
        stripSelf: true,
        isCrossAccountMirror: true,
        destinationAccountEmail: sib.account_email,
      },
    );
    if (!projected) continue;

    const draft = normalizeGoogleItemToMobileDraft({
      accountId: sib.account_id,
      accountEmail: sib.account_email,
      subCalendarId: sib.sub_calendar_id,
      calendarTimeZone: sib.time_zone,
      item: projected,
      generateId: params.generateId,
      preserveSourceSelf: false,
    });
    const preservedSelfStatus =
      draft.selfResponseStatus ??
      ((sib.self_response_status as ResponseStatus | null) ?? null);
    const nextSeq = await allocateNextChangeSeqInTx(tx, params.nowIso);
    const saved = await upsertStandaloneEventNaturalInTx(
      tx,
      toCalendarEventRecord(
        {
          ...draft,
          selfResponseStatus: preservedSelfStatus,
        },
        {
          id: sib.id,
          changeSeq: nextSeq,
          updatedAt: params.nowIso,
          deletedAt: null,
        },
      ),
    );
    updatedMirrors.push(saved);
  }

  return updatedMirrors;
}

async function propagateOrganizerICalUidTombstoneInTx(
  tx: SqliteExecutor,
  params: {
    sourceContext: JoinedSqliteEventContext;
    nowIso: string;
  },
): Promise<string[]> {
  const cleanUid = params.sourceContext.event.iCalUid?.trim() ?? "";
  if (!cleanUid || !isContextSelfOrganized(params.sourceContext)) {
    return [];
  }

  const siblings = await tx.getAll<{ sub_calendar_id: string; google_event_id: string }>(
    `SELECT e.sub_calendar_id, e.google_event_id
     FROM events e
     JOIN calendars c ON c.id = e.sub_calendar_id
     WHERE e.ical_uid = ?
       AND e.start_iso = ?
       AND LOWER(c.google_calendar_id) <> LOWER(?)
       AND e.deleted_at IS NULL
       AND e.status <> 'cancelled'`,
    [
      cleanUid,
      params.sourceContext.event.startIso,
      params.sourceContext.googleCalendarId,
    ],
  );

  const deletedIds: string[] = [];
  for (const sib of siblings) {
    const res = await tombstoneStandaloneEventsByGoogleIdsInTx(
      tx,
      sib.sub_calendar_id,
      [sib.google_event_id],
      params.nowIso,
    );
    deletedIds.push(...res.tombstonedRowIds);
  }
  return deletedIds;
}

async function commitSingleEventWithConcurrencyGuard(
  ctx: StandaloneWritebackContext,
  params: {
    accountId: string;
    accountEmail: string;
    subCalendarId: string;
    googleCalendarId: string;
    item: GoogleEventWithRecurrence;
    startSeq: bigint;
    nowIso: string;
    overrideSelfResponseStatus?: ResponseStatus;
    sourceContextForOrganizerICal?: JoinedSqliteEventContext;
  },
): Promise<{
  event: CalendarEventRecord;
  mirroredEvents: CalendarEventRecord[];
}> {
  const tryCommitInTx = async (
    googleItem: GoogleEventWithRecurrence,
    guardSeq: bigint,
  ): Promise<
    | { kind: "committed"; event: CalendarEventRecord; mirroredEvents: CalendarEventRecord[] }
    | { kind: "stale_race" }
  > =>
    ctx.db.withTransaction(async (tx) => {
      const liveCal = await assertLiveCalendarAccessInTx(tx, params.subCalendarId, true);
      const existingRaw = await tx.getFirst<RawEventRow>(
        `SELECT ${EVENT_SELECT_SQL}
         FROM events
         WHERE sub_calendar_id = ? AND google_event_id = ?
         LIMIT 1`,
        [params.subCalendarId, googleItem.id],
      );
      if (existingRaw && BigInt(existingRaw.change_seq) > guardSeq) {
        if (
          existingRaw.deleted_at === null &&
          existingRaw.status !== "cancelled" &&
          existingRaw.etag === (googleItem.etag ?? null)
        ) {
          return {
            kind: "committed",
            event: mapSqliteEventRow(existingRaw),
            mirroredEvents: [],
          };
        }
        return { kind: "stale_race" };
      }

      const projected = projectGoogleEventForRole(googleItem, liveCal.accessRole);
      if (!projected) {
        throw new WritebackError(
          403,
          "CALENDAR_ACCESS_REVOKED",
          "Calendar access was revoked while saving event.",
        );
      }
      const draft = normalizeGoogleItemToMobileDraft({
        accountId: params.accountId,
        accountEmail: params.accountEmail,
        subCalendarId: params.subCalendarId,
        calendarTimeZone: liveCal.timeZone,
        item: projected,
        generateId: ctx.generateId,
        preserveSourceSelf: true,
      });
      if (params.overrideSelfResponseStatus) {
        draft.selfResponseStatus = params.overrideSelfResponseStatus;
      }
      const nextSeq = await allocateNextChangeSeqInTx(tx, params.nowIso);
      const saved = await upsertStandaloneEventNaturalInTx(
        tx,
        toCalendarEventRecord(draft, {
          id: existingRaw?.id ?? draft.id,
          changeSeq: nextSeq,
          updatedAt: params.nowIso,
          deletedAt: null,
        }),
      );

      const sameCalMirrors = await propagateSameCalendarMirrorUpsertsInTx(tx, {
        googleCalendarId: params.googleCalendarId,
        excludeSubCalendarId: params.subCalendarId,
        items: [googleItem],
        nowIso: params.nowIso,
        generateId: ctx.generateId,
      });
      const orgMirrors = params.sourceContextForOrganizerICal
        ? await propagateOrganizerICalUidUpdateInTx(tx, {
            sourceContext: params.sourceContextForOrganizerICal,
            updatedItem: googleItem,
            nowIso: params.nowIso,
            generateId: ctx.generateId,
          })
        : [];

      return {
        kind: "committed",
        event: saved,
        mirroredEvents: [...sameCalMirrors, ...orgMirrors],
      };
    });

  const first = await tryCommitInTx(params.item, params.startSeq);
  if (first.kind === "committed") {
    return { event: first.event, mirroredEvents: first.mirroredEvents };
  }

  // Concurrent sync or writeback modified this row while our write was in flight: fetch authoritative Google version.
  const refetchStartSeq = BigInt((await ctx.db.getSyncMeta()).globalChangeSeq);
  let authoritative: GoogleEventWithRecurrence | null = null;
  let cancelledOnGoogle = false;

  try {
    authoritative = await withAccountWriteToken(ctx, params.accountId, (token, googleFetch) =>
      fetchGoogleEventById(token, params.googleCalendarId, params.item.id, googleFetch),
    );
    if (authoritative.status === "cancelled") {
      cancelledOnGoogle = true;
    }
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
      cancelledOnGoogle = true;
    } else {
      throw mapGoogleWriteError(err);
    }
  }

  if (cancelledOnGoogle) {
    await ctx.db.withTransaction(async (tx) => {
      await tombstoneStandaloneEventsByGoogleIdsInTx(
        tx,
        params.subCalendarId,
        [params.item.id],
        params.nowIso,
      );
    });
    throw new WritebackError(404, "EVENT_NOT_FOUND", "Event was deleted concurrently on Google.");
  }

  const second = await tryCommitInTx(authoritative!, refetchStartSeq);
  if (second.kind === "committed") {
    return { event: second.event, mirroredEvents: second.mirroredEvents };
  }

  const fallback = await ctx.db.driver.getFirst<RawEventRow>(
    `SELECT ${EVENT_SELECT_SQL}
     FROM events
     WHERE sub_calendar_id = ? AND google_event_id = ?
     LIMIT 1`,
    [params.subCalendarId, params.item.id],
  );
  if (fallback && fallback.deleted_at === null) {
    return { event: mapSqliteEventRow(fallback), mirroredEvents: [] };
  }
  throw new WritebackError(409, "GOOGLE_CONFLICT", "Concurrent event modification conflict.");
}

async function handleEtagPreconditionConflict(
  ctx: StandaloneWritebackContext,
  ctxRow: JoinedSqliteEventContext,
  nowIso: string,
): Promise<never> {
  try {
    const latest = await withAccountWriteToken(
      ctx,
      ctxRow.event.accountId,
      (token, googleFetch) =>
        fetchGoogleEventById(
          token,
          ctxRow.googleCalendarId,
          ctxRow.event.googleEventId,
          googleFetch,
        ),
    );

    if (latest.status === "cancelled") {
      await ctx.db.withTransaction(async (tx) => {
        await tombstoneStandaloneEventsByGoogleIdsInTx(
          tx,
          ctxRow.event.subCalendarId,
          [ctxRow.event.googleEventId],
          nowIso,
        );
      });
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was deleted on Google Calendar since it was loaded.",
      );
    }

    const refreshed = await ctx.db.withTransaction(async (tx) => {
      const liveCal = await assertLiveCalendarAccessInTx(tx, ctxRow.event.subCalendarId, false);
      const projected = projectGoogleEventForRole(latest, liveCal.accessRole);
      if (!projected) {
        throw new WritebackError(
          403,
          "CALENDAR_ACCESS_REVOKED",
          "Calendar access was revoked while resolving conflict.",
        );
      }
      const draft = normalizeGoogleItemToMobileDraft({
        accountId: ctxRow.event.accountId,
        accountEmail: ctxRow.accountEmail,
        subCalendarId: ctxRow.event.subCalendarId,
        calendarTimeZone: liveCal.timeZone,
        item: projected,
        generateId: ctx.generateId,
        preserveSourceSelf: true,
      });
      const nextSeq = await allocateNextChangeSeqInTx(tx, nowIso);
      return upsertStandaloneEventNaturalInTx(
        tx,
        toCalendarEventRecord(draft, {
          id: ctxRow.event.id,
          changeSeq: nextSeq,
          updatedAt: nowIso,
          deletedAt: null,
        }),
      );
    });

    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event was modified on Google Calendar; refresh and retry.",
      { currentEvent: refreshed },
    );
  } catch (err) {
    if (err instanceof WritebackError) {
      throw err;
    }
    if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
      await ctx.db.withTransaction(async (tx) => {
        await tombstoneStandaloneEventsByGoogleIdsInTx(
          tx,
          ctxRow.event.subCalendarId,
          [ctxRow.event.googleEventId],
          nowIso,
        );
      });
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was deleted on Google Calendar since it was loaded.",
      );
    }
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event conflicted with a newer version on Google Calendar.",
      { currentEvent: ctxRow.event },
    );
  }
}

export async function createStandaloneEvent(
  ctx: StandaloneWritebackContext,
  request: CreateEventRequest,
  options: StandaloneWritebackOptions = {},
): Promise<{
  event: CalendarEventRecord;
  mirroredEvents: CalendarEventRecord[];
  replayed: boolean;
  requestFingerprint: string;
}> {
  const now = options.now ?? ctx.now ?? new Date();
  const nowIso = now.toISOString();

  const targetCal = request.subCalendarId
    ? await ctx.db.driver.getFirst<{
        sub_calendar_id: string;
        google_calendar_id: string;
        access_role: string;
        time_zone: string;
        account_email: string;
        account_enabled: number;
      }>(
        `SELECT c.id AS sub_calendar_id, c.google_calendar_id, c.access_role, c.time_zone,
                a.email AS account_email, a.enabled AS account_enabled
         FROM calendars c
         JOIN accounts a ON a.id = c.account_id
         WHERE c.id = ? AND c.account_id = ?
         LIMIT 1`,
        [request.subCalendarId, request.accountId],
      )
    : await ctx.db.driver.getFirst<{
        sub_calendar_id: string;
        google_calendar_id: string;
        access_role: string;
        time_zone: string;
        account_email: string;
        account_enabled: number;
      }>(
        `SELECT c.id AS sub_calendar_id, c.google_calendar_id, c.access_role, c.time_zone,
                a.email AS account_email, a.enabled AS account_enabled
         FROM calendars c
         JOIN accounts a ON a.id = c.account_id
         WHERE c.account_id = ?
         ORDER BY c.is_primary DESC, c.id ASC
         LIMIT 1`,
        [request.accountId],
      );

  if (!targetCal) {
    throw new WritebackError(
      404,
      "CALENDAR_NOT_FOUND",
      "Target account or writable calendar was not found.",
    );
  }
  if (Number(targetCal.account_enabled) === 0) {
    throw new WritebackError(
      403,
      "ACCOUNT_DISABLED",
      "Target Google account is disabled; select an enabled account.",
    );
  }
  if (!getCalendarAccessCapabilities(targetCal.access_role).canWriteOrdinary) {
    throw new WritebackError(
      403,
      "CALENDAR_READ_ONLY",
      `Target calendar has read-only access (${targetCal.access_role}).`,
    );
  }

  const startSeq = BigInt((await ctx.db.getSyncMeta()).globalChangeSeq);
  const timeZone = request.timeZone || targetCal.time_zone || "UTC";
  const isAllDay = Boolean(request.isAllDay);
  const timing = buildGoogleTimingFields({
    startIso: request.startIso,
    endIso: request.endIso,
    isAllDay,
    timeZone,
  });
  const attendeeEmails = normalizeEmailList(request.attendeeEmails);
  const video = resolveCreateVideoCall(request);

  const trimmedLocation = request.location?.trim() || null;
  const effectiveLocation =
    video.mode === "custom_url" && video.customUrl && !trimmedLocation
      ? video.customUrl
      : trimmedLocation;
  const effectiveDescription =
    video.mode === "custom_url" &&
    video.customUrl &&
    trimmedLocation &&
    trimmedLocation !== video.customUrl
      ? appendVideoCallLineToDescription(request.description, video.customUrl)
      : request.description;

  const idempotencyKey = options.idempotencyKey?.trim() || null;
  const { reqFingerprint, contentHash } = computeCreateFingerprint(
    request,
    timing,
    video,
    effectiveLocation,
    effectiveDescription,
    targetCal.account_email,
  );
  const deterministicId = idempotencyKey
    ? deriveDeterministicGoogleEventId(
        `${request.accountId}:${targetCal.google_calendar_id}`,
        idempotencyKey,
      )
    : undefined;

  const insertPayload: GoogleEventWritePayload = {
    ...(deterministicId ? { id: deterministicId } : {}),
    summary: request.title.trim(),
    ...timing,
    ...(effectiveLocation ? { location: effectiveLocation } : {}),
    ...(effectiveDescription !== undefined ? { description: effectiveDescription } : {}),
    ...(attendeeEmails !== undefined
      ? { attendees: buildAttendeesFromEmails(attendeeEmails) }
      : {}),
    extendedProperties: {
      private: {
        davecalReqHash: reqFingerprint,
        davecalContentHash: contentHash,
      },
      ...(video.mode === "custom_url" && video.customUrl
        ? {
            shared: {
              [DAVECAL_CONFERENCE_URL_PROP]: video.customUrl,
            },
          }
        : {}),
    },
    ...(video.mode === "google_meet"
      ? {
          conferenceData: {
            createRequest: {
              requestId: idempotencyKey || generateMobileUuid(ctx.generateId),
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          },
        }
      : {}),
  };

  let replayed = false;
  let savedGoogleItem: GoogleEventWithRecurrence;

  try {
    savedGoogleItem = await withAccountWriteToken(
      ctx,
      request.accountId,
      async (accessToken, googleFetch) => {
        try {
          return await insertGoogleEvent(
            accessToken,
            targetCal.google_calendar_id,
            insertPayload,
            {
              conferenceDataVersion: video.mode === "google_meet" ? 1 : 0,
              fetchFn: googleFetch,
            },
          );
        } catch (err) {
          if (deterministicId && err instanceof GoogleApiError && err.status === 409) {
            replayed = true;
            const existing = await fetchGoogleEventById(
              accessToken,
              targetCal.google_calendar_id,
              deterministicId,
              googleFetch,
            );
            if (existing.status === "cancelled") {
              throw new WritebackError(
                409,
                "GOOGLE_CONFLICT",
                "Idempotency key belongs to a cancelled Google Calendar event.",
              );
            }

            const priorReqHash = existing.extendedProperties?.private?.davecalReqHash;
            const priorContentHash = existing.extendedProperties?.private?.davecalContentHash;
            if (!priorReqHash) {
              throw new WritebackError(
                409,
                "IDEMPOTENCY_COLLISION",
                "Deterministic event ID collided with an external Google Calendar event.",
              );
            }

            // Unchanged lost-response replay: return read-only without overwriting external Google edits.
            if (priorReqHash === reqFingerprint) {
              return existing;
            }

            // Revised draft retry: verify the event on Google still matches our previous submitted draft
            // across all replaceable fields (including guests and Meet/video state) so external edits are never clobbered.
            const liveContentHash = computeGoogleItemContentHash(
              existing,
              targetCal.account_email,
            );
            const expectedPrevHash = options.previousRequestFingerprint?.trim() || null;
            if (
              (expectedPrevHash !== null && priorReqHash !== expectedPrevHash) ||
              !priorContentHash ||
              priorContentHash !== liveContentHash
            ) {
              const committedConflict = await commitSingleEventWithConcurrencyGuard(ctx, {
                accountId: request.accountId,
                accountEmail: targetCal.account_email,
                subCalendarId: targetCal.sub_calendar_id,
                googleCalendarId: targetCal.google_calendar_id,
                item: existing,
                startSeq,
                nowIso,
              });
              throw new WritebackError(
                409,
                "ETAG_CONFLICT",
                "Event was edited externally on Google Calendar before retry; refresh and retry.",
                { currentEvent: committedConflict.event },
              );
            }

            const existingHasMeet = Boolean(existing.conferenceData || existing.hangoutLink);
            const wantMeet = video.mode === "google_meet";
            const patchConference =
              wantMeet && !existingHasMeet
                ? {
                    createRequest: {
                      requestId: `${idempotencyKey ?? deterministicId}-meet`,
                      conferenceSolutionKey: { type: "hangoutsMeet" as const },
                    },
                  }
                : !wantMeet && existingHasMeet
                  ? null
                  : undefined;

            const patchPayload: GoogleEventWritePayload = {
              summary: request.title.trim(),
              ...buildGoogleTimingFields({
                startIso: request.startIso,
                endIso: request.endIso,
                isAllDay,
                timeZone,
                clearOpposite: true,
              }),
              location: effectiveLocation,
              description: effectiveDescription ?? null,
              attendees: buildAttendeesFromEmails(attendeeEmails ?? []),
              extendedProperties: {
                private: {
                  ...(existing.extendedProperties?.private ?? {}),
                  davecalReqHash: reqFingerprint,
                  davecalContentHash: contentHash,
                },
                shared: {
                  ...(existing.extendedProperties?.shared ?? {}),
                  [DAVECAL_CONFERENCE_URL_PROP]:
                    video.mode === "custom_url" && video.customUrl ? video.customUrl : "",
                },
              },
              ...(patchConference !== undefined ? { conferenceData: patchConference } : {}),
            };

            return patchGoogleEvent(
              accessToken,
              targetCal.google_calendar_id,
              deterministicId,
              patchPayload,
              {
                ifMatch: existing.etag,
                conferenceDataVersion: patchConference !== undefined ? 1 : 0,
                fetchFn: googleFetch,
              },
            );
          }
          throw err;
        }
      },
    );
  } catch (err) {
    throw mapGoogleWriteError(err);
  }

  const committed = await commitSingleEventWithConcurrencyGuard(ctx, {
    accountId: request.accountId,
    accountEmail: targetCal.account_email,
    subCalendarId: targetCal.sub_calendar_id,
    googleCalendarId: targetCal.google_calendar_id,
    item: savedGoogleItem,
    startSeq,
    nowIso,
  });

  return {
    event: committed.event,
    mirroredEvents: committed.mirroredEvents,
    replayed,
    requestFingerprint: reqFingerprint,
  };
}

function buildUpdatePayloadFromRequest(
  request: UpdateEventRequest,
  ctxRow: JoinedSqliteEventContext,
  idempotencyKey?: string | null,
  generateId?: () => string,
): { payload: GoogleEventWritePayload; conferenceDataVersion: 0 | 1 } {
  const row = ctxRow.event;
  const effectiveIsAllDay = request.isAllDay !== undefined ? request.isAllDay : row.isAllDay;
  const timeZone = row.timeZone || ctxRow.calendarTimeZone || "UTC";
  const payload: GoogleEventWritePayload = {};
  let conferenceDataVersion: 0 | 1 = 0;

  if (request.title !== undefined) {
    payload.summary = request.title.trim();
  }
  if (request.location !== undefined) {
    payload.location = request.location.trim() || null;
  }
  if (request.description !== undefined) {
    payload.description = request.description;
  }
  if (request.attendeeEmails !== undefined) {
    const normalized = normalizeEmailList(request.attendeeEmails) ?? [];
    payload.attendees = buildAttendeesFromEmails(normalized, row.attendees, row.organizerEmail);
  }
  if (
    request.startIso !== undefined ||
    request.endIso !== undefined ||
    request.isAllDay !== undefined
  ) {
    const startIso = request.startIso ?? row.startIso;
    const endIso = request.endIso ?? row.endIso;
    const timing = buildGoogleTimingFields({
      startIso,
      endIso,
      isAllDay: effectiveIsAllDay,
      timeZone,
      clearOpposite: request.isAllDay !== undefined && request.isAllDay !== row.isAllDay,
    });
    payload.start = timing.start;
    payload.end = timing.end;
  }

  if (request.videoCallMode !== undefined) {
    const priorUrl = row.conferenceUrl?.trim() || null;
    const currentLocation =
      payload.location !== undefined ? payload.location : (row.location?.trim() || null);
    const currentDescription =
      payload.description !== undefined ? payload.description : row.description;

    if (request.videoCallMode === "none") {
      payload.conferenceData = null;
      payload.extendedProperties = {
        shared: {
          [DAVECAL_CONFERENCE_URL_PROP]: "",
        },
      };
      if (priorUrl && currentLocation === priorUrl && request.location === undefined) {
        payload.location = null;
      }
      if (priorUrl) {
        const cleanedDesc = stripPriorConferenceUrlFromDescription(currentDescription, priorUrl);
        if (cleanedDesc !== currentDescription) {
          payload.description = cleanedDesc ?? "";
        }
      }
      conferenceDataVersion = 1;
    } else if (request.videoCallMode === "google_meet") {
      const seed =
        idempotencyKey?.trim() ||
        `${row.googleEventId}-${generateMobileUuid(generateId).slice(0, 8)}`;
      payload.conferenceData = {
        createRequest: {
          requestId: `${seed}-meet`,
          conferenceSolutionKey: { type: "hangoutsMeet" },
        },
      };
      payload.extendedProperties = {
        shared: {
          [DAVECAL_CONFERENCE_URL_PROP]: "",
        },
      };
      if (priorUrl && !priorUrl.toLowerCase().includes("meet.google.com")) {
        if (currentLocation === priorUrl && request.location === undefined) {
          payload.location = null;
        }
        const cleanedDesc = stripPriorConferenceUrlFromDescription(currentDescription, priorUrl);
        if (cleanedDesc !== currentDescription) {
          payload.description = cleanedDesc ?? "";
        }
      }
      conferenceDataVersion = 1;
    } else if (request.videoCallMode === "custom_url") {
      const customUrl = normalizeCustomConferenceUrl(request.customConferenceUrl);
      if (!customUrl) {
        throw new WritebackError(
          400,
          "INVALID_CONFERENCE_URL",
          "Enter a valid https:// video call link.",
        );
      }
      if (customUrl.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
        throw new WritebackError(
          400,
          "INVALID_CONFERENCE_URL",
          "Custom video call link exceeds Google Calendar's 1,024-character property limit.",
        );
      }
      payload.conferenceData = null;
      payload.extendedProperties = {
        shared: {
          [DAVECAL_CONFERENCE_URL_PROP]: customUrl,
        },
      };
      const strippedDesc =
        priorUrl && priorUrl !== customUrl
          ? stripPriorConferenceUrlFromDescription(currentDescription, priorUrl)
          : currentDescription;

      if (
        !currentLocation ||
        (priorUrl && currentLocation === priorUrl && request.location === undefined)
      ) {
        payload.location = customUrl;
        if (strippedDesc !== currentDescription) {
          payload.description = strippedDesc ?? "";
        }
      } else if (currentLocation !== customUrl) {
        payload.description = appendVideoCallLineToDescription(strippedDesc, customUrl);
      } else if (strippedDesc !== currentDescription) {
        payload.description = strippedDesc ?? "";
      }
      conferenceDataVersion = 1;
    }
  }

  return { payload, conferenceDataVersion };
}

function cloneConferenceForSplit(
  source: GoogleEventWithRecurrence,
  splitSeriesId: string,
): GoogleConferencePayload | undefined {
  const conf = source.conferenceData;
  if (conf) {
    if (conf.createRequest) return conf;
    if (conf.conferenceSolution?.key?.type === "hangoutsMeet" || conf.entryPoints?.length) {
      return {
        ...(conf.conferenceId ? { conferenceId: conf.conferenceId } : {}),
        ...(conf.conferenceSolution ? { conferenceSolution: conf.conferenceSolution } : {}),
        ...(conf.entryPoints ? { entryPoints: conf.entryPoints } : {}),
      };
    }
  }
  if (source.hangoutLink) {
    return {
      createRequest: {
        requestId: `${splitSeriesId}-meet`,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    };
  }
  return undefined;
}

function buildSplitTailSeriesPayload(params: {
  master: GoogleEventWithRecurrence;
  instance: GoogleEventWithRecurrence | null;
  request: UpdateEventRequest;
  ctxRow: JoinedSqliteEventContext;
  splitRecurrence: string[];
  splitSeriesId: string;
  splitHash: string;
}): GoogleEventWritePayload {
  const { master, instance, request, ctxRow, splitRecurrence, splitSeriesId, splitHash } = params;
  const row = ctxRow.event;
  const effectiveIsAllDay = request.isAllDay !== undefined ? request.isAllDay : row.isAllDay;
  const timeZone =
    row.timeZone ||
    instance?.start?.timeZone ||
    master.start?.timeZone ||
    ctxRow.calendarTimeZone ||
    "UTC";
  const startIso = request.startIso ?? row.startIso;
  const endIso = request.endIso ?? row.endIso;
  const timing = buildGoogleTimingFields({
    startIso,
    endIso,
    isAllDay: effectiveIsAllDay,
    timeZone,
  });

  const attendees =
    request.attendeeEmails !== undefined
      ? buildAttendeesFromEmails(
          normalizeEmailList(request.attendeeEmails) ?? [],
          row.attendees,
          row.organizerEmail,
        )
      : (instance?.attendees ?? master.attendees);

  const visibility = instance?.visibility ?? master.visibility;
  const transparency = instance?.transparency ?? master.transparency;
  const guestsCanInviteOthers =
    instance?.guestsCanInviteOthers ?? master.guestsCanInviteOthers;
  const guestsCanModify = instance?.guestsCanModify ?? master.guestsCanModify;
  const guestsCanSeeOtherGuests =
    instance?.guestsCanSeeOtherGuests ?? master.guestsCanSeeOtherGuests;
  const reminders = instance?.reminders ?? master.reminders;

  const priorConferenceUrl =
    row.conferenceUrl?.trim() ||
    (instance ? extractConferenceUrl(instance) : null) ||
    extractConferenceUrl(master);
  const inheritedLocation =
    request.location !== undefined
      ? request.location.trim() || null
      : instance?.location !== undefined
        ? instance.location
        : master.location !== undefined
          ? master.location
          : null;
  const inheritedDescription =
    request.description !== undefined
      ? request.description
      : instance?.description !== undefined
        ? instance.description
        : master.description;

  let resolvedLocation = inheritedLocation;
  let resolvedDescription = inheritedDescription;
  let conferenceData: GoogleConferencePayload | undefined =
    (instance ? cloneConferenceForSplit(instance, splitSeriesId) : undefined) ??
    cloneConferenceForSplit(master, splitSeriesId);
  const baseExtended = instance?.extendedProperties ?? master.extendedProperties;
  let sharedProps: Record<string, string> | undefined = baseExtended?.shared
    ? { ...baseExtended.shared }
    : undefined;
  const privateProps: Record<string, string> = {
    ...(baseExtended?.private ?? {}),
    davecalSplitHash: splitHash,
  };

  if (request.videoCallMode === "none") {
    conferenceData = undefined;
    if (
      priorConferenceUrl &&
      resolvedLocation === priorConferenceUrl &&
      request.location === undefined
    ) {
      resolvedLocation = null;
    }
    if (priorConferenceUrl) {
      resolvedDescription =
        stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl) ??
        undefined;
    }
    sharedProps = { ...(sharedProps ?? {}), [DAVECAL_CONFERENCE_URL_PROP]: "" };
  } else if (request.videoCallMode === "google_meet") {
    const isExistingMeet = Boolean(
      conferenceData?.createRequest?.conferenceSolutionKey?.type === "hangoutsMeet" ||
        conferenceData?.conferenceSolution?.key?.type === "hangoutsMeet" ||
        conferenceData?.entryPoints?.some((ep) =>
          ep.uri?.toLowerCase().includes("meet.google.com"),
        ),
    );
    if (!conferenceData || !isExistingMeet) {
      conferenceData = {
        createRequest: {
          requestId: `${splitSeriesId}-meet`,
          conferenceSolutionKey: { type: "hangoutsMeet" },
        },
      };
    }
    if (priorConferenceUrl && !priorConferenceUrl.toLowerCase().includes("meet.google.com")) {
      if (resolvedLocation === priorConferenceUrl && request.location === undefined) {
        resolvedLocation = null;
      }
      resolvedDescription =
        stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl) ??
        undefined;
    }
    sharedProps = { ...(sharedProps ?? {}), [DAVECAL_CONFERENCE_URL_PROP]: "" };
  } else if (request.videoCallMode === "custom_url") {
    const customUrl = normalizeCustomConferenceUrl(request.customConferenceUrl);
    if (!customUrl || customUrl.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
      throw new WritebackError(
        400,
        "INVALID_CONFERENCE_URL",
        "Enter a valid https:// video call link (up to 1,024 characters).",
      );
    }
    conferenceData = undefined;
    const stripped =
      priorConferenceUrl && priorConferenceUrl !== customUrl
        ? stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl)
        : resolvedDescription;
    if (
      !resolvedLocation ||
      (priorConferenceUrl &&
        resolvedLocation === priorConferenceUrl &&
        request.location === undefined)
    ) {
      resolvedLocation = customUrl;
      resolvedDescription = stripped ?? undefined;
    } else if (resolvedLocation !== customUrl) {
      resolvedDescription = appendVideoCallLineToDescription(stripped, customUrl);
    } else {
      resolvedDescription = stripped ?? undefined;
    }
    sharedProps = { ...(sharedProps ?? {}), [DAVECAL_CONFERENCE_URL_PROP]: customUrl };
  }

  return {
    id: splitSeriesId,
    summary: (request.title ?? instance?.summary ?? master.summary ?? row.title).trim(),
    ...(resolvedLocation !== null && resolvedLocation !== undefined
      ? { location: resolvedLocation }
      : request.location !== undefined
        ? { location: null }
        : {}),
    ...(resolvedDescription !== undefined ? { description: resolvedDescription } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(transparency !== undefined ? { transparency } : {}),
    ...(guestsCanInviteOthers !== undefined ? { guestsCanInviteOthers } : {}),
    ...(guestsCanModify !== undefined ? { guestsCanModify } : {}),
    ...(guestsCanSeeOtherGuests !== undefined ? { guestsCanSeeOtherGuests } : {}),
    ...(reminders !== undefined ? { reminders } : {}),
    extendedProperties: {
      private: privateProps,
      ...(sharedProps ? { shared: sharedProps } : {}),
    },
    ...(conferenceData !== undefined ? { conferenceData } : {}),
    ...timing,
    ...(attendees ? { attendees } : {}),
    recurrence: splitRecurrence,
  };
}

function canonicalizeRecurrenceLines(lines: readonly string[] | undefined): string[] {
  if (!lines) return [];
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed.toUpperCase().startsWith("RRULE:")) {
        return trimmed.toUpperCase();
      }
      const parts = trimmed
        .slice(6)
        .split(";")
        .map((p) => p.trim().toUpperCase())
        .filter(Boolean)
        .sort();
      return `RRULE:${parts.join(";")}`;
    })
    .filter(Boolean)
    .sort();
}

function canonicalRecurrenceEquals(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const ca = canonicalizeRecurrenceLines(a);
  const cb = canonicalizeRecurrenceLines(b);
  if (ca.length !== cb.length) return false;
  for (let i = 0; i < ca.length; i += 1) {
    if (ca[i] !== cb[i]) return false;
  }
  return true;
}

function validateSplittableRecurrence(recurrence: readonly string[] | undefined): void {
  if (!recurrence || recurrence.length === 0) {
    throw new WritebackError(
      400,
      "UNSUPPORTED_RECURRENCE_SPLIT",
      "Master event has no recurrence rules to split.",
    );
  }
  let rruleCount = 0;
  for (const line of recurrence) {
    const upper = line.trim().toUpperCase();
    if (upper.startsWith("RRULE:")) {
      rruleCount += 1;
    } else if (!upper.startsWith("EXDATE") && !upper.startsWith("RDATE")) {
      throw new WritebackError(
        400,
        "UNSUPPORTED_RECURRENCE_SPLIT",
        `Unsupported RFC 5545 recurrence line: ${line.slice(0, 32)}`,
      );
    }
  }
  if (rruleCount !== 1) {
    throw new WritebackError(
      400,
      "UNSUPPORTED_RECURRENCE_SPLIT",
      "Recurring split requires exactly one RRULE line.",
    );
  }
}

function classifyLocalSeriesGoogleIdsFromBoundary(params: {
  localRows: ReadonlyArray<{
    id: string;
    google_event_id: string;
    start_iso: string;
    is_all_day: number;
    time_zone: string | null;
  }>;
  targetGoogleEventId?: string;
  originalStartBoundaryMs: number;
  originalStartByGoogleId: ReadonlyMap<string, number>;
  calendarTimeZone: string;
}): string[] {
  const googleIdsToTombstone: string[] = [];
  for (const row of params.localRows) {
    if (params.targetGoogleEventId && row.google_event_id === params.targetGoogleEventId) {
      googleIdsToTombstone.push(row.google_event_id);
      continue;
    }
    const tz = row.time_zone || params.calendarTimeZone || "UTC";
    const fallbackStartMs =
      Number(row.is_all_day) !== 0
        ? zonedDayStartMs(row.start_iso.slice(0, 10), tz)
        : Date.parse(row.start_iso);
    const origMs =
      params.originalStartByGoogleId.get(row.google_event_id) ??
      parseOriginalStartMsFromGoogleInstanceId(row.google_event_id, params.calendarTimeZone) ??
      fallbackStartMs;
    if (origMs >= params.originalStartBoundaryMs) {
      googleIdsToTombstone.push(row.google_event_id);
    }
  }
  return Array.from(new Set(googleIdsToTombstone));
}

async function expandWindowOccurrences(
  accessToken: string,
  googleCalendarId: string,
  seriesId: string,
  now: Date,
  googleFetch: typeof fetch,
): Promise<GoogleEventWithRecurrence[]> {
  const window = computeStandaloneSyncWindow(now);
  const expanded = await listGoogleEventInstances(
    accessToken,
    googleCalendarId,
    seriesId,
    {
      timeMin: window.windowMinIso,
      timeMax: window.windowMaxIso,
      showDeleted: false,
    },
    googleFetch,
  );
  // Filter strictly to concrete active occurrences — never store the recurring master item itself!
  return expanded.filter(
    (inst) => Boolean(inst.id) && inst.id !== seriesId && inst.status !== "cancelled",
  );
}

async function commitSplitCompletionInSqlite(params: {
  ctx: StandaloneWritebackContext;
  accountId: string;
  accountEmail: string;
  subCalendarId: string;
  googleCalendarId: string;
  masterGoogleEventId: string;
  splitSeriesId: string | null;
  splitKey: string;
  targetGoogleEventId?: string;
  originalStartBoundaryMs: number;
  originalStartByGoogleId: ReadonlyMap<string, number>;
  splitOccurrences: readonly GoogleEventWithRecurrence[];
  nowIso: string;
}): Promise<{
  upserted: CalendarEventRecord[];
  mirroredUpserts: CalendarEventRecord[];
  deletedEventIds: string[];
  deletedChangeSeq?: string;
}> {
  return params.ctx.db.withTransaction(async (tx) => {
    const liveCal = await assertLiveCalendarAccessInTx(tx, params.subCalendarId, true);

    const activeLocalSeries = await tx.getAll<{
      id: string;
      google_event_id: string;
      start_iso: string;
      is_all_day: number;
      time_zone: string | null;
    }>(
      `SELECT id, google_event_id, start_iso, is_all_day, time_zone
       FROM events
       WHERE sub_calendar_id = ?
         AND (recurring_event_id = ? OR (? IS NOT NULL AND recurring_event_id = ?) OR (? IS NOT NULL AND google_event_id = ?))
         AND deleted_at IS NULL
         AND status <> 'cancelled'`,
      [
        params.subCalendarId,
        params.masterGoogleEventId,
        params.splitSeriesId,
        params.splitSeriesId,
        params.targetGoogleEventId ?? null,
        params.targetGoogleEventId ?? null,
      ],
    );

    const googleIdsToTombstone = classifyLocalSeriesGoogleIdsFromBoundary({
      localRows: activeLocalSeries,
      targetGoogleEventId: params.targetGoogleEventId,
      originalStartBoundaryMs: params.originalStartBoundaryMs,
      originalStartByGoogleId: params.originalStartByGoogleId,
      calendarTimeZone: liveCal.timeZone,
    });

    const tombstonedRowIds: string[] = [];
    let deletedChangeSeq: string | undefined;

    if (googleIdsToTombstone.length > 0) {
      const tombRes = await tombstoneStandaloneEventsByGoogleIdsInTx(
        tx,
        params.subCalendarId,
        googleIdsToTombstone,
        params.nowIso,
      );
      tombstonedRowIds.push(...tombRes.tombstonedRowIds);
      if (tombRes.lastChangeSeq) {
        deletedChangeSeq = tombRes.lastChangeSeq;
      }

      const mirroredTombIds = await propagateSameCalendarMirrorTombstonesInTx(tx, {
        googleCalendarId: params.googleCalendarId,
        excludeSubCalendarId: params.subCalendarId,
        googleEventIds: googleIdsToTombstone,
        nowIso: params.nowIso,
      });
      tombstonedRowIds.push(...mirroredTombIds);
    }

    const upserted: CalendarEventRecord[] = [];
    const normalizedOccItems: GoogleEventWithRecurrence[] = [];

    for (const occ of params.splitOccurrences) {
      const itemWithSeries: GoogleEventWithRecurrence = {
        ...occ,
        recurringEventId: occ.recurringEventId ?? params.splitSeriesId ?? undefined,
      };
      normalizedOccItems.push(itemWithSeries);

      const projected = projectGoogleEventForRole(itemWithSeries, liveCal.accessRole);
      if (!projected) continue;

      const draft = normalizeGoogleItemToMobileDraft({
        accountId: params.accountId,
        accountEmail: params.accountEmail,
        subCalendarId: params.subCalendarId,
        calendarTimeZone: liveCal.timeZone,
        item: projected,
        generateId: params.ctx.generateId,
        preserveSourceSelf: true,
      });
      const nextSeq = await allocateNextChangeSeqInTx(tx, params.nowIso);
      const saved = await upsertStandaloneEventNaturalInTx(
        tx,
        toCalendarEventRecord(draft, {
          changeSeq: nextSeq,
          updatedAt: params.nowIso,
          deletedAt: null,
        }),
      );
      upserted.push(saved);
    }

    const mirroredUpserts = await propagateSameCalendarMirrorUpsertsInTx(tx, {
      googleCalendarId: params.googleCalendarId,
      excludeSubCalendarId: params.subCalendarId,
      items: normalizedOccItems,
      nowIso: params.nowIso,
      generateId: params.ctx.generateId,
    });

    await tx.run(`DELETE FROM split_recovery_journal WHERE split_key = ?`, [params.splitKey]);

    const liveUpdatedIds = new Set([...upserted, ...mirroredUpserts].map((ev) => ev.id));
    const deletedEventIds = Array.from(
      new Set(tombstonedRowIds.filter((id) => !liveUpdatedIds.has(id))),
    );

    return {
      upserted,
      mirroredUpserts,
      deletedEventIds,
      deletedChangeSeq,
    };
  });
}

async function recoverSingleSplitJournalLocked(
  ctx: StandaloneWritebackContext,
  entry: SplitRecoveryJournalRecord,
  now: Date,
): Promise<SplitJournalRecoverySummary> {
  const nowIso = now.toISOString();

  const calRow = await ctx.db.driver.getFirst<{
    google_calendar_id: string;
    access_role: string;
    time_zone: string;
    account_email: string;
    account_enabled: number;
  }>(
    `SELECT c.google_calendar_id, c.access_role, c.time_zone,
            a.email AS account_email, a.enabled AS account_enabled
     FROM calendars c
     JOIN accounts a ON a.id = c.account_id
     WHERE c.id = ? AND c.account_id = ?
     LIMIT 1`,
    [entry.subCalendarId, entry.accountId],
  );

  if (!calRow) {
    await ctx.db.deleteSplitRecoveryEntry(entry.splitKey);
    return { splitKey: entry.splitKey, opKind: entry.opKind, outcome: "cleaned_no_op" };
  }

  const caps = getCalendarAccessCapabilities(calRow.access_role);
  if (!caps.canWriteOrdinary) {
    await ctx.db.withTransaction(async (tx) => {
      await scrubSplitRecoveryForCalendarInTx(tx, entry.subCalendarId, {
        lostWriteAccess: true,
        nowIso,
      });
    });
    return {
      splitKey: entry.splitKey,
      opKind: entry.opKind,
      outcome: "blocked_permission",
      error: `Calendar ${calRow.google_calendar_id} lacks write permission (${calRow.access_role}).`,
    };
  }

  if (entry.state === "conflict") {
    return {
      splitKey: entry.splitKey,
      opKind: entry.opKind,
      outcome: "conflict",
      error: entry.lastError ?? "Split recovery halted due to external conflict.",
    };
  }

  const googleCalendarId = calRow.google_calendar_id;
  const truncatedMasterRecurrence = Array.isArray(entry.splitPayload.truncatedMasterRecurrence)
    ? (entry.splitPayload.truncatedMasterRecurrence as string[])
    : [];
  const originalMasterEtag =
    typeof entry.splitPayload.originalMasterEtag === "string"
      ? entry.splitPayload.originalMasterEtag
      : null;
  const truncatedMasterEtag =
    typeof entry.splitPayload.truncatedMasterEtag === "string"
      ? entry.splitPayload.truncatedMasterEtag
      : null;
  const originalMasterContentHash =
    typeof entry.splitPayload.originalMasterContentHash === "string"
      ? entry.splitPayload.originalMasterContentHash
      : null;
  const originalStartBoundaryMs =
    typeof entry.splitPayload.originalStartBoundaryMs === "number"
      ? entry.splitPayload.originalStartBoundaryMs
      : 0;
  const savedOrigPairs = Array.isArray(entry.splitPayload.originalStartPairs)
    ? (entry.splitPayload.originalStartPairs as Array<[string, number]>)
    : [];
  const originalStartByGoogleId = new Map<string, number>(savedOrigPairs);
  const expectedSplitHash = sha256Hex(entry.splitKey).slice(0, 32);

  try {
    return await withAccountWriteToken(ctx, entry.accountId, async (accessToken, googleFetch) => {
      let liveMaster: GoogleEventWithRecurrence | null = null;
      let masterNotFound = false;
      try {
        liveMaster = await fetchGoogleEventById(
          accessToken,
          googleCalendarId,
          entry.masterGoogleEventId,
          googleFetch,
        );
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
          masterNotFound = true;
        } else if (err instanceof GoogleApiError && err.status === 403) {
          await ctx.db.withTransaction(async (tx) => {
            await scrubSplitRecoveryForCalendarInTx(tx, entry.subCalendarId, {
              lostWriteAccess: true,
              nowIso,
            });
          });
          return {
            splitKey: entry.splitKey,
            opKind: entry.opKind,
            outcome: "blocked_permission" as const,
            error: err.message,
          };
        } else {
          throw err;
        }
      }

      if (entry.opKind === "delete_following") {
        if (masterNotFound || liveMaster?.status === "cancelled") {
          await commitSplitCompletionInSqlite({
            ctx,
            accountId: entry.accountId,
            accountEmail: calRow.account_email,
            subCalendarId: entry.subCalendarId,
            googleCalendarId,
            masterGoogleEventId: entry.masterGoogleEventId,
            splitSeriesId: null,
            splitKey: entry.splitKey,
            targetGoogleEventId: entry.targetInstanceGoogleEventId,
            originalStartBoundaryMs,
            originalStartByGoogleId,
            splitOccurrences: [],
            nowIso,
          });
          return {
            splitKey: entry.splitKey,
            opKind: entry.opKind,
            outcome: "completed_forward" as const,
          };
        }

        if (canonicalRecurrenceEquals(liveMaster!.recurrence, entry.originalMasterRecurrence)) {
          await ctx.db.deleteSplitRecoveryEntry(entry.splitKey);
          return {
            splitKey: entry.splitKey,
            opKind: entry.opKind,
            outcome: "cleaned_no_op" as const,
          };
        }

        if (canonicalRecurrenceEquals(liveMaster!.recurrence, truncatedMasterRecurrence)) {
          await commitSplitCompletionInSqlite({
            ctx,
            accountId: entry.accountId,
            accountEmail: calRow.account_email,
            subCalendarId: entry.subCalendarId,
            googleCalendarId,
            masterGoogleEventId: entry.masterGoogleEventId,
            splitSeriesId: null,
            splitKey: entry.splitKey,
            targetGoogleEventId: entry.targetInstanceGoogleEventId,
            originalStartBoundaryMs,
            originalStartByGoogleId,
            splitOccurrences: [],
            nowIso,
          });
          return {
            splitKey: entry.splitKey,
            opKind: entry.opKind,
            outcome: "completed_forward" as const,
          };
        }

        const conflictMsg =
          "Master recurring series changed externally during following-delete recovery.";
        await ctx.db.upsertSplitRecoveryEntry({
          ...entry,
          state: "conflict",
          lastError: conflictMsg,
          nowIso,
        });
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "conflict" as const,
          error: conflictMsg,
        };
      }

      // update_following recovery: probe deterministic split series on Google
      let liveSplit: GoogleEventWithRecurrence | null = null;
      let splitMissing = false;
      try {
        liveSplit = await fetchGoogleEventById(
          accessToken,
          googleCalendarId,
          entry.deterministicSplitGoogleEventId,
          googleFetch,
        );
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
          splitMissing = true;
        } else {
          throw err;
        }
      }

      // Case A: Split series exists and is active on Google
      if (liveSplit && liveSplit.status !== "cancelled") {
        const observedHash = liveSplit.extendedProperties?.private?.davecalSplitHash;
        if (observedHash && observedHash !== expectedSplitHash) {
          const msg = "Deterministic split series belongs to a different operation fingerprint.";
          await ctx.db.upsertSplitRecoveryEntry({
            ...entry,
            state: "conflict",
            lastError: msg,
            nowIso,
          });
          return {
            splitKey: entry.splitKey,
            opKind: entry.opKind,
            outcome: "conflict" as const,
            error: msg,
          };
        }

        if (
          liveMaster &&
          liveMaster.status !== "cancelled" &&
          canonicalRecurrenceEquals(liveMaster.recurrence, entry.originalMasterRecurrence) &&
          truncatedMasterRecurrence.length > 0 &&
          (!originalMasterEtag || liveMaster.etag === originalMasterEtag)
        ) {
          await patchGoogleEvent(
            accessToken,
            googleCalendarId,
            entry.masterGoogleEventId,
            { recurrence: truncatedMasterRecurrence },
            { ifMatch: liveMaster.etag, fetchFn: googleFetch },
          );
        }

        const splitOccurrences = await expandWindowOccurrences(
          accessToken,
          googleCalendarId,
          liveSplit.id,
          now,
          googleFetch,
        );
        await commitSplitCompletionInSqlite({
          ctx,
          accountId: entry.accountId,
          accountEmail: calRow.account_email,
          subCalendarId: entry.subCalendarId,
          googleCalendarId,
          masterGoogleEventId: entry.masterGoogleEventId,
          splitSeriesId: liveSplit.id,
          splitKey: entry.splitKey,
          targetGoogleEventId: entry.targetInstanceGoogleEventId,
          originalStartBoundaryMs,
          originalStartByGoogleId,
          splitOccurrences,
          nowIso,
        });
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "completed_forward" as const,
        };
      }

      // Case B: Split series was previously confirmed inserted (`state === "split_inserted"`) and is now cancelled/deleted
      if (
        entry.state === "split_inserted" &&
        (splitMissing || liveSplit?.status === "cancelled")
      ) {
        await commitSplitCompletionInSqlite({
          ctx,
          accountId: entry.accountId,
          accountEmail: calRow.account_email,
          subCalendarId: entry.subCalendarId,
          googleCalendarId,
          masterGoogleEventId: entry.masterGoogleEventId,
          splitSeriesId: entry.deterministicSplitGoogleEventId,
          splitKey: entry.splitKey,
          targetGoogleEventId: entry.targetInstanceGoogleEventId,
          originalStartBoundaryMs,
          originalStartByGoogleId,
          splitOccurrences: [],
          nowIso,
        });
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "preserved_external_delete" as const,
        };
      }

      // Case C: Split series confirmed absent while master was retrieved (`200`)
      if (masterNotFound || !liveMaster || liveMaster.status === "cancelled") {
        await ctx.db.deleteSplitRecoveryEntry(entry.splitKey);
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "cleaned_no_op" as const,
        };
      }

      // Subcase C1: Master still has original recurrence — truncation never landed on Google
      if (canonicalRecurrenceEquals(liveMaster.recurrence, entry.originalMasterRecurrence)) {
        await ctx.db.deleteSplitRecoveryEntry(entry.splitKey);
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "cleaned_no_op" as const,
        };
      }

      // Subcase C2: Master matches our exact truncation AND shows zero external modifications
      const matchesOurTruncation = canonicalRecurrenceEquals(
        liveMaster.recurrence,
        truncatedMasterRecurrence,
      );
      const etagProvesUnchanged =
        truncatedMasterEtag !== null && liveMaster.etag === truncatedMasterEtag;
      const contentHashProvesUnchanged =
        truncatedMasterEtag === null &&
        originalMasterContentHash !== null &&
        computeGoogleItemContentHash(liveMaster) === originalMasterContentHash;

      if (matchesOurTruncation && (etagProvesUnchanged || contentHashProvesUnchanged)) {
        await patchGoogleEvent(
          accessToken,
          googleCalendarId,
          entry.masterGoogleEventId,
          { recurrence: entry.originalMasterRecurrence },
          { ifMatch: liveMaster.etag, fetchFn: googleFetch },
        );
        await ctx.db.deleteSplitRecoveryEntry(entry.splitKey);
        return {
          splitKey: entry.splitKey,
          opKind: entry.opKind,
          outcome: "restored_master" as const,
        };
      }

      // Subcase C3: Master was modified externally after truncation — never overwrite external edits!
      const conflictMsg =
        "Master recurring series was modified externally before split recovery could restore it.";
      await ctx.db.upsertSplitRecoveryEntry({
        ...entry,
        state: "conflict",
        lastError: conflictMsg,
        nowIso,
      });
      return {
        splitKey: entry.splitKey,
        opKind: entry.opKind,
        outcome: "conflict" as const,
        error: conflictMsg,
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Split journal recovery failed.";
    await ctx.db
      .upsertSplitRecoveryEntry({
        ...entry,
        lastError: msg.slice(0, 500),
        nowIso,
      })
      .catch(() => {});
    return {
      splitKey: entry.splitKey,
      opKind: entry.opKind,
      outcome: "deferred_error",
      error: msg,
    };
  }
}

export async function recoverPendingSplitJournals(
  ctx: StandaloneWritebackContext,
  accountId?: string,
): Promise<SplitJournalRecoverySummary[]> {
  const now = ctx.now ?? new Date();
  const entries = await ctx.db.listSplitRecoveryEntries(accountId);
  if (entries.length === 0) {
    return [];
  }

  const summaries: SplitJournalRecoverySummary[] = [];
  for (const entry of entries) {
    const calRow = await ctx.db.driver.getFirst<{ google_calendar_id: string }>(
      `SELECT google_calendar_id FROM calendars WHERE id = ? LIMIT 1`,
      [entry.subCalendarId],
    );
    const lockKeys = buildWriteLockKeys({
      dbName: ctx.db.driver.databaseName,
      subCalendarId: entry.subCalendarId,
      googleCalendarId: calRow?.google_calendar_id ?? entry.subCalendarId,
      googleEventId: entry.targetInstanceGoogleEventId,
      recurringEventId: entry.masterGoogleEventId,
    });
    const release = tryAcquireSortedLocks(lockKeys);
    if (!release) {
      summaries.push({
        splitKey: entry.splitKey,
        opKind: entry.opKind,
        outcome: "skipped_locked",
      });
      continue;
    }

    try {
      const freshEntry = await ctx.db.getSplitRecoveryEntry(entry.splitKey);
      if (!freshEntry) {
        continue;
      }
      summaries.push(await recoverSingleSplitJournalLocked(ctx, freshEntry, now));
    } finally {
      release();
    }
  }

  return summaries;
}

async function ensureNoPendingJournalBeforeMutation(
  ctx: StandaloneWritebackContext,
  accountId: string,
  subCalendarId: string,
  recurringEventId: string | null,
): Promise<void> {
  if (!recurringEventId) return;
  const pending = await ctx.db.driver.getFirst<{ split_key: string }>(
    `SELECT split_key
     FROM split_recovery_journal
     WHERE sub_calendar_id = ?
       AND (master_google_event_id = ? OR deterministic_split_google_event_id = ?)
     LIMIT 1`,
    [subCalendarId, recurringEventId, recurringEventId],
  );
  if (pending) {
    // Run recovery BEFORE acquiring interactive series locks so lock ordering can never deadlock!
    await recoverPendingSplitJournals(ctx, accountId);
  }
}

async function assertSeriesJournalClearUnderLock(
  db: LocalCalendarDatabase,
  subCalendarId: string,
  recurringEventId: string | null,
  allowedSplitKey?: string | null,
): Promise<void> {
  if (!recurringEventId) return;
  const stillPending = await db.driver.getFirst<{
    split_key: string;
    state: string;
    last_error: string | null;
  }>(
    `SELECT split_key, state, last_error
     FROM split_recovery_journal
     WHERE sub_calendar_id = ?
       AND (master_google_event_id = ? OR deterministic_split_google_event_id = ?)
     LIMIT 1`,
    [subCalendarId, recurringEventId, recurringEventId],
  );
  if (stillPending && stillPending.split_key !== (allowedSplitKey ?? "")) {
    throw new WritebackError(
      409,
      "SPLIT_RECOVERY_PENDING",
      stillPending.last_error ||
        `Recurring series ${recurringEventId} has an unresolved split (${stillPending.state}).`,
    );
  }
}

export async function updateStandaloneEvent(
  ctx: StandaloneWritebackContext,
  eventId: string,
  request: UpdateEventRequest,
  options: StandaloneWritebackOptions = {},
): Promise<{
  event: CalendarEventRecord | null;
  updatedEvents: CalendarEventRecord[];
  deletedEventIds: string[];
  deletedChangeSeq?: string;
}> {
  const now = options.now ?? ctx.now ?? new Date();
  const nowIso = now.toISOString();
  const hasIdempotencyKey = Boolean(options.idempotencyKey?.trim());

  const preRow = await loadEventContextFromSqlite(ctx.db, eventId, {
    allowDeleted: request.scope === "following" && hasIdempotencyKey,
  });
  assertWritableEventContext(preRow);

  await ensureNoPendingJournalBeforeMutation(
    ctx,
    preRow.event.accountId,
    preRow.event.subCalendarId,
    preRow.event.recurringEventId,
  );

  const lockKeys = buildWriteLockKeys({
    dbName: ctx.db.driver.databaseName,
    subCalendarId: preRow.event.subCalendarId,
    googleCalendarId: preRow.googleCalendarId,
    googleEventId: preRow.event.googleEventId,
    recurringEventId: preRow.event.recurringEventId,
    iCalUid: preRow.event.iCalUid,
  });
  const release = tryAcquireSortedLocks(lockKeys);
  if (!release) {
    throw new WritebackError(
      409,
      "SERIES_IN_FLIGHT",
      "Another update for this event or recurring series is already in progress.",
    );
  }

  try {
    const ctxRow = await loadEventContextFromSqlite(ctx.db, eventId, {
      allowDeleted: request.scope === "following" && hasIdempotencyKey,
    });
    assertWritableEventContext(ctxRow);

    if (
      ctxRow.event.deletedAt === null &&
      options.expectedEtag &&
      ctxRow.event.etag &&
      options.expectedEtag !== ctxRow.event.etag
    ) {
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was modified since you loaded it; refresh and retry.",
        { currentEvent: ctxRow.event },
      );
    }
    const ifMatch = options.expectedEtag ?? ctxRow.event.etag ?? undefined;
    if (!ifMatch) {
      const cursor = await ctx.db.getSyncCursor(ctxRow.event.subCalendarId);
      if (!cursor?.syncToken) {
        throw new WritebackError(
          409,
          "ETAG_CONFLICT",
          "Calendar permissions changed and full refresh has not completed yet; sync and retry.",
          { currentEvent: ctxRow.event },
        );
      }
    }
    const startSeq = BigInt((await ctx.db.getSyncMeta()).globalChangeSeq);

    // Single event or single recurring occurrence update
    if (request.scope !== "following" || !ctxRow.event.recurringEventId) {
      await assertSeriesJournalClearUnderLock(
        ctx.db,
        ctxRow.event.subCalendarId,
        ctxRow.event.recurringEventId,
      );
      if (ctxRow.event.deletedAt !== null) {
        throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found.`);
      }

      const { payload: patchPayload, conferenceDataVersion } = buildUpdatePayloadFromRequest(
        request,
        ctxRow,
        options.idempotencyKey,
        ctx.generateId,
      );

      let updatedItem: GoogleEventWithRecurrence;
      try {
        updatedItem = await withAccountWriteToken(
          ctx,
          ctxRow.event.accountId,
          (accessToken, googleFetch) =>
            patchGoogleEvent(
              accessToken,
              ctxRow.googleCalendarId,
              ctxRow.event.googleEventId,
              patchPayload,
              {
                ifMatch,
                conferenceDataVersion,
                fetchFn: googleFetch,
              },
            ),
        );
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
          return handleEtagPreconditionConflict(ctx, ctxRow, nowIso);
        }
        throw mapGoogleWriteError(err);
      }

      const committed = await commitSingleEventWithConcurrencyGuard(ctx, {
        accountId: ctxRow.event.accountId,
        accountEmail: ctxRow.accountEmail,
        subCalendarId: ctxRow.event.subCalendarId,
        googleCalendarId: ctxRow.googleCalendarId,
        item: updatedItem,
        startSeq,
        nowIso,
        sourceContextForOrganizerICal: ctxRow,
      });

      return {
        event: committed.event,
        updatedEvents: [committed.event, ...committed.mirroredEvents],
        deletedEventIds: [],
      };
    }

    // RFC 5545 "This and following" recurring series split
    const masterIdFromRow = ctxRow.event.recurringEventId!;
    const opSeed =
      options.idempotencyKey?.trim() ||
      sha256Hex(
        JSON.stringify({
          target: ctxRow.event.googleEventId,
          req: request,
        }),
      ).slice(0, 16);
    const splitKey = `${ctxRow.event.accountId}:${ctxRow.event.subCalendarId}:${masterIdFromRow}:${ctxRow.event.googleEventId}:update:${opSeed}`;
    const splitHash = sha256Hex(splitKey).slice(0, 32);
    const splitSeriesId = deriveDeterministicGoogleEventId(
      `${ctxRow.event.accountId}:${ctxRow.googleCalendarId}:${masterIdFromRow}:split`,
      splitKey,
    );

    await assertSeriesJournalClearUnderLock(
      ctx.db,
      ctxRow.event.subCalendarId,
      masterIdFromRow,
      splitKey,
    );

    const tz = ctxRow.event.timeZone || ctxRow.calendarTimeZone || "UTC";
    let resolvedMasterId = masterIdFromRow;
    let originalStartBoundaryMs =
      parseOriginalStartMsFromGoogleInstanceId(ctxRow.event.googleEventId, tz) ??
      (ctxRow.event.isAllDay
        ? zonedDayStartMs(ctxRow.event.startIso.slice(0, 10), tz)
        : Date.parse(ctxRow.event.startIso));
    const originalStartByGoogleId = new Map<string, number>();
    let targetSeriesIdForExpansion = splitSeriesId;
    let splitOccurrences: GoogleEventWithRecurrence[] = [];

    try {
      await withAccountWriteToken(
        ctx,
        ctxRow.event.accountId,
        async (accessToken, googleFetch) => {
          // 1. Check if deterministic split series already exists (replay after lost reply).
          let preExistingSplit: GoogleEventWithRecurrence | null = null;
          try {
            preExistingSplit = await fetchGoogleEventById(
              accessToken,
              ctxRow.googleCalendarId,
              splitSeriesId,
              googleFetch,
            );
          } catch (err) {
            if (!(err instanceof GoogleApiError && (err.status === 404 || err.status === 410))) {
              throw err;
            }
          }

          const syncWin = computeStandaloneSyncWindow(now);
          let preInstances: GoogleEventWithRecurrence[] = [];
          const isRecoveringPreExistingSplit = Boolean(
            preExistingSplit && preExistingSplit.status !== "cancelled",
          );
          if (isRecoveringPreExistingSplit) {
            try {
              preInstances = await listGoogleEventInstances(
                accessToken,
                ctxRow.googleCalendarId,
                masterIdFromRow,
                {
                  timeMin: syncWin.windowMinIso,
                  timeMax: syncWin.windowMaxIso,
                  showDeleted: true,
                },
                googleFetch,
              );
            } catch {
              preInstances = [];
            }
          } else {
            preInstances = await listGoogleEventInstances(
              accessToken,
              ctxRow.googleCalendarId,
              masterIdFromRow,
              {
                timeMin: syncWin.windowMinIso,
                timeMax: syncWin.windowMaxIso,
                showDeleted: true,
              },
              googleFetch,
            );
          }
          for (const inst of preInstances) {
            if (inst.id) {
              originalStartByGoogleId.set(
                inst.id,
                getGoogleDateComparableMs(inst.originalStartTime ?? inst.start, tz),
              );
            }
          }

          if (preExistingSplit && preExistingSplit.status !== "cancelled") {
            const observedHash = preExistingSplit.extendedProperties?.private?.davecalSplitHash;
            if (observedHash && observedHash !== splitHash) {
              throw new WritebackError(
                409,
                "IDEMPOTENCY_COLLISION",
                "Split series ID already belongs to a different split operation.",
              );
            }
            targetSeriesIdForExpansion = preExistingSplit.id;
            splitOccurrences = await expandWindowOccurrences(
              accessToken,
              ctxRow.googleCalendarId,
              preExistingSplit.id,
              now,
              googleFetch,
            );
            return;
          }

          if (ctxRow.event.deletedAt !== null) {
            throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found.`);
          }

          const instance = await fetchGoogleEventById(
            accessToken,
            ctxRow.googleCalendarId,
            ctxRow.event.googleEventId,
            googleFetch,
          );
          if (ifMatch && instance.etag && instance.etag !== ifMatch) {
            throw new GoogleApiError(412, "Precondition Failed");
          }

          resolvedMasterId = instance.recurringEventId ?? masterIdFromRow;
          const master = await fetchGoogleEventById(
            accessToken,
            ctxRow.googleCalendarId,
            resolvedMasterId,
            googleFetch,
          );

          const originalStart: GoogleDateField =
            instance.originalStartTime ?? instance.start ?? { dateTime: ctxRow.event.startIso };
          originalStartBoundaryMs = getGoogleDateComparableMs(originalStart, tz);
          if (instance.id) {
            originalStartByGoogleId.set(instance.id, originalStartBoundaryMs);
          }
          const masterStartMs = getGoogleDateComparableMs(master.start, tz);

          // First occurrence (or non-recurring fallback): patch master directly without splitting!
          if (originalStartBoundaryMs <= masterStartMs || !master.recurrence?.length) {
            const directPatch = buildUpdatePayloadFromRequest(
              request,
              ctxRow,
              options.idempotencyKey,
              ctx.generateId,
            );
            if (master.recurrence?.length && directPatch.payload.start) {
              try {
                directPatch.payload.recurrence = shiftRecurrenceRulesForNewStart({
                  recurrence: master.recurrence,
                  originalStart: master.start ?? originalStart,
                  newStart: directPatch.payload.start,
                  calendarTimeZone: tz,
                });
              } catch (err) {
                if (err instanceof UnsupportedRecurrenceDayShiftError) {
                  throw new WritebackError(
                    400,
                    "UNSUPPORTED_RECURRENCE_DAY_SHIFT",
                    err.message,
                  );
                }
                throw err;
              }
            }
            const patchedMaster = await patchGoogleEvent(
              accessToken,
              ctxRow.googleCalendarId,
              resolvedMasterId,
              directPatch.payload,
              {
                ifMatch: master.etag,
                conferenceDataVersion: directPatch.conferenceDataVersion,
                fetchFn: googleFetch,
              },
            );
            targetSeriesIdForExpansion = patchedMaster.id;
            splitOccurrences = await expandWindowOccurrences(
              accessToken,
              ctxRow.googleCalendarId,
              patchedMaster.id,
              now,
              googleFetch,
            );
            return;
          }

          validateSplittableRecurrence(master.recurrence);

          let priorOccurrenceCount: number | undefined;
          const masterCount = parseRruleCount(master.recurrence);
          if (masterCount !== null) {
            const scheduledSlots = countScheduledRruleSlotsBefore({
              masterStart: master.start!,
              masterRecurrence: master.recurrence,
              boundaryMs: originalStartBoundaryMs,
              calendarTimeZone: tz,
            });
            if (scheduledSlots === null || scheduledSlots >= masterCount) {
              throw new WritebackError(
                400,
                "UNSUPPORTED_RECURRENCE_SPLIT",
                "Finite COUNT recurring rule contains clauses that cannot be split safely.",
              );
            }
            priorOccurrenceCount = scheduledSlots;
          }

          const effectiveSplitIsAllDay =
            request.isAllDay !== undefined ? request.isAllDay : ctxRow.event.isAllDay;
          const splitTimeZone =
            ctxRow.event.timeZone ||
            instance?.start?.timeZone ||
            master.start?.timeZone ||
            ctxRow.calendarTimeZone ||
            "UTC";
          const splitTiming = buildGoogleTimingFields({
            startIso: request.startIso ?? ctxRow.event.startIso,
            endIso: request.endIso ?? ctxRow.event.endIso,
            isAllDay: effectiveSplitIsAllDay,
            timeZone: splitTimeZone,
          });

          // Include any future single-deleted Google exception instances as EXDATEs so splitting never resurrects them.
          const activeOrigMsSet = new Set<number>();
          for (const inst of preInstances) {
            if (inst.status !== "cancelled") {
              activeOrigMsSet.add(
                getGoogleDateComparableMs(inst.originalStartTime ?? inst.start, tz),
              );
            }
          }
          const synthesizedCancelledExdates: string[] = [];
          for (const inst of preInstances) {
            if (inst.status !== "cancelled") continue;
            const origField = inst.originalStartTime ?? inst.start;
            if (!origField) continue;
            const origMs = getGoogleDateComparableMs(origField, tz);
            if (origMs <= originalStartBoundaryMs || activeOrigMsSet.has(origMs)) {
              continue;
            }
            if (origField.date && !origField.dateTime) {
              synthesizedCancelledExdates.push(
                `EXDATE;VALUE=DATE:${origField.date.slice(0, 10).replace(/-/g, "")}`,
              );
            } else if (origField.dateTime) {
              const iso = new Date(origField.dateTime).toISOString();
              synthesizedCancelledExdates.push(
                `EXDATE:${iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`,
              );
            }
          }

          const masterRecurrenceWithCancelled =
            synthesizedCancelledExdates.length > 0
              ? [...master.recurrence, ...synthesizedCancelledExdates]
              : master.recurrence;

          let masterRecurrence: string[];
          let splitRecurrence: string[];
          try {
            const splitRes = buildSplitRecurrenceRules({
              masterRecurrence: masterRecurrenceWithCancelled,
              originalStart,
              newStart: splitTiming.start,
              priorOccurrenceCount,
              calendarTimeZone: tz,
            });
            masterRecurrence = splitRes.masterRecurrence;
            splitRecurrence = splitRes.splitRecurrence;
          } catch (err) {
            if (err instanceof UnsupportedRecurrenceDayShiftError) {
              throw new WritebackError(
                400,
                "UNSUPPORTED_RECURRENCE_DAY_SHIFT",
                err.message,
              );
            }
            throw err;
          }

          const newSeriesPayload = buildSplitTailSeriesPayload({
            master,
            instance,
            request,
            ctxRow,
            splitRecurrence,
            splitSeriesId,
            splitHash,
          });

          const originalMasterContentHash = computeGoogleItemContentHash(master);
          const baseJournalPayload: Record<string, unknown> = {
            opKind: "update_following",
            googleCalendarId: ctxRow.googleCalendarId,
            calendarTimeZone: tz,
            originalStartBoundaryMs,
            originalMasterEtag: master.etag ?? null,
            truncatedMasterEtag: null,
            truncatedMasterRecurrence: masterRecurrence,
            originalMasterContentHash,
            originalStartPairs: Array.from(originalStartByGoogleId.entries()),
          };

          // Persist durable journal BEFORE mutating master on Google!
          await ctx.db.upsertSplitRecoveryEntry({
            splitKey,
            opKind: "update_following",
            accountId: ctxRow.event.accountId,
            subCalendarId: ctxRow.event.subCalendarId,
            masterGoogleEventId: resolvedMasterId,
            targetInstanceGoogleEventId: ctxRow.event.googleEventId,
            deterministicSplitGoogleEventId: splitSeriesId,
            originalMasterRecurrence: master.recurrence,
            splitPayload: baseJournalPayload,
            state: "master_truncating",
            nowIso,
          });

          // Step A: Truncate master recurrence up to originalStart - 1.
          // If Google definitively rejects the truncation (412/409/4xx other than 408/429),
          // remove the journal immediately because master was never mutated.
          let truncatedMaster: GoogleEventWithRecurrence;
          try {
            truncatedMaster = await patchGoogleEvent(
              accessToken,
              ctxRow.googleCalendarId,
              resolvedMasterId,
              { recurrence: masterRecurrence },
              { ifMatch: master.etag, fetchFn: googleFetch },
            );
          } catch (truncErr) {
            if (
              truncErr instanceof GoogleApiError &&
              truncErr.status >= 400 &&
              truncErr.status < 500 &&
              truncErr.status !== 408 &&
              truncErr.status !== 429
            ) {
              await ctx.db.deleteSplitRecoveryEntry(splitKey).catch(() => {});
            }
            throw truncErr;
          }

          const truncatedJournalPayload: Record<string, unknown> = {
            ...baseJournalPayload,
            truncatedMasterEtag: truncatedMaster.etag ?? null,
          };
          await ctx.db.upsertSplitRecoveryEntry({
            splitKey,
            opKind: "update_following",
            accountId: ctxRow.event.accountId,
            subCalendarId: ctxRow.event.subCalendarId,
            masterGoogleEventId: resolvedMasterId,
            targetInstanceGoogleEventId: ctxRow.event.googleEventId,
            deterministicSplitGoogleEventId: splitSeriesId,
            originalMasterRecurrence: master.recurrence,
            splitPayload: truncatedJournalPayload,
            state: "master_truncated",
            nowIso,
          });

          // Step B: Insert deterministic new tail series
          let createdSeries: GoogleEventWithRecurrence;
          try {
            createdSeries = await insertGoogleEvent(
              accessToken,
              ctxRow.googleCalendarId,
              newSeriesPayload,
              {
                conferenceDataVersion: newSeriesPayload.conferenceData ? 1 : 0,
                fetchFn: googleFetch,
              },
            );
          } catch (insertErr) {
            if (insertErr instanceof GoogleApiError && insertErr.status === 409) {
              const existingSplit = await fetchGoogleEventById(
                accessToken,
                ctxRow.googleCalendarId,
                splitSeriesId,
                googleFetch,
              );
              const existingHash = existingSplit.extendedProperties?.private?.davecalSplitHash;
              if (existingHash && existingHash !== splitHash) {
                throw new WritebackError(
                  409,
                  "IDEMPOTENCY_COLLISION",
                  "Deterministic split series ID collided with a different operation.",
                );
              }
              createdSeries = existingSplit;
            } else {
              const isDefinitiveClientRejection =
                insertErr instanceof GoogleApiError &&
                insertErr.status >= 400 &&
                insertErr.status < 500 &&
                insertErr.status !== 408 &&
                insertErr.status !== 429;

              let confirmedMissing = false;
              let recoveredAfterLostReply: GoogleEventWithRecurrence | null = null;
              try {
                recoveredAfterLostReply = await fetchGoogleEventById(
                  accessToken,
                  ctxRow.googleCalendarId,
                  splitSeriesId,
                  googleFetch,
                );
              } catch (probeErr) {
                if (
                  probeErr instanceof GoogleApiError &&
                  (probeErr.status === 404 || probeErr.status === 410)
                ) {
                  confirmedMissing = true;
                }
              }

              if (recoveredAfterLostReply && recoveredAfterLostReply.status !== "cancelled") {
                createdSeries = recoveredAfterLostReply;
              } else if (isDefinitiveClientRejection && confirmedMissing) {
                // Confirmed rejection (not an ambiguous timeout): restore master conditionally via truncatedMaster.etag!
                let masterRestored = false;
                try {
                  await patchGoogleEvent(
                    accessToken,
                    ctxRow.googleCalendarId,
                    resolvedMasterId,
                    { recurrence: master.recurrence },
                    { ifMatch: truncatedMaster.etag, fetchFn: googleFetch },
                  );
                  masterRestored = true;
                  await ctx.db.deleteSplitRecoveryEntry(splitKey);
                } catch (restoreErr) {
                  masterRestored = false;
                  await ctx.db
                    .upsertSplitRecoveryEntry({
                      splitKey,
                      opKind: "update_following",
                      accountId: ctxRow.event.accountId,
                      subCalendarId: ctxRow.event.subCalendarId,
                      masterGoogleEventId: resolvedMasterId,
                      targetInstanceGoogleEventId: ctxRow.event.googleEventId,
                      deterministicSplitGoogleEventId: splitSeriesId,
                      originalMasterRecurrence: master.recurrence,
                      splitPayload: truncatedJournalPayload,
                      state: "needs_rollback",
                      lastError:
                        restoreErr instanceof Error
                          ? restoreErr.message
                          : "Failed restoring truncated master series.",
                      nowIso,
                    })
                    .catch(() => {});
                }
                throw new WritebackError(
                  502,
                  "SPLIT_INSERT_FAILED",
                  insertErr instanceof Error
                    ? insertErr.message
                    : "Failed to create split recurring series.",
                  { masterRestored },
                );
              } else {
                // Ambiguous timeout / 5xx / network failure: keep journal in master_truncated for safe recovery!
                await ctx.db
                  .upsertSplitRecoveryEntry({
                    splitKey,
                    opKind: "update_following",
                    accountId: ctxRow.event.accountId,
                    subCalendarId: ctxRow.event.subCalendarId,
                    masterGoogleEventId: resolvedMasterId,
                    targetInstanceGoogleEventId: ctxRow.event.googleEventId,
                    deterministicSplitGoogleEventId: splitSeriesId,
                    originalMasterRecurrence: master.recurrence,
                    splitPayload: truncatedJournalPayload,
                    state: "master_truncated",
                    lastError:
                      insertErr instanceof Error
                        ? insertErr.message
                        : "Split insert outcome uncertain.",
                    nowIso,
                  })
                  .catch(() => {});
                throw new WritebackError(
                  502,
                  "SPLIT_RECOVERY_UNCERTAIN",
                  insertErr instanceof Error
                    ? insertErr.message
                    : "Split insert failed and confirmation lookup did not complete.",
                  { masterRestored: false },
                );
              }
            }
          }

          await ctx.db.upsertSplitRecoveryEntry({
            splitKey,
            opKind: "update_following",
            accountId: ctxRow.event.accountId,
            subCalendarId: ctxRow.event.subCalendarId,
            masterGoogleEventId: resolvedMasterId,
            targetInstanceGoogleEventId: ctxRow.event.googleEventId,
            deterministicSplitGoogleEventId: splitSeriesId,
            originalMasterRecurrence: master.recurrence,
            splitPayload: truncatedJournalPayload,
            state: "split_inserted",
            nowIso,
          });

          targetSeriesIdForExpansion = createdSeries.id;
          splitOccurrences = await expandWindowOccurrences(
            accessToken,
            ctxRow.googleCalendarId,
            createdSeries.id,
            now,
            googleFetch,
          );
        },
      );
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
        return handleEtagPreconditionConflict(ctx, ctxRow, nowIso);
      }
      throw mapGoogleWriteError(err);
    }

    const committed = await commitSplitCompletionInSqlite({
      ctx,
      accountId: ctxRow.event.accountId,
      accountEmail: ctxRow.accountEmail,
      subCalendarId: ctxRow.event.subCalendarId,
      googleCalendarId: ctxRow.googleCalendarId,
      masterGoogleEventId: resolvedMasterId,
      splitSeriesId: targetSeriesIdForExpansion,
      splitKey,
      targetGoogleEventId: ctxRow.event.googleEventId,
      originalStartBoundaryMs,
      originalStartByGoogleId,
      splitOccurrences,
      nowIso,
    });

    const allUpdated = [...committed.upserted, ...committed.mirroredUpserts];
    return {
      event: committed.upserted[0] ?? null,
      updatedEvents: allUpdated,
      deletedEventIds: committed.deletedEventIds,
      deletedChangeSeq: committed.deletedChangeSeq,
    };
  } finally {
    release();
  }
}

export async function deleteStandaloneEvent(
  ctx: StandaloneWritebackContext,
  eventId: string,
  options: StandaloneWritebackOptions & { scope?: "single" | "following" } = {},
): Promise<{ deletedEventIds: string[]; changeSeq: string }> {
  const now = options.now ?? ctx.now ?? new Date();
  const nowIso = now.toISOString();
  const scope = options.scope ?? "single";

  const preRow = await loadEventContextFromSqlite(ctx.db, eventId);
  assertWritableEventContext(preRow);

  await ensureNoPendingJournalBeforeMutation(
    ctx,
    preRow.event.accountId,
    preRow.event.subCalendarId,
    preRow.event.recurringEventId,
  );

  const lockKeys = buildWriteLockKeys({
    dbName: ctx.db.driver.databaseName,
    subCalendarId: preRow.event.subCalendarId,
    googleCalendarId: preRow.googleCalendarId,
    googleEventId: preRow.event.googleEventId,
    recurringEventId: preRow.event.recurringEventId,
    iCalUid: preRow.event.iCalUid,
  });
  const release = tryAcquireSortedLocks(lockKeys);
  if (!release) {
    throw new WritebackError(
      409,
      "SERIES_IN_FLIGHT",
      "Another mutation for this event or recurring series is already in progress.",
    );
  }

  try {
    const ctxRow = await loadEventContextFromSqlite(ctx.db, eventId);
    assertWritableEventContext(ctxRow);

    if (
      options.expectedEtag &&
      ctxRow.event.etag &&
      options.expectedEtag !== ctxRow.event.etag
    ) {
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was modified since you loaded it; refresh and retry.",
        { currentEvent: ctxRow.event },
      );
    }
    const ifMatch = options.expectedEtag ?? ctxRow.event.etag ?? undefined;
    if (!ifMatch) {
      const cursor = await ctx.db.getSyncCursor(ctxRow.event.subCalendarId);
      if (!cursor?.syncToken) {
        throw new WritebackError(
          409,
          "ETAG_CONFLICT",
          "Calendar permissions changed and full refresh has not completed yet; sync and retry.",
          { currentEvent: ctxRow.event },
        );
      }
    }

    if (scope === "following" && ctxRow.event.recurringEventId) {
      const masterIdFromRow = ctxRow.event.recurringEventId;
      const opSeed = options.idempotencyKey?.trim() || ctxRow.event.googleEventId;
      const splitKey = `${ctxRow.event.accountId}:${ctxRow.event.subCalendarId}:${masterIdFromRow}:${ctxRow.event.googleEventId}:delete:${opSeed}`;

      await assertSeriesJournalClearUnderLock(
        ctx.db,
        ctxRow.event.subCalendarId,
        masterIdFromRow,
        splitKey,
      );

      const tz = ctxRow.event.timeZone || ctxRow.calendarTimeZone || "UTC";
      let resolvedMasterId = masterIdFromRow;
      let originalStartBoundaryMs =
        parseOriginalStartMsFromGoogleInstanceId(ctxRow.event.googleEventId, tz) ??
        (ctxRow.event.isAllDay
          ? zonedDayStartMs(ctxRow.event.startIso.slice(0, 10), tz)
          : Date.parse(ctxRow.event.startIso));
      const originalStartByGoogleId = new Map<string, number>();

      try {
        await withAccountWriteToken(
          ctx,
          ctxRow.event.accountId,
          async (accessToken, googleFetch) => {
            const instance = await fetchGoogleEventById(
              accessToken,
              ctxRow.googleCalendarId,
              ctxRow.event.googleEventId,
              googleFetch,
            );
            if (ifMatch && instance.etag && instance.etag !== ifMatch) {
              throw new GoogleApiError(412, "Precondition Failed");
            }

            resolvedMasterId = instance.recurringEventId ?? masterIdFromRow;
            const master = await fetchGoogleEventById(
              accessToken,
              ctxRow.googleCalendarId,
              resolvedMasterId,
              googleFetch,
            );

            const syncWin = computeStandaloneSyncWindow(now);
            try {
              const preInstances = await listGoogleEventInstances(
                accessToken,
                ctxRow.googleCalendarId,
                resolvedMasterId,
                {
                  timeMin: syncWin.windowMinIso,
                  timeMax: syncWin.windowMaxIso,
                  showDeleted: true,
                },
                googleFetch,
              );
              for (const inst of preInstances) {
                if (inst.id) {
                  originalStartByGoogleId.set(
                    inst.id,
                    getGoogleDateComparableMs(inst.originalStartTime ?? inst.start, tz),
                  );
                }
              }
            } catch {
              // Non-fatal fallback.
            }

            const originalStart: GoogleDateField =
              instance.originalStartTime ?? instance.start ?? { dateTime: ctxRow.event.startIso };
            originalStartBoundaryMs = getGoogleDateComparableMs(originalStart, tz);
            if (instance.id) {
              originalStartByGoogleId.set(instance.id, originalStartBoundaryMs);
            }
            const masterStartMs = getGoogleDateComparableMs(master.start, tz);

            if (originalStartBoundaryMs <= masterStartMs || !master.recurrence?.length) {
              await deleteGoogleEvent(accessToken, ctxRow.googleCalendarId, resolvedMasterId, {
                ifMatch: master.etag,
                fetchFn: googleFetch,
              });
              originalStartBoundaryMs = Number.MIN_SAFE_INTEGER;
              return;
            }

            validateSplittableRecurrence(master.recurrence);
            const { masterRecurrence } = buildSplitRecurrenceRules({
              masterRecurrence: master.recurrence,
              originalStart,
              calendarTimeZone: tz,
            });

            const journalPayload: Record<string, unknown> = {
              opKind: "delete_following",
              googleCalendarId: ctxRow.googleCalendarId,
              calendarTimeZone: tz,
              originalStartBoundaryMs,
              originalMasterEtag: master.etag ?? null,
              truncatedMasterEtag: null,
              truncatedMasterRecurrence: masterRecurrence,
              originalMasterContentHash: computeGoogleItemContentHash(master),
              originalStartPairs: Array.from(originalStartByGoogleId.entries()),
            };

            await ctx.db.upsertSplitRecoveryEntry({
              splitKey,
              opKind: "delete_following",
              accountId: ctxRow.event.accountId,
              subCalendarId: ctxRow.event.subCalendarId,
              masterGoogleEventId: resolvedMasterId,
              targetInstanceGoogleEventId: ctxRow.event.googleEventId,
              deterministicSplitGoogleEventId: `${resolvedMasterId}:delete_following`,
              originalMasterRecurrence: master.recurrence,
              splitPayload: journalPayload,
              state: "master_truncating",
              nowIso,
            });

            let truncatedMaster: GoogleEventWithRecurrence;
            try {
              truncatedMaster = await patchGoogleEvent(
                accessToken,
                ctxRow.googleCalendarId,
                resolvedMasterId,
                { recurrence: masterRecurrence },
                { ifMatch: master.etag, fetchFn: googleFetch },
              );
            } catch (truncErr) {
              if (
                truncErr instanceof GoogleApiError &&
                truncErr.status >= 400 &&
                truncErr.status < 500 &&
                truncErr.status !== 408 &&
                truncErr.status !== 429
              ) {
                await ctx.db.deleteSplitRecoveryEntry(splitKey).catch(() => {});
              }
              throw truncErr;
            }

            await ctx.db.upsertSplitRecoveryEntry({
              splitKey,
              opKind: "delete_following",
              accountId: ctxRow.event.accountId,
              subCalendarId: ctxRow.event.subCalendarId,
              masterGoogleEventId: resolvedMasterId,
              targetInstanceGoogleEventId: ctxRow.event.googleEventId,
              deterministicSplitGoogleEventId: `${resolvedMasterId}:delete_following`,
              originalMasterRecurrence: master.recurrence,
              splitPayload: {
                ...journalPayload,
                truncatedMasterEtag: truncatedMaster.etag ?? null,
              },
              state: "master_truncated",
              nowIso,
            });
          },
        );
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
          return handleEtagPreconditionConflict(ctx, ctxRow, nowIso);
        }
        throw mapGoogleWriteError(err);
      }

      const committed = await commitSplitCompletionInSqlite({
        ctx,
        accountId: ctxRow.event.accountId,
        accountEmail: ctxRow.accountEmail,
        subCalendarId: ctxRow.event.subCalendarId,
        googleCalendarId: ctxRow.googleCalendarId,
        masterGoogleEventId: resolvedMasterId,
        splitSeriesId: null,
        splitKey,
        targetGoogleEventId: ctxRow.event.googleEventId,
        originalStartBoundaryMs,
        originalStartByGoogleId,
        splitOccurrences: [],
        nowIso,
      });
      const currentMeta = await ctx.db.getSyncMeta();
      return {
        deletedEventIds: committed.deletedEventIds,
        changeSeq: committed.deletedChangeSeq ?? currentMeta.globalChangeSeq,
      };
    }

    // Single-event delete must never delete a recurring master series directly.
    await assertSeriesJournalClearUnderLock(
      ctx.db,
      ctxRow.event.subCalendarId,
      ctxRow.event.recurringEventId,
    );
    if (
      ctxRow.event.recurringEventId &&
      ctxRow.event.googleEventId === ctxRow.event.recurringEventId
    ) {
      throw new WritebackError(
        400,
        "INVALID_OCCURRENCE_TARGET",
        "Cannot single-delete a recurring master series identifier.",
      );
    }

    try {
      await withAccountWriteToken(
        ctx,
        ctxRow.event.accountId,
        (accessToken, googleFetch) =>
          deleteGoogleEvent(
            accessToken,
            ctxRow.googleCalendarId,
            ctxRow.event.googleEventId,
            {
              ifMatch,
              fetchFn: googleFetch,
            },
          ),
      );
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
        return handleEtagPreconditionConflict(ctx, ctxRow, nowIso);
      }
      throw mapGoogleWriteError(err);
    }

    return ctx.db.withTransaction(async (tx) => {
      const primaryTomb = await tombstoneStandaloneEventsByGoogleIdsInTx(
        tx,
        ctxRow.event.subCalendarId,
        [ctxRow.event.googleEventId],
        nowIso,
      );
      const sameCalTomb = await propagateSameCalendarMirrorTombstonesInTx(tx, {
        googleCalendarId: ctxRow.googleCalendarId,
        excludeSubCalendarId: ctxRow.event.subCalendarId,
        googleEventIds: [ctxRow.event.googleEventId],
        nowIso,
      });
      const orgTomb = await propagateOrganizerICalUidTombstoneInTx(tx, {
        sourceContext: ctxRow,
        nowIso,
      });

      const allIds = Array.from(
        new Set([...primaryTomb.tombstonedRowIds, ...sameCalTomb, ...orgTomb]),
      );
      const seqRow = await tx.getFirst<{ global_change_seq: string }>(
        `SELECT CAST(global_change_seq AS TEXT) AS global_change_seq FROM sync_meta WHERE id = 1`,
      );
      return {
        deletedEventIds: allIds.length > 0 ? allIds : [ctxRow.event.id],
        changeSeq: primaryTomb.lastChangeSeq ?? seqRow?.global_change_seq ?? "0",
      };
    });
  } finally {
    release();
  }
}

function resolveSingleParticipantIndex(
  attendees: readonly GoogleEventAttendee[],
  accountEmail: string,
  googleCalendarId: string,
): number {
  const selfIdx = attendees.findIndex((att) => Boolean(att.self));
  if (selfIdx !== -1) {
    return selfIdx;
  }
  const lowerAccountEmail = accountEmail.trim().toLowerCase();
  const emailIdx = attendees.findIndex(
    (att) => att.email && att.email.trim().toLowerCase() === lowerAccountEmail,
  );
  if (emailIdx !== -1) {
    return emailIdx;
  }
  const lowerCalendarId = googleCalendarId.trim().toLowerCase();
  return attendees.findIndex(
    (att) => att.email && att.email.trim().toLowerCase() === lowerCalendarId,
  );
}

export async function rsvpStandaloneEvent(
  ctx: StandaloneWritebackContext,
  eventId: string,
  request: RsvpEventRequest,
  options: StandaloneWritebackOptions = {},
): Promise<{ event: CalendarEventRecord; mirroredEvents: CalendarEventRecord[] }> {
  const now = options.now ?? ctx.now ?? new Date();
  const nowIso = now.toISOString();

  const preRow = await loadEventContextFromSqlite(ctx.db, eventId);
  if (preRow.event.accountId !== request.accountId) {
    throw new WritebackError(
      400,
      "ACCOUNT_MISMATCH",
      `Event ${eventId} belongs to account ${preRow.event.accountId}, not ${request.accountId}.`,
    );
  }
  assertWritableEventContext(preRow);

  await ensureNoPendingJournalBeforeMutation(
    ctx,
    preRow.event.accountId,
    preRow.event.subCalendarId,
    preRow.event.recurringEventId,
  );

  const lockKeys = buildWriteLockKeys({
    dbName: ctx.db.driver.databaseName,
    subCalendarId: preRow.event.subCalendarId,
    googleCalendarId: preRow.googleCalendarId,
    googleEventId: preRow.event.googleEventId,
    recurringEventId: preRow.event.recurringEventId,
    iCalUid: preRow.event.iCalUid,
  });
  const release = tryAcquireSortedLocks(lockKeys);
  if (!release) {
    throw new WritebackError(
      409,
      "SERIES_IN_FLIGHT",
      "Another update for this event is already in progress.",
    );
  }

  try {
    const ctxRow = await loadEventContextFromSqlite(ctx.db, eventId);
    if (ctxRow.event.accountId !== request.accountId) {
      throw new WritebackError(
        400,
        "ACCOUNT_MISMATCH",
        `Event ${eventId} belongs to account ${ctxRow.event.accountId}, not ${request.accountId}.`,
      );
    }
    assertWritableEventContext(ctxRow);
    await assertSeriesJournalClearUnderLock(
      ctx.db,
      ctxRow.event.subCalendarId,
      ctxRow.event.recurringEventId,
    );

    if (
      options.expectedEtag &&
      ctxRow.event.etag &&
      options.expectedEtag !== ctxRow.event.etag
    ) {
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was modified since you loaded it; refresh and retry.",
        { currentEvent: ctxRow.event },
      );
    }
    const startSeq = BigInt((await ctx.db.getSyncMeta()).globalChangeSeq);

    let updatedItem: GoogleEventWithRecurrence;
    try {
      updatedItem = await withAccountWriteToken(
        ctx,
        ctxRow.event.accountId,
        async (accessToken, googleFetch) => {
          const live = await fetchGoogleEventById(
            accessToken,
            ctxRow.googleCalendarId,
            ctxRow.event.googleEventId,
            googleFetch,
          );
          if (
            options.expectedEtag &&
            live.etag &&
            options.expectedEtag !== live.etag
          ) {
            throw new GoogleApiError(412, "Precondition Failed");
          }
          const existingAttendees = live.attendees ?? [];
          const targetIdx = resolveSingleParticipantIndex(
            existingAttendees,
            ctxRow.accountEmail,
            ctxRow.googleCalendarId,
          );
          if (targetIdx === -1) {
            throw new WritebackError(
              400,
              "NOT_AN_ATTENDEE",
              "Cannot RSVP because this calendar account is not a participant on the event.",
            );
          }

          const targetAttendee: GoogleEventAttendee = {
            ...existingAttendees[targetIdx],
            responseStatus: request.responseStatus,
          };

          // Use attendeesOmitted: true so updating our own RSVP never removes concurrently added guests!
          return patchGoogleEvent(
            accessToken,
            ctxRow.googleCalendarId,
            ctxRow.event.googleEventId,
            {
              attendeesOmitted: true,
              attendees: [targetAttendee],
            },
            {
              ifMatch: options.expectedEtag ?? live.etag ?? ctxRow.event.etag ?? undefined,
              fetchFn: googleFetch,
            },
          );
        },
      );
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
        return handleEtagPreconditionConflict(ctx, ctxRow, nowIso);
      }
      throw mapGoogleWriteError(err);
    }

    const committed = await commitSingleEventWithConcurrencyGuard(ctx, {
      accountId: ctxRow.event.accountId,
      accountEmail: ctxRow.accountEmail,
      subCalendarId: ctxRow.event.subCalendarId,
      googleCalendarId: ctxRow.googleCalendarId,
      item: updatedItem,
      startSeq,
      nowIso,
      overrideSelfResponseStatus: request.responseStatus,
    });

    return {
      event: committed.event,
      mirroredEvents: committed.mirroredEvents,
    };
  } finally {
    release();
  }
}
