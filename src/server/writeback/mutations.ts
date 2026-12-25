import { createHash, randomUUID } from "node:crypto";
import type {
  AttendeeRecord,
  CalendarEventRecord,
  CreateEventRequest,
  ResponseStatus,
  UpdateEventRequest,
  VideoCallMode,
} from "../../types/calendar";
import { acquireGlobalSeqLock, type DbClient, type DbExecutor } from "../db/client";
import { getCommittedWatermark, mapEventRow } from "../db/queries";
import { GoogleApiError, type GoogleEventAttendee, type GoogleEventItem } from "../google/calendar-api";
import {
  DAVECAL_CONFERENCE_URL_PROP,
  extractConferenceUrl,
  normalizeCustomConferenceUrl,
} from "../google/conference";
import { zonedDateMidnightToUtcIso } from "../google/timezone";
import {
  SYNC_FORWARD_HORIZON_MS,
  SYNC_PAST_HORIZON_MS,
  tombstoneEvent,
  upsertNormalizedGoogleEvent,
  upsertNormalizedGoogleEventsBatch,
  type NormalizedGoogleEventWriteInput,
} from "../sync/engine";
import {
  deleteGoogleEvent,
  fetchGoogleEventById,
  insertGoogleEvent,
  listGoogleEventInstances,
  patchGoogleEvent,
  withAccountGoogleToken,
  type GoogleConferencePayload,
  type GoogleEventWithRecurrence,
  type GoogleEventWritePayload,
} from "./googleCalendarWrite";
import {
  buildSplitRecurrenceRules,
  countScheduledRruleSlotsBefore,
  getGoogleDateComparableMs,
  parseOriginalStartMsFromGoogleInstanceId,
  parseRruleCount,
  shiftRecurrenceRulesForNewStart,
  UnsupportedRecurrenceDayShiftError,
  type GoogleDateField,
} from "./recurrence";

const MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH = 1024;

const WRITABLE_ACCESS_ROLES = new Set(["owner", "writer", "writerWithoutPrivateAccess"]);

export class WritebackError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 502;
  readonly code: string;
  readonly currentEvent?: CalendarEventRecord;
  readonly masterRestored?: boolean;

  constructor(
    status: 400 | 403 | 404 | 409 | 502,
    code: string,
    message: string,
    extra?: { currentEvent?: CalendarEventRecord; masterRestored?: boolean },
  ) {
    super(message);
    this.name = "WritebackError";
    this.status = status;
    this.code = code;
    this.currentEvent = extra?.currentEvent;
    this.masterRestored = extra?.masterRestored;
  }
}

export interface WritebackOptions {
  idempotencyKey?: string | null;
  expectedEtag?: string | null;
  disableFuzzyDuplicatePropagation?: boolean;
  fetchFn?: typeof fetch;
  envelopeKey?: string;
  clientId?: string;
  clientSecret?: string;
  now?: Date;
}

interface JoinedEventContextRow extends Record<string, unknown> {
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
  change_seq: string | number | bigint;
  updated_at: string | Date;
  account_email: string;
  account_enabled: boolean;
  google_calendar_id: string;
  calendar_access_role: string;
  calendar_time_zone: string;
}

interface TargetCalendarRow extends Record<string, unknown> {
  sub_calendar_id: string;
  google_calendar_id: string;
  access_role: string;
  time_zone: string;
  is_primary: boolean;
  account_email: string;
  account_enabled: boolean;
}

function addDaysToYmd(ymd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return d.toISOString().slice(0, 10);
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
      endDate = addDaysToYmd(startDate, 1);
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
      "Timed event endIso must be strictly after startIso",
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

function computeSyncWindow(now: Date): { timeMin: string; timeMax: string } {
  const min = new Date(now.getTime() - SYNC_PAST_HORIZON_MS);
  const max = new Date(now.getTime() + SYNC_FORWARD_HORIZON_MS);
  min.setUTCMilliseconds(0);
  max.setUTCMilliseconds(0);
  return { timeMin: min.toISOString(), timeMax: max.toISOString() };
}

/**
 * Generates a deterministic Google Calendar v3 event id using only lowercase hex (`[0-9a-f]`),
 * which is a strict subset of Google's allowed base32hex (`[a-v0-9]{5,1024}`) character set.
 */
export function deriveDeterministicGoogleEventId(scopeKey: string, idempotencyKey: string): string {
  return createHash("sha256")
    .update(`${scopeKey}:${idempotencyKey.trim()}`)
    .digest("hex")
    .slice(0, 32);
}

function normalizeEmailList(emails: string[] | undefined): string[] | undefined {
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

interface ResolvedCreateVideoCall {
  mode: VideoCallMode;
  customUrl: string | null;
}

function resolveCreateVideoCall(req: CreateEventRequest): ResolvedCreateVideoCall {
  if (req.videoCallMode === "custom_url") {
    const normalized = normalizeCustomConferenceUrl(req.customConferenceUrl);
    if (!normalized || normalized.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
      throw new WritebackError(
        400,
        "INVALID_CONFERENCE_URL",
        "Enter a valid https:// video call link (up to 1,024 characters)",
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
  next = next.replace(/\n{3,}/g, "\n\n").trim();
  return next;
}

function computeCreateFingerprint(req: CreateEventRequest, timeZone: string): string {
  const isAllDay = Boolean(req.isAllDay);
  const video = resolveCreateVideoCall(req);
  const timing = buildGoogleTimingFields({
    startIso: req.startIso,
    endIso: req.endIso,
    isAllDay,
    timeZone,
  });
  const canonical = {
    accountId: req.accountId,
    subCalendarId: req.subCalendarId ?? null,
    title: req.title.trim(),
    isAllDay,
    start: timing.start.date ?? timing.start.dateTime ?? "",
    end: timing.end.date ?? timing.end.dateTime ?? "",
    location: req.location?.trim() || null,
    description: req.description ?? null,
    attendeeEmails: (normalizeEmailList(req.attendeeEmails) ?? []).slice().sort(),
    createMeetLink: video.mode === "google_meet",
    ...(video.mode === "custom_url" ? { customConferenceUrl: video.customUrl } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

function normalizeSplitTimingHashToken(field?: {
  date?: string | null;
  dateTime?: string | null;
}): string {
  if (!field) return "";
  if (field.date && !field.dateTime) {
    return `d:${field.date.slice(0, 10)}`;
  }
  if (field.dateTime) {
    const parsed = Date.parse(field.dateTime);
    return Number.isFinite(parsed) ? `t:${parsed}` : `t:${field.dateTime}`;
  }
  return "";
}

function resolveComparableConferenceIdentity(item: {
  conferenceData?: GoogleConferencePayload | null;
  hangoutLink?: string | null;
  extendedProperties?: {
    shared?: Record<string, string>;
  };
}): string {
  const custom = (
    item.extendedProperties?.shared?.[DAVECAL_CONFERENCE_URL_PROP] ?? ""
  ).trim();
  if (custom) {
    return `custom:${custom}`;
  }
  const videoEntryUri =
    item.conferenceData?.entryPoints
      ?.find((ep) => ep.entryPointType === "video" && Boolean(ep.uri?.trim()))
      ?.uri?.trim() ??
    item.conferenceData?.entryPoints
      ?.find((ep) => Boolean(ep.uri?.trim()))
      ?.uri?.trim() ??
    null;
  if (videoEntryUri) {
    return `uri:${videoEntryUri}`;
  }
  if (item.conferenceData?.conferenceId?.trim()) {
    return `id:${item.conferenceData.conferenceId.trim()}`;
  }
  if (item.hangoutLink?.trim()) {
    return `uri:${item.hangoutLink.trim()}`;
  }
  if (item.conferenceData?.createRequest) {
    return `pending:${item.conferenceData.createRequest.conferenceSolutionKey.type}`;
  }
  return "none";
}

function isConferenceIdentityCompatibleWithStored(params: {
  storedIdentity: string | undefined;
  liveItem: {
    conferenceData?: GoogleConferencePayload | null;
    hangoutLink?: string | null;
    extendedProperties?: { shared?: Record<string, string> };
  };
  expectedMeetRequestId?: string;
}): boolean {
  if (!params.storedIdentity) {
    return true;
  }
  const liveIdentity = resolveComparableConferenceIdentity(params.liveItem);
  const liveReqId = params.liveItem.conferenceData?.createRequest?.requestId;
  if (
    params.expectedMeetRequestId &&
    liveReqId &&
    liveReqId !== params.expectedMeetRequestId
  ) {
    return false;
  }
  if (params.storedIdentity === "pending:hangoutsMeet") {
    return (
      liveIdentity === "pending:hangoutsMeet" ||
      liveIdentity.toLowerCase().startsWith("uri:https://meet.google.com/")
    );
  }
  return liveIdentity === params.storedIdentity;
}

function computeSplitComparableContentHash(item: {
  summary?: string | null;
  location?: string | null;
  description?: string | null;
  start?: { date?: string | null; dateTime?: string | null };
  end?: { date?: string | null; dateTime?: string | null };
  attendees?: GoogleEventAttendee[];
  conferenceData?: GoogleConferencePayload | null;
  hangoutLink?: string | null;
  extendedProperties?: {
    shared?: Record<string, string>;
  };
}): string {
  const canonical = {
    summary: (item.summary ?? "").trim(),
    location: (item.location ?? "").trim(),
    description: item.description ?? "",
    start: normalizeSplitTimingHashToken(item.start),
    end: normalizeSplitTimingHashToken(item.end),
    attendees: (item.attendees ?? [])
      .map((a) => (a.email ?? "").trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    hasNativeMeet: Boolean(item.conferenceData || item.hangoutLink),
    customConferenceUrl: (
      item.extendedProperties?.shared?.[DAVECAL_CONFERENCE_URL_PROP] ?? ""
    ).trim(),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

function computeSplitRequestFingerprint(
  eventId: string,
  request: UpdateEventRequest,
  timeZone: string,
): string {
  const canonical = {
    eventId,
    scope: request.scope ?? "following",
    timeZone,
    title: request.title !== undefined ? request.title.trim() : null,
    isAllDay: request.isAllDay ?? null,
    startIso: request.startIso ?? null,
    endIso: request.endIso ?? null,
    location: request.location !== undefined ? request.location.trim() || null : undefined,
    description: request.description ?? undefined,
    attendeeEmails:
      request.attendeeEmails !== undefined
        ? (normalizeEmailList(request.attendeeEmails) ?? []).slice().sort()
        : undefined,
    videoCallMode: request.videoCallMode ?? null,
    customConferenceUrl: request.customConferenceUrl?.trim() ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

function buildAttendeesFromEmails(
  emails: string[],
  existingAttendees: AttendeeRecord[] = [],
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

async function resolveTargetCalendarForCreate(
  db: DbClient,
  accountId: string,
  subCalendarId?: string,
): Promise<TargetCalendarRow> {
  const res = subCalendarId
    ? await db.query<TargetCalendarRow>(
        `SELECT c.id AS sub_calendar_id,
                c.google_calendar_id,
                c.access_role,
                c.time_zone,
                c.is_primary,
                a.email AS account_email,
                a.enabled AS account_enabled
         FROM calendars c
         JOIN accounts a ON a.id = c.account_id
         WHERE c.id = $1 AND c.account_id = $2
         LIMIT 1`,
        [subCalendarId, accountId],
      )
    : await db.query<TargetCalendarRow>(
        `SELECT c.id AS sub_calendar_id,
                c.google_calendar_id,
                c.access_role,
                c.time_zone,
                c.is_primary,
                a.email AS account_email,
                a.enabled AS account_enabled
         FROM calendars c
         JOIN accounts a ON a.id = c.account_id
         WHERE c.account_id = $1
         ORDER BY c.is_primary DESC, c.id ASC
         LIMIT 1`,
        [accountId],
      );

  const row = res.rows[0];
  if (!row) {
    throw new WritebackError(
      404,
      "CALENDAR_NOT_FOUND",
      "Target account or writable calendar was not found",
    );
  }
  if (!row.account_enabled) {
    throw new WritebackError(
      403,
      "ACCOUNT_DISABLED",
      "Target Google account is disabled; select an enabled account",
    );
  }
  if (!WRITABLE_ACCESS_ROLES.has(row.access_role)) {
    throw new WritebackError(
      403,
      "CALENDAR_READ_ONLY",
      `Target calendar has read-only access (${row.access_role})`,
    );
  }
  return row;
}

const EVENT_CONTEXT_SELECT = `
  SELECT e.id, e.account_id, e.sub_calendar_id, e.google_event_id, e.ical_uid,
         e.status, e.title, e.description, e.location, e.html_link, e.conference_url,
         e.start_iso, e.end_iso, e.is_all_day, e.time_zone, e.organizer_email,
         e.self_response_status, e.attendees, e.recurring_event_id, e.etag,
         e.deleted_at, e.change_seq::text AS change_seq, e.updated_at,
         a.email AS account_email, a.enabled AS account_enabled,
         c.google_calendar_id, c.access_role AS calendar_access_role,
         c.time_zone AS calendar_time_zone
  FROM events e
  JOIN accounts a ON a.id = e.account_id
  JOIN calendars c ON c.id = e.sub_calendar_id
`;

async function loadEventContext(
  db: DbClient,
  eventId: string,
  options: { allowDeleted?: boolean } = {},
): Promise<JoinedEventContextRow> {
  const whereClause = options.allowDeleted
    ? `WHERE e.id = $1`
    : `WHERE e.id = $1 AND e.deleted_at IS NULL AND e.status <> 'cancelled'`;
  const res = await db.query<JoinedEventContextRow>(
    `${EVENT_CONTEXT_SELECT} ${whereClause} LIMIT 1`,
    [eventId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found`);
  }
  return row;
}

function assertWritableContext(row: JoinedEventContextRow): void {
  if (!row.account_enabled) {
    throw new WritebackError(403, "ACCOUNT_DISABLED", "Owning Google account is disabled");
  }
  if (!WRITABLE_ACCESS_ROLES.has(row.calendar_access_role)) {
    throw new WritebackError(
      403,
      "CALENDAR_READ_ONLY",
      `Calendar access role '${row.calendar_access_role}' does not allow modifications`,
    );
  }
}

interface MirrorCalendarTarget extends Record<string, unknown> {
  sub_calendar_id: string;
  account_id: string;
  google_calendar_id: string;
  access_role: string;
  time_zone: string;
  account_email: string;
}

function isPrivateOrConfidentialVisibility(visibility: string | undefined): boolean {
  const norm = visibility?.trim().toLowerCase();
  return norm === "private" || norm === "confidential";
}

function projectGoogleItemForCalendarRole(
  item: GoogleEventWithRecurrence,
  accessRole: string,
  options?: {
    stripSelf?: boolean;
    isCrossAccountMirror?: boolean;
    destinationAccountEmail?: string;
  },
): GoogleEventItem | null {
  if (
    accessRole !== "owner" &&
    accessRole !== "writer" &&
    accessRole !== "writerWithoutPrivateAccess" &&
    accessRole !== "reader" &&
    accessRole !== "freeBusyReader"
  ) {
    return null;
  }
  if (
    accessRole === "freeBusyReader" ||
    ((accessRole === "reader" || accessRole === "writerWithoutPrivateAccess") &&
      isPrivateOrConfidentialVisibility(item.visibility))
  ) {
    return {
      id: item.id,
      iCalUID: item.iCalUID,
      status: item.status,
      summary: "(No title)",
      visibility: item.visibility,
      start: item.start,
      end: item.end,
      recurringEventId: item.recurringEventId,
      etag: item.etag,
      updated: item.updated,
    };
  }
  let nextAttendees = item.attendees;
  if (nextAttendees) {
    if (options?.isCrossAccountMirror && item.guestsCanSeeOtherGuests === false) {
      const destLower = options.destinationAccountEmail?.trim().toLowerCase() ?? "";
      const orgLower = item.organizer?.email?.trim().toLowerCase() ?? "";
      nextAttendees = nextAttendees.filter((att) => {
        const emailLower = att.email?.trim().toLowerCase() ?? "";
        if (!emailLower) return false;
        return Boolean(att.organizer) || emailLower === orgLower || emailLower === destLower;
      });
    }
    if (options?.stripSelf ?? true) {
      nextAttendees = nextAttendees.map(({ self: _self, ...rest }) => rest);
    }
  }
  return {
    ...item,
    ...(nextAttendees !== undefined ? { attendees: nextAttendees } : {}),
    ...(options?.isCrossAccountMirror && item.extendedProperties?.private
      ? {
          extendedProperties: item.extendedProperties.shared
            ? { shared: item.extendedProperties.shared }
            : undefined,
        }
      : {}),
  };
}

async function findSameGoogleCalendarMirrors(
  exec: DbExecutor,
  googleCalendarId: string,
  excludeSubCalendarId: string,
): Promise<MirrorCalendarTarget[]> {
  if (!googleCalendarId || googleCalendarId.trim().toLowerCase() === "primary") {
    return [];
  }
  const res = await exec.query<MirrorCalendarTarget>(
    `SELECT c.id AS sub_calendar_id,
            c.account_id,
            c.google_calendar_id,
            c.access_role,
            c.time_zone,
            a.email AS account_email
     FROM calendars c
     JOIN accounts a ON a.id = c.account_id
     WHERE LOWER(c.google_calendar_id) = LOWER($1)
       AND LOWER(c.google_calendar_id) <> 'primary'
       AND c.access_role <> 'none'
       AND c.id <> $2`,
    [googleCalendarId, excludeSubCalendarId],
  );
  return res.rows;
}

async function mirrorUpsertsAcrossSameGoogleCalendar(
  db: DbClient,
  googleCalendarId: string,
  excludeSubCalendarId: string,
  items: readonly GoogleEventWithRecurrence[],
): Promise<CalendarEventRecord[]> {
  if (items.length === 0) return [];
  const preCheck = await findSameGoogleCalendarMirrors(db, googleCalendarId, excludeSubCalendarId);
  if (preCheck.length === 0) return [];

  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const sourceIds = Array.from(
      new Set(items.map((item) => item.id).filter(Boolean)),
    );
    if (sourceIds.length === 0) return [];
    const liveSourcesRes = await tx.query<{
      google_event_id: string;
      etag: string | null;
      deleted_at: string | Date | null;
    }>(
      `SELECT google_event_id, etag, deleted_at
       FROM events
       WHERE sub_calendar_id = $1
         AND google_event_id = ANY($2::text[])`,
      [excludeSubCalendarId, sourceIds],
    );
    const liveSourceByGoogleId = new Map(
      liveSourcesRes.rows.map((r) => [r.google_event_id, r]),
    );
    const freshItems = items.filter((item) => {
      const liveSource = liveSourceByGoogleId.get(item.id);
      return (
        Boolean(liveSource) &&
        liveSource!.deleted_at === null &&
        liveSource!.etag === (item.etag ?? null)
      );
    });
    if (freshItems.length === 0) return [];

    // Re-resolve destination permissions inside the global lock so a concurrent access downgrade
    // cannot be overwritten with stale pre-lock details.
    const mirrors = await findSameGoogleCalendarMirrors(tx, googleCalendarId, excludeSubCalendarId);
    if (mirrors.length === 0) return [];

    const batchInputs: NormalizedGoogleEventWriteInput[] = [];
    for (const mirror of mirrors) {
      for (const item of freshItems) {
        const projected = projectGoogleItemForCalendarRole(item, mirror.access_role, {
          stripSelf: true,
          isCrossAccountMirror: true,
          destinationAccountEmail: mirror.account_email,
        });
        if (!projected) continue;
        batchInputs.push({
          accountId: mirror.account_id,
          accountEmail: mirror.account_email,
          subCalendarId: mirror.sub_calendar_id,
          calendarTimeZone: mirror.time_zone,
          item: projected,
        });
      }
    }
    return upsertNormalizedGoogleEventsBatch(tx, batchInputs, { returnRecords: true });
  });
}

async function mirrorTombstonesAcrossSameGoogleCalendarInTx(
  tx: DbExecutor,
  googleCalendarId: string,
  excludeSubCalendarId: string,
  googleEventIds: readonly string[],
): Promise<string[]> {
  if (googleEventIds.length === 0) return [];
  const mirrors = await findSameGoogleCalendarMirrors(tx, googleCalendarId, excludeSubCalendarId);
  if (mirrors.length === 0) return [];

  const mirrorSubCalIds = mirrors.map((m) => m.sub_calendar_id);
  const res = await tx.query<{ id: string }>(
    `UPDATE events
     SET status = 'cancelled',
         deleted_at = COALESCE(deleted_at, NOW()),
         change_seq = nextval('global_change_seq'),
         updated_at = NOW()
     WHERE sub_calendar_id = ANY($1::text[])
       AND google_event_id = ANY($2::text[])
       AND deleted_at IS NULL
     RETURNING id`,
    [mirrorSubCalIds, Array.from(new Set(googleEventIds))],
  );
  return res.rows.map((r) => r.id);
}

function isRowSelfOrganized(row: JoinedEventContextRow): boolean {
  const org = row.organizer_email?.trim().toLowerCase() || "";
  if (!org) return false;
  return org === row.account_email.trim().toLowerCase();
}

async function propagateOrganizerICalUidUpdate(
  db: DbClient,
  row: JoinedEventContextRow,
  updatedItem: GoogleEventWithRecurrence,
): Promise<CalendarEventRecord[]> {
  const cleanUid = row.ical_uid?.trim() || "";
  if (!cleanUid || !isRowSelfOrganized(row)) {
    return [];
  }

  const selectSiblingsSql = `
    SELECT e.google_event_id,
           e.recurring_event_id,
           e.html_link,
           e.etag,
           e.sub_calendar_id,
           e.account_id,
           a.email AS account_email,
           c.access_role,
           c.time_zone
    FROM events e
    JOIN calendars c ON c.id = e.sub_calendar_id
    JOIN accounts a ON a.id = e.account_id
    WHERE e.ical_uid = $1
      AND e.start_iso = $2
      AND LOWER(c.google_calendar_id) <> LOWER($3)
      AND c.access_role <> 'none'
      AND e.deleted_at IS NULL
      AND e.status <> 'cancelled'
  `;

  const preCheck = await db.query<{ google_event_id: string }>(selectSiblingsSql, [
    cleanUid,
    row.start_iso,
    row.google_calendar_id,
  ]);
  if (preCheck.rows.length === 0) {
    return [];
  }

  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const liveSourceRes = await tx.query<{
      etag: string | null;
      deleted_at: string | Date | null;
    }>(
      `SELECT etag, deleted_at
       FROM events
       WHERE sub_calendar_id = $1 AND google_event_id = $2
       LIMIT 1`,
      [row.sub_calendar_id, updatedItem.id],
    );
    const liveSource = liveSourceRes.rows[0];
    if (
      !liveSource ||
      liveSource.deleted_at !== null ||
      liveSource.etag !== (updatedItem.etag ?? null)
    ) {
      return [];
    }
    const siblingRows = await tx.query<{
      google_event_id: string;
      recurring_event_id: string | null;
      html_link: string | null;
      etag: string | null;
      sub_calendar_id: string;
      account_id: string;
      account_email: string;
      access_role: string;
      time_zone: string;
    }>(selectSiblingsSql, [cleanUid, row.start_iso, row.google_calendar_id]);

    const batchInputs: NormalizedGoogleEventWriteInput[] = [];
    for (const sib of siblingRows.rows) {
      const projected = projectGoogleItemForCalendarRole(
        {
          ...updatedItem,
          id: sib.google_event_id,
          recurringEventId: sib.recurring_event_id ?? undefined,
          htmlLink: sib.html_link ?? undefined,
          etag: sib.etag ?? undefined,
        },
        sib.access_role,
        {
          stripSelf: true,
          isCrossAccountMirror: true,
          destinationAccountEmail: sib.account_email,
        },
      );
      if (!projected) continue;
      batchInputs.push({
        accountId: sib.account_id,
        accountEmail: sib.account_email,
        subCalendarId: sib.sub_calendar_id,
        calendarTimeZone: sib.time_zone,
        item: projected,
      });
    }
    return upsertNormalizedGoogleEventsBatch(tx, batchInputs, { returnRecords: true });
  });
}

async function propagateOrganizerICalUidTombstoneInTx(
  tx: DbExecutor,
  row: JoinedEventContextRow,
): Promise<string[]> {
  const cleanUid = row.ical_uid?.trim() || "";
  if (!cleanUid || !isRowSelfOrganized(row)) {
    return [];
  }
  const res = await tx.query<{ id: string }>(
    `UPDATE events e
     SET status = 'cancelled',
         deleted_at = COALESCE(e.deleted_at, NOW()),
         change_seq = nextval('global_change_seq'),
         updated_at = NOW()
     FROM calendars c
     WHERE c.id = e.sub_calendar_id
       AND e.ical_uid = $1
       AND e.start_iso = $2
       AND LOWER(c.google_calendar_id) <> LOWER($3)
       AND e.deleted_at IS NULL
     RETURNING e.id`,
    [cleanUid, row.start_iso, row.google_calendar_id],
  );
  return res.rows.map((r) => r.id);
}

async function findWritableDuplicateAppointments(
  db: DbClient,
  row: JoinedEventContextRow,
): Promise<JoinedEventContextRow[]> {
  const normTitle = row.title.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normTitle || normTitle === "(no title)" || normTitle === "(untitled)") {
    return [];
  }
  if (row.google_calendar_id.trim().toLowerCase() === "primary") {
    return [];
  }

  const ownedEmailsRes = await db.query<{ email: string }>(`SELECT email FROM accounts`);
  const ownedEmails = new Set(ownedEmailsRes.rows.map((r) => r.email.trim().toLowerCase()));
  const rowOrg = row.organizer_email?.trim().toLowerCase() || "";
  if (rowOrg && !ownedEmails.has(rowOrg)) {
    return [];
  }

  const candidates = await db.query<JoinedEventContextRow & { is_primary: boolean }>(
    `SELECT e.id, e.account_id, e.sub_calendar_id, e.google_event_id, e.ical_uid,
            e.status, e.title, e.description, e.location, e.html_link, e.conference_url,
            e.start_iso, e.end_iso, e.is_all_day, e.time_zone, e.organizer_email,
            e.self_response_status, e.attendees, e.recurring_event_id, e.etag,
            e.deleted_at, e.change_seq::text AS change_seq, e.updated_at,
            a.email AS account_email, a.enabled AS account_enabled,
            c.google_calendar_id, c.access_role AS calendar_access_role,
            c.time_zone AS calendar_time_zone, c.is_primary
     FROM events e
     JOIN accounts a ON a.id = e.account_id
     JOIN calendars c ON c.id = e.sub_calendar_id
     WHERE e.deleted_at IS NULL
       AND e.status <> 'cancelled'
       AND a.enabled = TRUE
       AND c.access_role IN ('owner', 'writer')
       AND LOWER(c.google_calendar_id) <> LOWER($1)
       AND LOWER(c.google_calendar_id) <> 'primary'
       AND e.is_all_day = $2
       AND e.start_iso = $3
       AND e.end_iso = $4
       AND COALESCE(e.ical_uid, '') <> COALESCE($5, '')
     ORDER BY c.is_primary DESC, c.id ASC`,
    [
      row.google_calendar_id,
      Boolean(row.is_all_day),
      row.start_iso,
      row.end_iso,
      row.ical_uid ?? "",
    ],
  );

  const byCalendarId = new Map<string, JoinedEventContextRow>();
  for (const cand of candidates.rows) {
    const candTitle = cand.title.replace(/\s+/g, " ").trim().toLowerCase();
    if (candTitle !== normTitle) continue;
    const candOrg = cand.organizer_email?.trim().toLowerCase() || "";
    if (candOrg && !ownedEmails.has(candOrg)) continue;
    if (
      row.conference_url &&
      cand.conference_url &&
      row.conference_url !== cand.conference_url
    ) {
      continue;
    }
    const calKey = cand.google_calendar_id.trim().toLowerCase();
    if (!byCalendarId.has(calKey)) {
      byCalendarId.set(calKey, cand);
    }
  }

  return Array.from(byCalendarId.values());
}

async function selectExistingEventInTx(
  tx: DbExecutor,
  subCalendarId: string,
  googleEventId: string,
): Promise<{
  record: CalendarEventRecord;
  changeSeqBig: bigint;
  etag: string | null;
  deletedAt: string | null;
} | null> {
  const res = await tx.query<{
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
  }>(
    `SELECT id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
            description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
            time_zone, organizer_email, self_response_status, attendees, recurring_event_id,
            etag, deleted_at, change_seq::text AS change_seq, updated_at
     FROM events
     WHERE sub_calendar_id = $1 AND google_event_id = $2
     LIMIT 1`,
    [subCalendarId, googleEventId],
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  const record = mapEventRow(r);
  return {
    record,
    changeSeqBig: BigInt(r.change_seq),
    etag: r.etag,
    deletedAt: record.deletedAt,
  };
}

async function assertSubCalendarAccessInTx(
  tx: DbExecutor,
  subCalendarId: string,
  options: { requireWritable?: boolean } = {},
): Promise<string> {
  const res = await tx.query<{ access_role: string }>(
    `SELECT access_role FROM calendars WHERE id = $1`,
    [subCalendarId],
  );
  const accessRole = res.rows[0]?.access_role;
  if (!accessRole || accessRole === "none") {
    throw new WritebackError(
      403,
      "CALENDAR_ACCESS_REVOKED",
      "Calendar access was revoked while the mutation was in flight",
    );
  }
  if (options.requireWritable && !WRITABLE_ACCESS_ROLES.has(accessRole)) {
    throw new WritebackError(
      403,
      "READ_ONLY_CALENDAR",
      "Calendar write permission was downgraded while the mutation was in flight",
    );
  }
  return accessRole;
}

/**
 * Upserts a Google event into Postgres while verifying that no newer concurrent write
 * or sync committed a more recent provider version since `startWatermarkCursor`.
 */
async function upsertEventWithConcurrencyGuard(
  db: DbClient,
  target: {
    accountId: string;
    accountEmail: string;
    subCalendarId: string;
    googleCalendarId: string;
    calendarTimeZone: string;
  },
  item: GoogleEventItem,
  startWatermarkCursor: string,
  options: WritebackOptions,
  overrideSelfResponseStatus?: ResponseStatus,
): Promise<{
  record: CalendarEventRecord;
  itemToMirror: GoogleEventWithRecurrence | null;
}> {
  const startSeqBig = BigInt(startWatermarkCursor);

  const upsertWithSelfOverride = async (
    tx: DbExecutor,
    googleItem: GoogleEventItem,
  ): Promise<CalendarEventRecord> => {
    const saved = await upsertNormalizedGoogleEvent(tx, {
      accountId: target.accountId,
      accountEmail: target.accountEmail,
      subCalendarId: target.subCalendarId,
      calendarTimeZone: target.calendarTimeZone,
      item: googleItem,
    });
    if (overrideSelfResponseStatus && saved.selfResponseStatus !== overrideSelfResponseStatus) {
      await tx.query(
        `UPDATE events SET self_response_status = $2 WHERE id = $1`,
        [saved.id, overrideSelfResponseStatus],
      );
      return { ...saved, selfResponseStatus: overrideSelfResponseStatus };
    }
    return saved;
  };

  const firstAttempt = await db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const liveRole = await assertSubCalendarAccessInTx(tx, target.subCalendarId, {
      requireWritable: true,
    });
    const existing = await selectExistingEventInTx(tx, target.subCalendarId, item.id);
    if (existing && existing.changeSeqBig > startSeqBig) {
      if (existing.etag === (item.etag ?? null) && existing.deletedAt === null) {
        return {
          kind: "done" as const,
          record: existing.record,
          itemToMirror: null,
        };
      }
      return { kind: "stale_race" as const, existing };
    }
    const projected = projectGoogleItemForCalendarRole(
      item as GoogleEventWithRecurrence,
      liveRole,
      { stripSelf: false },
    );
    if (!projected) {
      throw new WritebackError(
        403,
        "CALENDAR_ACCESS_REVOKED",
        "Calendar access was revoked while saving event",
      );
    }
    const saved = await upsertWithSelfOverride(tx, projected);
    return {
      kind: "done" as const,
      record: saved,
      itemToMirror: item as GoogleEventWithRecurrence,
    };
  });

  if (firstAttempt.kind === "done") {
    return {
      record: firstAttempt.record,
      itemToMirror: firstAttempt.itemToMirror,
    };
  }

  // A concurrent write or sync committed to this row while our write was in flight:
  // ask Google for the authoritative current state before publishing to Postgres.
  let authoritative: GoogleEventWithRecurrence | null = null;
  let cancelledOnGoogle = false;
  try {
    authoritative = await withAccountGoogleToken(
      {
        db,
        accountId: target.accountId,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      (accessToken, fetchFn) =>
        fetchGoogleEventById(accessToken, target.googleCalendarId, item.id, fetchFn),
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

  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const liveRole = await assertSubCalendarAccessInTx(tx, target.subCalendarId, {
      requireWritable: true,
    });
    const current = await selectExistingEventInTx(tx, target.subCalendarId, item.id);
    if (cancelledOnGoogle) {
      await tombstoneEvent(tx, target.subCalendarId, item.id);
      await mirrorTombstonesAcrossSameGoogleCalendarInTx(
        tx,
        target.googleCalendarId,
        target.subCalendarId,
        [item.id],
      );
      if (current) {
        return {
          record: {
            ...current.record,
            status: "cancelled",
            deletedAt: new Date().toISOString(),
          },
          itemToMirror: null,
        };
      }
      throw new WritebackError(404, "EVENT_NOT_FOUND", "Event was deleted concurrently");
    }
    if (current && current.etag === (authoritative!.etag ?? null) && current.deletedAt === null) {
      return {
        record: current.record,
        itemToMirror: authoritative!,
      };
    }
    const projectedAuth = projectGoogleItemForCalendarRole(
      authoritative!,
      liveRole,
      { stripSelf: false },
    );
    if (!projectedAuth) {
      throw new WritebackError(
        403,
        "CALENDAR_ACCESS_REVOKED",
        "Calendar access was revoked while saving event",
      );
    }
    const authAttendees = projectedAuth.attendees ?? [];
    const authSelfIdx = resolveSingleParticipantIndex(
      authAttendees,
      target.accountEmail,
      target.googleCalendarId,
    );
    const authSelfStatus =
      authSelfIdx !== -1
        ? (authAttendees[authSelfIdx].responseStatus as ResponseStatus | undefined)
        : undefined;
    const saved = await upsertNormalizedGoogleEvent(tx, {
      accountId: target.accountId,
      accountEmail: target.accountEmail,
      subCalendarId: target.subCalendarId,
      calendarTimeZone: target.calendarTimeZone,
      item: projectedAuth,
    });
    if (
      authSelfStatus &&
      (authSelfStatus === "accepted" ||
        authSelfStatus === "declined" ||
        authSelfStatus === "tentative" ||
        authSelfStatus === "needsAction") &&
      saved.selfResponseStatus !== authSelfStatus
    ) {
      await tx.query(`UPDATE events SET self_response_status = $2 WHERE id = $1`, [
        saved.id,
        authSelfStatus,
      ]);
      return {
        record: { ...saved, selfResponseStatus: authSelfStatus },
        itemToMirror: authoritative!,
      };
    }
    return {
      record: saved,
      itemToMirror: authoritative!,
    };
  });
}

async function handleGooglePreconditionConflict(
  db: DbClient,
  row: JoinedEventContextRow,
  options: WritebackOptions,
): Promise<never> {
  try {
    const latest = await withAccountGoogleToken(
      {
        db,
        accountId: row.account_id,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      (accessToken, fetchFn) =>
        fetchGoogleEventById(accessToken, row.google_calendar_id, row.google_event_id, fetchFn),
    );
    if (latest.status === "cancelled") {
      await db.withTransaction(async (tx) => {
        await acquireGlobalSeqLock(tx);
        await tombstoneEvent(tx, row.sub_calendar_id, row.google_event_id);
      });
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was deleted on Google Calendar since it was loaded",
      );
    }
    const refreshed = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const currentRole = await assertSubCalendarAccessInTx(tx, row.sub_calendar_id, {
        requireWritable: false,
      });
      const projectedLatest = projectGoogleItemForCalendarRole(latest, currentRole);
      if (!projectedLatest) {
        throw new WritebackError(
          403,
          "CALENDAR_ACCESS_REVOKED",
          "Calendar access was revoked while resolving conflict",
        );
      }
      return upsertNormalizedGoogleEvent(tx, {
        accountId: row.account_id,
        accountEmail: row.account_email,
        subCalendarId: row.sub_calendar_id,
        calendarTimeZone: row.calendar_time_zone,
        item: projectedLatest,
      });
    });
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event was modified on Google Calendar; refresh and retry",
      { currentEvent: refreshed },
    );
  } catch (err) {
    if (err instanceof WritebackError) {
      throw err;
    }
    if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
      await db.withTransaction(async (tx) => {
        await acquireGlobalSeqLock(tx);
        await tombstoneEvent(tx, row.sub_calendar_id, row.google_event_id);
      });
      throw new WritebackError(
        409,
        "ETAG_CONFLICT",
        "Event was deleted on Google Calendar since it was loaded",
      );
    }
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event conflicted with a newer version on Google Calendar",
      { currentEvent: mapEventRow(row) },
    );
  }
}

function mapGoogleWriteError(err: unknown): WritebackError {
  if (err instanceof WritebackError) return err;
  if (err instanceof GoogleApiError) {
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
    err instanceof Error ? err.message : "Google Calendar write failed",
  );
}

export async function createCalendarEvent(
  db: DbClient,
  request: CreateEventRequest,
  options: WritebackOptions = {},
): Promise<{ event: CalendarEventRecord; replayed: boolean }> {
  const target = await resolveTargetCalendarForCreate(
    db,
    request.accountId,
    request.subCalendarId,
  );
  const startWatermark = await getCommittedWatermark(db);
  const timeZone = request.timeZone || target.time_zone || "UTC";
  const isAllDay = Boolean(request.isAllDay);
  const timing = buildGoogleTimingFields({
    startIso: request.startIso,
    endIso: request.endIso,
    isAllDay,
    timeZone,
  });
  const attendeeEmails = normalizeEmailList(request.attendeeEmails);
  const video = resolveCreateVideoCall(request);
  const idempotencyKey = options.idempotencyKey?.trim() || null;
  const reqFingerprint = computeCreateFingerprint(request, timeZone);
  const deterministicId = idempotencyKey
    ? deriveDeterministicGoogleEventId(
        `${request.accountId}:${target.google_calendar_id}`,
        idempotencyKey,
      )
    : undefined;

  const trimmedLocation = request.location?.trim() || null;
  const effectiveCreateLocation =
    video.mode === "custom_url" && video.customUrl && !trimmedLocation
      ? video.customUrl
      : trimmedLocation;
  const effectiveCreateDescription =
    video.mode === "custom_url" &&
    video.customUrl &&
    trimmedLocation &&
    trimmedLocation !== video.customUrl
      ? appendVideoCallLineToDescription(request.description, video.customUrl)
      : request.description;

  const meetRequestId = idempotencyKey || randomUUID();
  const baseInsertPayload: GoogleEventWritePayload = {
    ...(deterministicId ? { id: deterministicId } : {}),
    summary: request.title.trim(),
    ...timing,
    ...(effectiveCreateLocation ? { location: effectiveCreateLocation } : {}),
    ...(effectiveCreateDescription !== undefined
      ? { description: effectiveCreateDescription }
      : {}),
    ...(attendeeEmails !== undefined
      ? { attendees: buildAttendeesFromEmails(attendeeEmails) }
      : {}),
    ...(video.mode === "custom_url" && video.customUrl
      ? {
          extendedProperties: {
            shared: {
              [DAVECAL_CONFERENCE_URL_PROP]: video.customUrl,
            },
          },
        }
      : {}),
    ...(video.mode === "google_meet"
      ? {
          conferenceData: {
            createRequest: {
              requestId: meetRequestId,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          },
        }
      : {}),
  };
  const initialCreateContentHash =
    computeSplitComparableContentHash(baseInsertPayload);
  const initialCreateConfIdentity =
    resolveComparableConferenceIdentity(baseInsertPayload);
  const insertPayload: GoogleEventWritePayload = {
    ...baseInsertPayload,
    extendedProperties: {
      private: {
        davecalReqHash: reqFingerprint,
        davecalCreateContentHash: initialCreateContentHash,
        davecalCreateConfIdentity: initialCreateConfIdentity,
      },
      ...(baseInsertPayload.extendedProperties?.shared
        ? { shared: baseInsertPayload.extendedProperties.shared }
        : {}),
    },
  };

  let replayed = false;
  let savedGoogleItem: GoogleEventWithRecurrence;

  try {
    savedGoogleItem = await withAccountGoogleToken(
      {
        db,
        accountId: request.accountId,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      async (accessToken, fetchFn) => {
        try {
          return await insertGoogleEvent(accessToken, target.google_calendar_id, insertPayload, {
            conferenceDataVersion: video.mode === "google_meet" ? 1 : 0,
            fetchFn,
          });
        } catch (err) {
          if (deterministicId && err instanceof GoogleApiError && err.status === 409) {
            replayed = true;
            const existing = await fetchGoogleEventById(
              accessToken,
              target.google_calendar_id,
              deterministicId,
              fetchFn,
            );
            const priorFingerprint = existing.extendedProperties?.private?.davecalReqHash;
            // Exact unchanged replay: preserve any external Google edits without overwriting them.
            if (priorFingerprint === reqFingerprint) {
              return existing;
            }

            // Revised draft retry: verify the event on Google was not modified externally since creation.
            const storedCreateContentHash =
              existing.extendedProperties?.private?.davecalCreateContentHash;
            const storedCreateConfIdentity =
              existing.extendedProperties?.private?.davecalCreateConfIdentity;
            const liveCreateContentHash =
              computeSplitComparableContentHash(existing);
            if (
              !priorFingerprint ||
              (storedCreateContentHash &&
                storedCreateContentHash !== liveCreateContentHash) ||
              !isConferenceIdentityCompatibleWithStored({
                storedIdentity: storedCreateConfIdentity,
                liveItem: existing,
                expectedMeetRequestId: meetRequestId,
              })
            ) {
              throw new WritebackError(
                409,
                "ETAG_CONFLICT",
                "Event was modified on Google Calendar before retry; refresh and retry",
              );
            }

            // User deliberately edited draft fields before retrying: apply full updated payload,
            // including explicit attendee removals (attendees: []) and video call transitions.
            const existingHasNativeMeet = Boolean(
              existing.conferenceData || existing.hangoutLink,
            );
            const wantMeet = video.mode === "google_meet";
            const retryMeetReqId = `${idempotencyKey ?? deterministicId}-meet`;
            const patchConference =
              wantMeet && !existingHasNativeMeet
                ? {
                    createRequest: {
                      requestId: retryMeetReqId,
                      conferenceSolutionKey: { type: "hangoutsMeet" as const },
                    },
                  }
                : !wantMeet && existingHasNativeMeet
                  ? null
                  : undefined;

            const candidateTiming = buildGoogleTimingFields({
              startIso: request.startIso,
              endIso: request.endIso,
              isAllDay,
              timeZone,
              clearOpposite: true,
            });
            const candidateAttendees = buildAttendeesFromEmails(attendeeEmails ?? []);
            const candidateSharedProps = {
              ...(existing.extendedProperties?.shared ?? {}),
              [DAVECAL_CONFERENCE_URL_PROP]:
                video.mode === "custom_url" && video.customUrl ? video.customUrl : "",
            };
            const projectedRetryState = {
              summary: request.title.trim(),
              ...candidateTiming,
              location: effectiveCreateLocation,
              description: effectiveCreateDescription ?? null,
              attendees: candidateAttendees,
              conferenceData:
                patchConference === null
                  ? undefined
                  : (patchConference ?? existing.conferenceData),
              hangoutLink:
                patchConference === null ? undefined : existing.hangoutLink,
              extendedProperties: { shared: candidateSharedProps },
            };
            const nextCreateContentHash =
              computeSplitComparableContentHash(projectedRetryState);
            const nextCreateConfIdentity =
              resolveComparableConferenceIdentity(projectedRetryState);

            const patchPayload: GoogleEventWritePayload = {
              summary: request.title.trim(),
              ...candidateTiming,
              location: effectiveCreateLocation,
              description: effectiveCreateDescription ?? null,
              attendees: candidateAttendees,
              extendedProperties: {
                private: {
                  ...(existing.extendedProperties?.private ?? {}),
                  davecalReqHash: reqFingerprint,
                  davecalCreateContentHash: nextCreateContentHash,
                  davecalCreateConfIdentity: nextCreateConfIdentity,
                },
                shared: candidateSharedProps,
              },
              ...(patchConference !== undefined ? { conferenceData: patchConference } : {}),
            };
            return await patchGoogleEvent(
              accessToken,
              target.google_calendar_id,
              deterministicId,
              patchPayload,
              {
                ifMatch: existing.etag,
                conferenceDataVersion: patchConference !== undefined ? 1 : 0,
                fetchFn,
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

  const { record: event, itemToMirror } = await upsertEventWithConcurrencyGuard(
    db,
    {
      accountId: request.accountId,
      accountEmail: target.account_email,
      subCalendarId: target.sub_calendar_id,
      googleCalendarId: target.google_calendar_id,
      calendarTimeZone: target.time_zone,
    },
    savedGoogleItem,
    startWatermark.cursor,
    options,
  );

  if (itemToMirror) {
    await mirrorUpsertsAcrossSameGoogleCalendar(
      db,
      target.google_calendar_id,
      target.sub_calendar_id,
      [itemToMirror],
    );
  }

  return { event, replayed };
}

function buildUpdatePayloadFromRequest(
  request: UpdateEventRequest,
  row: JoinedEventContextRow,
  idempotencyKey?: string | null,
): { payload: GoogleEventWritePayload; conferenceDataVersion: 0 | 1 } {
  const effectiveIsAllDay =
    request.isAllDay !== undefined ? request.isAllDay : Boolean(row.is_all_day);
  const timeZone = row.time_zone || row.calendar_time_zone || "UTC";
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
    const existing = mapEventRow(row).attendees;
    payload.attendees = buildAttendeesFromEmails(normalized, existing, row.organizer_email);
  }
  if (request.startIso !== undefined || request.endIso !== undefined || request.isAllDay !== undefined) {
    const startIso = request.startIso ?? row.start_iso;
    const endIso = request.endIso ?? row.end_iso;
    const timing = buildGoogleTimingFields({
      startIso,
      endIso,
      isAllDay: effectiveIsAllDay,
      timeZone,
      clearOpposite: request.isAllDay !== undefined && request.isAllDay !== Boolean(row.is_all_day),
    });
    payload.start = timing.start;
    payload.end = timing.end;
  }

  if (request.videoCallMode !== undefined) {
    const priorUrl = row.conference_url?.trim() || null;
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
      const meetReqSeed = idempotencyKey?.trim() || `${row.google_event_id}-${randomUUID().slice(0, 8)}`;
      payload.conferenceData = {
        createRequest: {
          requestId: `${meetReqSeed}-meet`,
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
      if (!customUrl || customUrl.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
        throw new WritebackError(
          400,
          "INVALID_CONFERENCE_URL",
          "Enter a valid https:// video call link (up to 1,024 characters)",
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

      if (!currentLocation || (priorUrl && currentLocation === priorUrl && request.location === undefined)) {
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
    if (conf.createRequest) {
      return conf;
    }
    if (conf.conferenceSolution?.key?.type === "hangoutsMeet" || conf.entryPoints?.length) {
      // Preserve entry points / conference metadata or create a fresh Meet link if needed.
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

function toSafeCreateFromMasterAndPatch(
  master: GoogleEventWithRecurrence,
  instance: GoogleEventWithRecurrence | null,
  request: UpdateEventRequest,
  row: JoinedEventContextRow,
  splitRecurrence: string[],
  splitSeriesId: string,
): GoogleEventWritePayload {
  const effectiveIsAllDay =
    request.isAllDay !== undefined ? request.isAllDay : Boolean(row.is_all_day);
  const timeZone =
    row.time_zone ||
    instance?.start?.timeZone ||
    master.start?.timeZone ||
    row.calendar_time_zone ||
    "UTC";
  const startIso = request.startIso ?? row.start_iso;
  const endIso = request.endIso ?? row.end_iso;
  const timing = buildGoogleTimingFields({
    startIso,
    endIso,
    isAllDay: effectiveIsAllDay,
    timeZone,
  });

  const existingAttendees = mapEventRow(row).attendees;
  const attendees =
    request.attendeeEmails !== undefined
      ? buildAttendeesFromEmails(
          normalizeEmailList(request.attendeeEmails) ?? [],
          existingAttendees,
          row.organizer_email,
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
    row.conference_url?.trim() ||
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
  let splitExtendedProperties = instance?.extendedProperties ?? master.extendedProperties;

  if (request.videoCallMode === "none") {
    conferenceData = undefined;
    if (priorConferenceUrl && resolvedLocation === priorConferenceUrl && request.location === undefined) {
      resolvedLocation = null;
    }
    if (priorConferenceUrl) {
      resolvedDescription =
        stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl) ?? undefined;
    }
    splitExtendedProperties = {
      ...(splitExtendedProperties ?? {}),
      shared: {
        ...(splitExtendedProperties?.shared ?? {}),
        [DAVECAL_CONFERENCE_URL_PROP]: "",
      },
    };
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
    if (
      priorConferenceUrl &&
      !priorConferenceUrl.toLowerCase().includes("meet.google.com")
    ) {
      if (resolvedLocation === priorConferenceUrl && request.location === undefined) {
        resolvedLocation = null;
      }
      resolvedDescription =
        stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl) ?? undefined;
    }
    splitExtendedProperties = {
      ...(splitExtendedProperties ?? {}),
      shared: {
        ...(splitExtendedProperties?.shared ?? {}),
        [DAVECAL_CONFERENCE_URL_PROP]: "",
      },
    };
  } else if (request.videoCallMode === "custom_url") {
    const customUrl = normalizeCustomConferenceUrl(request.customConferenceUrl);
    if (!customUrl || customUrl.length > MAX_GOOGLE_EXTENDED_PROP_VALUE_LENGTH) {
      throw new WritebackError(
        400,
        "INVALID_CONFERENCE_URL",
        "Enter a valid https:// video call link (up to 1,024 characters)",
      );
    }
    conferenceData = undefined;
    const stripped =
      priorConferenceUrl && priorConferenceUrl !== customUrl
        ? stripPriorConferenceUrlFromDescription(resolvedDescription, priorConferenceUrl)
        : resolvedDescription;
    if (
      !resolvedLocation ||
      (priorConferenceUrl && resolvedLocation === priorConferenceUrl && request.location === undefined)
    ) {
      resolvedLocation = customUrl;
      resolvedDescription = stripped ?? undefined;
    } else if (resolvedLocation !== customUrl) {
      resolvedDescription = appendVideoCallLineToDescription(stripped, customUrl);
    } else {
      resolvedDescription = stripped ?? undefined;
    }
    splitExtendedProperties = {
      ...(splitExtendedProperties ?? {}),
      shared: {
        ...(splitExtendedProperties?.shared ?? {}),
        [DAVECAL_CONFERENCE_URL_PROP]: customUrl,
      },
    };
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
    ...(splitExtendedProperties !== undefined ? { extendedProperties: splitExtendedProperties } : {}),
    ...(conferenceData !== undefined ? { conferenceData } : {}),
    ...timing,
    ...(attendees ? { attendees } : {}),
    recurrence: splitRecurrence,
  };
}

function classifyAffectedLocalRowsByOriginalStart(params: {
  localRows: Array<{
    id: string;
    google_event_id: string;
    window_start_at: string | Date | null;
  }>;
  targetRowId: string;
  originalStartBoundaryMs: number;
  instancesBeforeSplit: GoogleEventWithRecurrence[];
  calendarTimeZone: string;
}): string[] {
  const originalStartByGoogleId = new Map<string, number>();
  for (const inst of params.instancesBeforeSplit) {
    if (!inst.id) continue;
    const ms = getGoogleDateComparableMs(
      inst.originalStartTime ?? inst.start,
      params.calendarTimeZone,
    );
    originalStartByGoogleId.set(inst.id, ms);
  }

  const toTombstone: string[] = [];
  for (const local of params.localRows) {
    if (local.id === params.targetRowId) {
      toTombstone.push(local.id);
      continue;
    }
    const instMs =
      originalStartByGoogleId.get(local.google_event_id) ??
      parseOriginalStartMsFromGoogleInstanceId(local.google_event_id, params.calendarTimeZone) ??
      (local.window_start_at ? new Date(local.window_start_at).getTime() : 0);
    if (instMs >= params.originalStartBoundaryMs) {
      toTombstone.push(local.id);
    }
  }
  return toTombstone;
}

async function fetchVerifiedWindowOccurrences(
  accessToken: string,
  googleCalendarId: string,
  seriesId: string,
  now: Date,
  fetchFn: typeof fetch,
): Promise<GoogleEventWithRecurrence[]> {
  const { timeMin, timeMax } = computeSyncWindow(now);
  let expanded: GoogleEventWithRecurrence[];
  try {
    expanded = await listGoogleEventInstances(
      accessToken,
      googleCalendarId,
      seriesId,
      { timeMin, timeMax, showDeleted: false },
      fetchFn,
    );
  } catch (err) {
    throw new WritebackError(
      502,
      "SPLIT_EXPAND_FAILED",
      err instanceof Error ? err.message : "Failed to expand split recurring occurrences",
    );
  }
  const occurrences = expanded.filter(
    (inst) => inst.id && inst.id !== seriesId && inst.status !== "cancelled",
  );
  if (occurrences.length === 0) {
    throw new WritebackError(
      502,
      "SPLIT_EXPAND_FAILED",
      "Recurring series expansion returned no concrete occurrence records",
    );
  }
  return occurrences;
}

export async function updateCalendarEvent(
  db: DbClient,
  eventId: string,
  request: UpdateEventRequest,
  options: WritebackOptions = {},
): Promise<{
  event: CalendarEventRecord;
  updatedEvents: CalendarEventRecord[];
  deletedEventIds?: string[];
  deletedChangeSeq?: string;
}> {
  const startWatermark = await getCommittedWatermark(db);
  const now = options.now ?? new Date();
  const hasIdempotencyKey = Boolean(options.idempotencyKey?.trim());
  const row = await loadEventContext(db, eventId, {
    allowDeleted: request.scope === "following" && hasIdempotencyKey,
  });
  assertWritableContext(row);

  if (row.deleted_at === null && options.expectedEtag && row.etag && options.expectedEtag !== row.etag) {
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event was modified since you loaded it; refresh and retry",
      { currentEvent: mapEventRow(row) },
    );
  }
  const ifMatch = options.expectedEtag ?? row.etag ?? undefined;

  if (request.scope !== "following" || !row.recurring_event_id) {
    if (row.deleted_at !== null) {
      throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found`);
    }
    const duplicateSiblings = options.disableFuzzyDuplicatePropagation
      ? []
      : await findWritableDuplicateAppointments(db, row);
    const { payload: patchPayload, conferenceDataVersion } = buildUpdatePayloadFromRequest(
      request,
      row,
      options.idempotencyKey,
    );
    let updatedItem: GoogleEventWithRecurrence;
    try {
      updatedItem = await withAccountGoogleToken(
        {
          db,
          accountId: row.account_id,
          fetchFn: options.fetchFn,
          envelopeKey: options.envelopeKey,
          clientId: options.clientId,
          clientSecret: options.clientSecret,
        },
        (accessToken, fetchFn) =>
          patchGoogleEvent(accessToken, row.google_calendar_id, row.google_event_id, patchPayload, {
            ifMatch,
            conferenceDataVersion,
            fetchFn,
          }),
      );
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
        return handleGooglePreconditionConflict(db, row, options);
      }
      throw mapGoogleWriteError(err);
    }

    const { record: saved, itemToMirror } = await upsertEventWithConcurrencyGuard(
      db,
      {
        accountId: row.account_id,
        accountEmail: row.account_email,
        subCalendarId: row.sub_calendar_id,
        googleCalendarId: row.google_calendar_id,
        calendarTimeZone: row.calendar_time_zone,
      },
      updatedItem,
      startWatermark.cursor,
      options,
    );

    const sameCalendarMirrors = itemToMirror
      ? await mirrorUpsertsAcrossSameGoogleCalendar(
          db,
          row.google_calendar_id,
          row.sub_calendar_id,
          [itemToMirror],
        )
      : [];
    const organizerICalMirrors = itemToMirror
      ? await propagateOrganizerICalUidUpdate(db, row, itemToMirror)
      : [];

    const duplicateUpdated: CalendarEventRecord[] = [];
    for (const dup of duplicateSiblings) {
      try {
        const { payload: dupPayload, conferenceDataVersion: dupConfVer } =
          buildUpdatePayloadFromRequest(
            { ...request, scope: "single" },
            dup,
            options.idempotencyKey ? `${options.idempotencyKey}-${dup.id}` : undefined,
          );
        const dupGoogleItem = await withAccountGoogleToken(
          {
            db,
            accountId: dup.account_id,
            fetchFn: options.fetchFn,
            envelopeKey: options.envelopeKey,
            clientId: options.clientId,
            clientSecret: options.clientSecret,
          },
          (accessToken, fetchFn) =>
            patchGoogleEvent(accessToken, dup.google_calendar_id, dup.google_event_id, dupPayload, {
              ifMatch: dup.etag ?? undefined,
              conferenceDataVersion: dupConfVer,
              fetchFn,
            }),
        );
        const { record: dupSaved, itemToMirror: dupItemToMirror } =
          await upsertEventWithConcurrencyGuard(
            db,
            {
              accountId: dup.account_id,
              accountEmail: dup.account_email,
              subCalendarId: dup.sub_calendar_id,
              googleCalendarId: dup.google_calendar_id,
              calendarTimeZone: dup.calendar_time_zone,
            },
            dupGoogleItem,
            startWatermark.cursor,
            options,
          );
        duplicateUpdated.push(dupSaved);
        if (dupItemToMirror) {
          const dupMirrors = await mirrorUpsertsAcrossSameGoogleCalendar(
            db,
            dup.google_calendar_id,
            dup.sub_calendar_id,
            [dupItemToMirror],
          );
          duplicateUpdated.push(...dupMirrors);
        }
      } catch {
        // Best-effort secondary calendar duplicate propagation: never fail the primary edit.
      }
    }

    return {
      event: saved,
      updatedEvents: [saved, ...sameCalendarMirrors, ...organizerICalMirrors, ...duplicateUpdated],
    };
  }

  // Recurring "This and following" series split
  const splitKey = options.idempotencyKey?.trim() || `${row.google_event_id}:following`;
  const splitSeriesId = deriveDeterministicGoogleEventId(
    `${row.account_id}:${row.google_calendar_id}:${row.recurring_event_id}:split`,
    splitKey,
  );

  const tz = row.time_zone || row.calendar_time_zone || "UTC";
  const splitReqFingerprint = computeSplitRequestFingerprint(eventId, request, tz);
  let originalStartBoundaryMs =
    parseOriginalStartMsFromGoogleInstanceId(row.google_event_id, tz) ??
    (row.is_all_day
      ? Date.parse(zonedDateMidnightToUtcIso(row.start_iso.slice(0, 10), tz))
      : Date.parse(row.start_iso));
  let instancesBeforeSplit: GoogleEventWithRecurrence[] = [];
  let createdOrRecoveredSeries: GoogleEventWithRecurrence | null = null;
  let splitOccurrences: GoogleEventWithRecurrence[] = [];

  try {
    await withAccountGoogleToken(
      {
        db,
        accountId: row.account_id,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      async (accessToken, fetchFn) => {
        const recoverOrPatchExistingSplitSeries = async (
          existingSplit: GoogleEventWithRecurrence,
        ): Promise<GoogleEventWithRecurrence> => {
          const storedReqHash =
            existingSplit.extendedProperties?.private?.davecalSplitReqHash;
          if (storedReqHash && storedReqHash === splitReqFingerprint) {
            return existingSplit;
          }
          const storedContentHash =
            existingSplit.extendedProperties?.private?.davecalSplitContentHash;
          const storedConfIdentity =
            existingSplit.extendedProperties?.private?.davecalSplitConfIdentity;
          const liveContentHash = computeSplitComparableContentHash(existingSplit);
          if (
            (storedContentHash && storedContentHash !== liveContentHash) ||
            !isConferenceIdentityCompatibleWithStored({
              storedIdentity: storedConfIdentity,
              liveItem: existingSplit,
              expectedMeetRequestId: `${splitSeriesId}-meet`,
            })
          ) {
            throw new WritebackError(
              409,
              "ETAG_CONFLICT",
              "Split recurring series was modified on Google Calendar; refresh and retry",
            );
          }
          const prePatch = buildUpdatePayloadFromRequest(
            request,
            row,
            options.idempotencyKey,
          );
          const projectedNext = {
            summary: prePatch.payload.summary ?? existingSplit.summary,
            location:
              prePatch.payload.location !== undefined
                ? prePatch.payload.location
                : existingSplit.location,
            description:
              prePatch.payload.description !== undefined
                ? prePatch.payload.description
                : existingSplit.description,
            start: prePatch.payload.start ?? existingSplit.start,
            end: prePatch.payload.end ?? existingSplit.end,
            attendees: prePatch.payload.attendees ?? existingSplit.attendees,
            conferenceData:
              prePatch.payload.conferenceData === null
                ? undefined
                : (prePatch.payload.conferenceData ?? existingSplit.conferenceData),
            hangoutLink:
              prePatch.payload.conferenceData === null
                ? undefined
                : existingSplit.hangoutLink,
            extendedProperties: {
              shared: {
                ...(existingSplit.extendedProperties?.shared ?? {}),
                ...(prePatch.payload.extendedProperties?.shared ?? {}),
              },
            },
          };
          const nextContentHash = computeSplitComparableContentHash(projectedNext);
          const nextConfIdentity = resolveComparableConferenceIdentity(projectedNext);
          const patchPayloadWithHashes: GoogleEventWritePayload = {
            ...prePatch.payload,
            extendedProperties: {
              private: {
                ...(existingSplit.extendedProperties?.private ?? {}),
                ...(prePatch.payload.extendedProperties?.private ?? {}),
                davecalSplitReqHash: splitReqFingerprint,
                davecalSplitContentHash: nextContentHash,
                davecalSplitConfIdentity: nextConfIdentity,
              },
              ...(existingSplit.extendedProperties?.shared ||
              prePatch.payload.extendedProperties?.shared
                ? {
                    shared: {
                      ...(existingSplit.extendedProperties?.shared ?? {}),
                      ...(prePatch.payload.extendedProperties?.shared ?? {}),
                    },
                  }
                : {}),
            },
          };
          return patchGoogleEvent(
            accessToken,
            row.google_calendar_id,
            splitSeriesId,
            patchPayloadWithHashes,
            {
              ifMatch: existingSplit.etag,
              conferenceDataVersion: prePatch.conferenceDataVersion,
              fetchFn,
            },
          );
        };

        // Check deterministic split series FIRST so recovery succeeds even if Google removed the old occurrence.
        let preExistingSplit: GoogleEventWithRecurrence | null = null;
        try {
          preExistingSplit = await fetchGoogleEventById(
            accessToken,
            row.google_calendar_id,
            splitSeriesId,
            fetchFn,
          );
        } catch (err) {
          if (!(err instanceof GoogleApiError && (err.status === 404 || err.status === 410))) {
            throw err;
          }
        }

        const masterId = row.recurring_event_id!;
        const { timeMin, timeMax } = computeSyncWindow(now);
        const isRecoveringExistingSplit = Boolean(
          preExistingSplit && preExistingSplit.status !== "cancelled",
        );

        if (isRecoveringExistingSplit) {
          try {
            instancesBeforeSplit = await listGoogleEventInstances(
              accessToken,
              row.google_calendar_id,
              masterId,
              { timeMin, timeMax, showDeleted: true },
              fetchFn,
            );
          } catch {
            instancesBeforeSplit = [];
          }
          createdOrRecoveredSeries = await recoverOrPatchExistingSplitSeries(
            preExistingSplit!,
          );
          splitOccurrences = await fetchVerifiedWindowOccurrences(
            accessToken,
            row.google_calendar_id,
            splitSeriesId,
            now,
            fetchFn,
          );
          return;
        }

        instancesBeforeSplit = await listGoogleEventInstances(
          accessToken,
          row.google_calendar_id,
          masterId,
          { timeMin, timeMax, showDeleted: true },
          fetchFn,
        );

        if (row.deleted_at !== null) {
          throw new WritebackError(404, "EVENT_NOT_FOUND", `Event ${eventId} not found`);
        }

        const instance = await fetchGoogleEventById(
          accessToken,
          row.google_calendar_id,
          row.google_event_id,
          fetchFn,
        );
        // Verify selected occurrence has not moved forward since the version the user saw.
        if (ifMatch && instance.etag && instance.etag !== ifMatch) {
          throw new GoogleApiError(412, "Precondition Failed");
        }

        const resolvedMasterId = instance.recurringEventId ?? masterId;
        const master = await fetchGoogleEventById(
          accessToken,
          row.google_calendar_id,
          resolvedMasterId,
          fetchFn,
        );

        const originalStart: GoogleDateField =
          instance.originalStartTime ?? instance.start ?? { dateTime: row.start_iso };
        originalStartBoundaryMs = getGoogleDateComparableMs(originalStart, tz);
        const masterStartMs = getGoogleDateComparableMs(master.start, tz);

        if (originalStartBoundaryMs <= masterStartMs || !master.recurrence?.length) {
          const directPatch = buildUpdatePayloadFromRequest(request, row, options.idempotencyKey);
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
                throw new WritebackError(400, "UNSUPPORTED_RECURRENCE_DAY_SHIFT", err.message);
              }
              throw err;
            }
          }
          createdOrRecoveredSeries = await patchGoogleEvent(
            accessToken,
            row.google_calendar_id,
            resolvedMasterId,
            directPatch.payload,
            {
              ifMatch: master.etag,
              conferenceDataVersion: directPatch.conferenceDataVersion,
              fetchFn,
            },
          );
          splitOccurrences = await fetchVerifiedWindowOccurrences(
            accessToken,
            row.google_calendar_id,
            resolvedMasterId,
            now,
            fetchFn,
          );
          return;
        }

        let priorCount: number | undefined;
        const masterCount = parseRruleCount(master.recurrence);
        if (masterCount !== null) {
          const scheduledSlots = countScheduledRruleSlotsBefore({
            masterStart: master.start!,
            masterRecurrence: master.recurrence ?? [],
            boundaryMs: originalStartBoundaryMs,
            calendarTimeZone: tz,
          });
          if (scheduledSlots === null || scheduledSlots >= masterCount) {
            throw new WritebackError(
              400,
              "UNSUPPORTED_RECURRENCE_SPLIT",
              "Finite COUNT recurring rule cannot be split safely at this occurrence.",
            );
          }
          priorCount = scheduledSlots;
        }

        // Preserve future cancelled single-deleted instances as EXDATEs so splitting never resurrects them.
        const activeOrigMsSet = new Set<number>();
        for (const inst of instancesBeforeSplit) {
          if (inst.status !== "cancelled") {
            activeOrigMsSet.add(
              getGoogleDateComparableMs(inst.originalStartTime ?? inst.start, tz),
            );
          }
        }
        const synthesizedCancelledExdates: string[] = [];
        for (const inst of instancesBeforeSplit) {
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
          synthesizedCancelledExdates.length > 0 && master.recurrence
            ? [...master.recurrence, ...synthesizedCancelledExdates]
            : master.recurrence;

        const previewSplitPayload = toSafeCreateFromMasterAndPatch(
          master,
          instance,
          request,
          row,
          master.recurrence ?? [],
          splitSeriesId,
        );
        let masterRecurrence: string[];
        let splitRecurrence: string[];
        try {
          const splitRes = buildSplitRecurrenceRules({
            masterRecurrence: masterRecurrenceWithCancelled ?? [],
            originalStart,
            newStart: previewSplitPayload.start,
            priorOccurrenceCount: priorCount,
            calendarTimeZone: tz,
          });
          masterRecurrence = splitRes.masterRecurrence;
          splitRecurrence = splitRes.splitRecurrence;
        } catch (err) {
          if (err instanceof UnsupportedRecurrenceDayShiftError) {
            throw new WritebackError(400, "UNSUPPORTED_RECURRENCE_DAY_SHIFT", err.message);
          }
          throw err;
        }

        const initialSplitContentHash =
          computeSplitComparableContentHash(previewSplitPayload);
        const initialSplitConfIdentity =
          resolveComparableConferenceIdentity(previewSplitPayload);
        const newSeriesPayload: GoogleEventWritePayload = {
          ...previewSplitPayload,
          recurrence: splitRecurrence,
          extendedProperties: {
            private: {
              ...(previewSplitPayload.extendedProperties?.private ?? {}),
              davecalSplitReqHash: splitReqFingerprint,
              davecalSplitContentHash: initialSplitContentHash,
              davecalSplitConfIdentity: initialSplitConfIdentity,
            },
            ...(previewSplitPayload.extendedProperties?.shared
              ? { shared: { ...previewSplitPayload.extendedProperties.shared } }
              : {}),
          },
        };

        // 1) Truncate master recurrence rule up to originalStart - 1
        const truncatedMaster = await patchGoogleEvent(
          accessToken,
          row.google_calendar_id,
          resolvedMasterId,
          { recurrence: masterRecurrence },
          { ifMatch: master.etag, fetchFn },
        );

        // 2) Insert new series for this & following occurrences
        try {
          createdOrRecoveredSeries = await insertGoogleEvent(
            accessToken,
            row.google_calendar_id,
            newSeriesPayload,
            {
              conferenceDataVersion: newSeriesPayload.conferenceData ? 1 : 0,
              fetchFn,
            },
          );
        } catch (insertErr) {
          if (insertErr instanceof GoogleApiError && insertErr.status === 409) {
            const existingSplit = await fetchGoogleEventById(
              accessToken,
              row.google_calendar_id,
              splitSeriesId,
              fetchFn,
            );
            createdOrRecoveredSeries = await recoverOrPatchExistingSplitSeries(
              existingSplit,
            );
          } else {
            // Probe Google before deciding whether to restore the truncated master.
            let confirmedMissing = false;
            let recoveredAfterLostReply: GoogleEventWithRecurrence | null = null;
            try {
              recoveredAfterLostReply = await fetchGoogleEventById(
                accessToken,
                row.google_calendar_id,
                splitSeriesId,
                fetchFn,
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
              createdOrRecoveredSeries = await recoverOrPatchExistingSplitSeries(
                recoveredAfterLostReply,
              );
            } else if (confirmedMissing) {
              let masterRestored = false;
              try {
                await patchGoogleEvent(
                  accessToken,
                  row.google_calendar_id,
                  resolvedMasterId,
                  { recurrence: master.recurrence },
                  { ifMatch: truncatedMaster.etag, fetchFn },
                );
                masterRestored = true;
              } catch {
                masterRestored = false;
              }
              throw new WritebackError(
                502,
                "SPLIT_INSERT_FAILED",
                insertErr instanceof Error
                  ? insertErr.message
                  : "Failed to create split recurring series",
                { masterRestored },
              );
            } else {
              throw new WritebackError(
                502,
                "SPLIT_RECOVERY_UNCERTAIN",
                insertErr instanceof Error
                  ? insertErr.message
                  : "Split insert failed and confirmation lookup did not complete",
                { masterRestored: false },
              );
            }
          }
        }

        splitOccurrences = await fetchVerifiedWindowOccurrences(
          accessToken,
          row.google_calendar_id,
          createdOrRecoveredSeries.id,
          now,
          fetchFn,
        );
      },
    );
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
      return handleGooglePreconditionConflict(db, row, options);
    }
    throw mapGoogleWriteError(err);
  }

  const savedEvents = await db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const liveRole = await assertSubCalendarAccessInTx(tx, row.sub_calendar_id, {
      requireWritable: true,
    });

    const activeLocalSeries = await tx.query<{
      id: string;
      google_event_id: string;
      window_start_at: string | Date | null;
    }>(
      `SELECT id, google_event_id, window_start_at
       FROM events
       WHERE sub_calendar_id = $1
         AND (recurring_event_id = $2 OR id = $3)
         AND deleted_at IS NULL`,
      [row.sub_calendar_id, row.recurring_event_id, row.id],
    );

    const tombstoneIds = classifyAffectedLocalRowsByOriginalStart({
      localRows: activeLocalSeries.rows,
      targetRowId: row.id,
      originalStartBoundaryMs,
      instancesBeforeSplit,
      calendarTimeZone: tz,
    });

    const tombstonedRowIds: string[] = [];
    if (tombstoneIds.length > 0) {
      const tombstoneIdSet = new Set(tombstoneIds);
      const tombstonedGoogleIds = activeLocalSeries.rows
        .filter((r) => tombstoneIdSet.has(r.id))
        .map((r) => r.google_event_id);
      const tombRes = await tx.query<{ id: string }>(
        `UPDATE events
         SET status = 'cancelled',
             deleted_at = COALESCE(deleted_at, NOW()),
             change_seq = nextval('global_change_seq'),
             updated_at = NOW()
         WHERE id = ANY($1::text[])
           AND deleted_at IS NULL
         RETURNING id`,
        [tombstoneIds],
      );
      for (const r of tombRes.rows) {
        tombstonedRowIds.push(r.id);
      }
      const mirroredTombstoned = await mirrorTombstonesAcrossSameGoogleCalendarInTx(
        tx,
        row.google_calendar_id,
        row.sub_calendar_id,
        tombstonedGoogleIds,
      );
      tombstonedRowIds.push(...mirroredTombstoned);
    }

    const normalizedSplitItems: GoogleEventWithRecurrence[] = [];
    const batchInputs: NormalizedGoogleEventWriteInput[] = [];
    for (const occ of splitOccurrences) {
      const itemWithSeries: GoogleEventWithRecurrence = {
        ...occ,
        recurringEventId: occ.recurringEventId ?? createdOrRecoveredSeries!.id,
      };
      normalizedSplitItems.push(itemWithSeries);
      const projectedOcc = projectGoogleItemForCalendarRole(itemWithSeries, liveRole, {
        stripSelf: false,
      });
      if (!projectedOcc) continue;
      batchInputs.push({
        accountId: row.account_id,
        accountEmail: row.account_email,
        subCalendarId: row.sub_calendar_id,
        calendarTimeZone: row.calendar_time_zone,
        item: projectedOcc,
      });
    }
    const upserted = await upsertNormalizedGoogleEventsBatch(tx, batchInputs, {
      returnRecords: true,
    });
    const watermark = await getCommittedWatermark(tx);
    return {
      upserted,
      normalizedSplitItems,
      tombstonedRowIds,
      deletedChangeSeq: watermark.cursor,
    };
  });

  const mirroredSplitEvents = await mirrorUpsertsAcrossSameGoogleCalendar(
    db,
    row.google_calendar_id,
    row.sub_calendar_id,
    savedEvents.normalizedSplitItems,
  );
  const allUpdatedEvents = [...savedEvents.upserted, ...mirroredSplitEvents];
  const liveUpdatedIds = new Set(allUpdatedEvents.map((ev) => ev.id));
  const deletedEventIds = Array.from(
    new Set(savedEvents.tombstonedRowIds.filter((id) => !liveUpdatedIds.has(id))),
  );

  return {
    event: savedEvents.upserted[0],
    updatedEvents: allUpdatedEvents,
    deletedEventIds,
    deletedChangeSeq: savedEvents.deletedChangeSeq,
  };
}

export async function deleteCalendarEvent(
  db: DbClient,
  eventId: string,
  options: WritebackOptions & { scope?: "single" | "following" } = {},
): Promise<{ deletedEventIds: string[]; changeSeq: string }> {
  const row = await loadEventContext(db, eventId);
  assertWritableContext(row);

  if (options.expectedEtag && row.etag && options.expectedEtag !== row.etag) {
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event was modified since you loaded it; refresh and retry",
      { currentEvent: mapEventRow(row) },
    );
  }
  const ifMatch = options.expectedEtag ?? row.etag ?? undefined;
  const scope = options.scope ?? "single";

  if (scope === "following" && row.recurring_event_id) {
    const tz = row.time_zone || row.calendar_time_zone || "UTC";
    const now = options.now ?? new Date();
    let originalStartBoundaryMs =
      parseOriginalStartMsFromGoogleInstanceId(row.google_event_id, tz) ??
      Date.parse(row.start_iso);
    let instancesBeforeDelete: GoogleEventWithRecurrence[] = [];

    try {
      await withAccountGoogleToken(
        {
          db,
          accountId: row.account_id,
          fetchFn: options.fetchFn,
          envelopeKey: options.envelopeKey,
          clientId: options.clientId,
          clientSecret: options.clientSecret,
        },
        async (accessToken, fetchFn) => {
          const instance = await fetchGoogleEventById(
            accessToken,
            row.google_calendar_id,
            row.google_event_id,
            fetchFn,
          );
          if (ifMatch && instance.etag && instance.etag !== ifMatch) {
            throw new GoogleApiError(412, "Precondition Failed");
          }

          const masterId = instance.recurringEventId ?? row.recurring_event_id!;
          const master = await fetchGoogleEventById(
            accessToken,
            row.google_calendar_id,
            masterId,
            fetchFn,
          );

          const { timeMin, timeMax } = computeSyncWindow(now);
          try {
            instancesBeforeDelete = await listGoogleEventInstances(
              accessToken,
              row.google_calendar_id,
              masterId,
              { timeMin, timeMax, showDeleted: true },
              fetchFn,
            );
          } catch {
            instancesBeforeDelete = [];
          }

          const originalStart: GoogleDateField =
            instance.originalStartTime ?? instance.start ?? { dateTime: row.start_iso };
          originalStartBoundaryMs = getGoogleDateComparableMs(originalStart, tz);
          const masterStartMs = getGoogleDateComparableMs(master.start, tz);

          if (originalStartBoundaryMs <= masterStartMs || !master.recurrence?.length) {
            await deleteGoogleEvent(accessToken, row.google_calendar_id, masterId, {
              ifMatch: master.etag,
              fetchFn,
            });
          } else {
            const { masterRecurrence } = buildSplitRecurrenceRules({
              masterRecurrence: master.recurrence,
              originalStart,
              calendarTimeZone: tz,
            });
            await patchGoogleEvent(
              accessToken,
              row.google_calendar_id,
              masterId,
              { recurrence: masterRecurrence },
              { ifMatch: master.etag, fetchFn },
            );
          }
        },
      );
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
        return handleGooglePreconditionConflict(db, row, options);
      }
      throw mapGoogleWriteError(err);
    }

    return db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const activeLocalSeries = await tx.query<{
        id: string;
        google_event_id: string;
        window_start_at: string | Date | null;
      }>(
        `SELECT id, google_event_id, window_start_at
         FROM events
         WHERE sub_calendar_id = $1
           AND (recurring_event_id = $2 OR id = $3)
           AND deleted_at IS NULL`,
        [row.sub_calendar_id, row.recurring_event_id, row.id],
      );

      const tombstoneIds = classifyAffectedLocalRowsByOriginalStart({
        localRows: activeLocalSeries.rows,
        targetRowId: row.id,
        originalStartBoundaryMs,
        instancesBeforeSplit: instancesBeforeDelete,
        calendarTimeZone: tz,
      });

      let deletedIds: string[] = [];
      if (tombstoneIds.length > 0) {
        const tombstonedGoogleIds = activeLocalSeries.rows
          .filter((r) => tombstoneIds.includes(r.id))
          .map((r) => r.google_event_id);
        const res = await tx.query<{ id: string }>(
          `UPDATE events
           SET status = 'cancelled',
               deleted_at = COALESCE(deleted_at, NOW()),
               change_seq = nextval('global_change_seq'),
               updated_at = NOW()
           WHERE id = ANY($1::text[])
             AND deleted_at IS NULL
           RETURNING id`,
          [tombstoneIds],
        );
        deletedIds = res.rows.map((r) => r.id);
        const mirroredDeleted = await mirrorTombstonesAcrossSameGoogleCalendarInTx(
          tx,
          row.google_calendar_id,
          row.sub_calendar_id,
          tombstonedGoogleIds,
        );
        deletedIds.push(...mirroredDeleted);
      }
      const watermark = await getCommittedWatermark(tx);
      return {
        deletedEventIds: deletedIds,
        changeSeq: watermark.cursor,
      };
    });
  }

  // single-event delete must never target a recurring master ID directly
  if (row.recurring_event_id && row.google_event_id === row.recurring_event_id) {
    throw new WritebackError(
      400,
      "INVALID_OCCURRENCE_TARGET",
      "Cannot single-delete a recurring master series identifier",
    );
  }

  const duplicateSiblings = options.disableFuzzyDuplicatePropagation
    ? []
    : await findWritableDuplicateAppointments(db, row);

  // Single occurrence or standalone event deletion
  try {
    await withAccountGoogleToken(
      {
        db,
        accountId: row.account_id,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      (accessToken, fetchFn) =>
        deleteGoogleEvent(accessToken, row.google_calendar_id, row.google_event_id, {
          ifMatch,
          fetchFn,
        }),
    );
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
      return handleGooglePreconditionConflict(db, row, options);
    }
    throw mapGoogleWriteError(err);
  }

  const deletedDuplicateRows: JoinedEventContextRow[] = [];
  for (const dup of duplicateSiblings) {
    try {
      await withAccountGoogleToken(
        {
          db,
          accountId: dup.account_id,
          fetchFn: options.fetchFn,
          envelopeKey: options.envelopeKey,
          clientId: options.clientId,
          clientSecret: options.clientSecret,
        },
        (accessToken, fetchFn) =>
          deleteGoogleEvent(accessToken, dup.google_calendar_id, dup.google_event_id, {
            ifMatch: dup.etag ?? undefined,
            fetchFn,
          }),
      );
      deletedDuplicateRows.push(dup);
    } catch {
      // Best-effort secondary calendar duplicate delete: never fail primary delete.
    }
  }

  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    await tombstoneEvent(tx, row.sub_calendar_id, row.google_event_id);
    const allDeletedIds: string[] = [row.id];
    const mirroredIds = await mirrorTombstonesAcrossSameGoogleCalendarInTx(
      tx,
      row.google_calendar_id,
      row.sub_calendar_id,
      [row.google_event_id],
    );
    allDeletedIds.push(...mirroredIds);

    const organizerICalIds = await propagateOrganizerICalUidTombstoneInTx(tx, row);
    allDeletedIds.push(...organizerICalIds);

    for (const dup of deletedDuplicateRows) {
      await tombstoneEvent(tx, dup.sub_calendar_id, dup.google_event_id);
      allDeletedIds.push(dup.id);
      const dupMirrors = await mirrorTombstonesAcrossSameGoogleCalendarInTx(
        tx,
        dup.google_calendar_id,
        dup.sub_calendar_id,
        [dup.google_event_id],
      );
      allDeletedIds.push(...dupMirrors);
    }

    const watermark = await getCommittedWatermark(tx);
    return {
      deletedEventIds: Array.from(new Set(allDeletedIds)),
      changeSeq: watermark.cursor,
    };
  });
}

function resolveSingleParticipantIndex(
  attendees: GoogleEventAttendee[],
  accountEmail: string,
  googleCalendarId: string,
): number {
  const selfIdx = attendees.findIndex((att) => Boolean(att.self));
  if (selfIdx !== -1) {
    return selfIdx;
  }
  const lowerAccountEmail = accountEmail.toLowerCase();
  const emailIdx = attendees.findIndex(
    (att) => att.email && att.email.toLowerCase() === lowerAccountEmail,
  );
  if (emailIdx !== -1) {
    return emailIdx;
  }
  const lowerCalendarId = googleCalendarId.toLowerCase();
  return attendees.findIndex(
    (att) => att.email && att.email.toLowerCase() === lowerCalendarId,
  );
}

export async function rsvpCalendarEvent(
  db: DbClient,
  eventId: string,
  request: {
    accountId: string;
    responseStatus: Extract<ResponseStatus, "accepted" | "declined" | "tentative">;
  },
  options: WritebackOptions = {},
): Promise<{ event: CalendarEventRecord }> {
  const startWatermark = await getCommittedWatermark(db);
  const row = await loadEventContext(db, eventId);

  // Strict account binding: prevent merged-card RSVPs from hitting the wrong account copy
  if (row.account_id !== request.accountId) {
    throw new WritebackError(
      400,
      "ACCOUNT_MISMATCH",
      `Event ${eventId} belongs to account ${row.account_id}, not ${request.accountId}`,
    );
  }
  assertWritableContext(row);

  if (options.expectedEtag && row.etag && options.expectedEtag !== row.etag) {
    throw new WritebackError(
      409,
      "ETAG_CONFLICT",
      "Event was modified since you loaded it; refresh and retry",
      { currentEvent: mapEventRow(row) },
    );
  }

  let resolvedSelfStatus: ResponseStatus = request.responseStatus;
  let updatedItem: GoogleEventWithRecurrence;
  try {
    updatedItem = await withAccountGoogleToken(
      {
        db,
        accountId: row.account_id,
        fetchFn: options.fetchFn,
        envelopeKey: options.envelopeKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
      async (accessToken, fetchFn) => {
        const live = await fetchGoogleEventById(
          accessToken,
          row.google_calendar_id,
          row.google_event_id,
          fetchFn,
        );
        const existingAttendees = live.attendees ?? [];
        const targetIdx = resolveSingleParticipantIndex(
          existingAttendees,
          row.account_email,
          row.google_calendar_id,
        );
        if (targetIdx === -1) {
          throw new WritebackError(
            400,
            "NOT_AN_ATTENDEE",
            "Cannot RSVP because this calendar account is not a participant on the event",
          );
        }

        resolvedSelfStatus = request.responseStatus;
        const targetAttendee: GoogleEventAttendee = {
          ...existingAttendees[targetIdx],
          responseStatus: request.responseStatus,
        };

        return await patchGoogleEvent(
          accessToken,
          row.google_calendar_id,
          row.google_event_id,
          { attendeesOmitted: true, attendees: [targetAttendee] },
          { ifMatch: options.expectedEtag ?? live.etag ?? row.etag ?? undefined, fetchFn },
        );
      },
    );
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 412 || err.status === 409)) {
      return handleGooglePreconditionConflict(db, row, options);
    }
    throw mapGoogleWriteError(err);
  }

  const { record: event, itemToMirror } = await upsertEventWithConcurrencyGuard(
    db,
    {
      accountId: row.account_id,
      accountEmail: row.account_email,
      subCalendarId: row.sub_calendar_id,
      googleCalendarId: row.google_calendar_id,
      calendarTimeZone: row.calendar_time_zone,
    },
    updatedItem,
    startWatermark.cursor,
    options,
    resolvedSelfStatus,
  );
  if (itemToMirror) {
    await mirrorUpsertsAcrossSameGoogleCalendar(
      db,
      row.google_calendar_id,
      row.sub_calendar_id,
      [itemToMirror],
    );
  }
  return { event };
}
