import type {
  AccountRecord,
  AttendeeRecord,
  CalendarEventRecord,
  CalendarViewMode,
  MergedAccountParticipation,
  MergedCalendarEvent,
  ResponseStatus,
  SubCalendarRecord,
  UpdateEventRequest,
  VideoCallMode,
} from "../../types/calendar";
import type { ActiveOverlay } from "../keyboard";
import { computeEventMergeKey } from "../accounts/mergeEvents";
import {
  doesTimingMatchTimeGridSurface,
  filterMergedEventsForRange,
  normalizeHttpsConferenceUrl,
  type DateHorizonRange,
} from "../layout";
import { isGoogleMeetConferenceUrl } from "../video";
import { addDaysToDateKey } from "../slots/timezones";
import { zonedNoonToDate } from "../keyboard/dates";
import {
  getParticipationKey,
  isWritableParticipationRole,
  resolveActiveParticipation,
} from "../../components/EventPopover";

export interface EditAttendeeMeta {
  displayName: string | null;
  responseStatus: ResponseStatus;
}

export interface EditEventFormState {
  modalEpoch: number;
  idempotencyKey: string;
  event: MergedCalendarEvent;
  participation: MergedAccountParticipation;
  participationKey: string;
  eventId: string;
  accountId: string;
  originalStartIso: string;
  originalEndIso: string;
  initialTitle: string;
  initialIsAllDay: boolean;
  initialStartLocal: string;
  initialEndLocal: string;
  initialLocation: string;
  initialDescription: string;
  initialConferenceUrl: string | null;
  initialVideoCallMode: VideoCallMode;
  initialCustomConferenceUrl: string;
  organizerEmail: string | null;
  organizerDisplayName: string | null;
  initialGuestEmails: string[];
  guestEmails: string[];
  attendeeInput: string;
  attendeeMetaByEmail: Record<string, EditAttendeeMeta>;
  title: string;
  isAllDay: boolean;
  startLocal: string;
  endLocal: string;
  timedDurationMs: number;
  allDaySpanDays: number;
  location: string;
  description: string;
  videoCallMode: VideoCallMode;
  customConferenceUrl: string;
  scope: "single" | "following";
}

export function createClientIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `dc-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Resolves the target participation copy for keyboard or toolbar mutations.
 * When `explicitParticipationKey` was explicitly chosen by the user in EventPopover
 * and a background sync deleted that copy, returns `null` (fail-closed) rather than
 * falling back to another account's copy.
 */
export function resolveTargetParticipationFailClosed(
  event: MergedCalendarEvent,
  explicitParticipationKey: string | null | undefined,
): MergedAccountParticipation | null {
  return resolveActiveParticipation(event, explicitParticipationKey ?? null);
}

function getZonedWallParts(
  epochMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ymd: string;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hourNum = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const ymd = `${map.year}-${map.month}-${map.day}`;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: hourNum,
    minute: Number(map.minute),
    second: Number(map.second ?? "0"),
    ymd,
  };
}

export function extractZonedYmd(isoOrYmd: string, timeZone: string): string {
  const trimmed = isoOrYmd.trim();
  const ymdMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
  if (ymdMatch) {
    return ymdMatch[1];
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return trimmed.slice(0, 10);
  }
  return getZonedWallParts(ms, timeZone).ymd;
}

export function isoToZonedDatetimeLocal(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return "";
  }
  const parts = getZonedWallParts(ms, timeZone);
  const hh = String(parts.hour).padStart(2, "0");
  const mm = String(parts.minute).padStart(2, "0");
  return `${parts.ymd}T${hh}:${mm}`;
}

/**
 * Converts a `YYYY-MM-DDTHH:mm` wall-clock string in `timeZone` to an ISO-8601 UTC string.
 * When `preferNearEpochMs` is provided, disambiguates repeated Fall-Back DST wall times
 * toward the occurrence closest to `preferNearEpochMs`.
 */
export function zonedDatetimeLocalToIso(
  localValue: string,
  timeZone: string,
  preferNearEpochMs?: number,
): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localValue.trim());
  if (!m) {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);

  const desiredWallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);

  const solveFromSeed = (seedMs: number): number => {
    let guess = seedMs;
    for (let i = 0; i < 4; i++) {
      const actual = getZonedWallParts(guess, timeZone);
      const actualAsUtc = Date.UTC(
        actual.year,
        actual.month - 1,
        actual.day,
        actual.hour,
        actual.minute,
        0,
      );
      const diff = desiredWallAsUtc - actualAsUtc;
      if (diff === 0) break;
      guess += diff;
    }
    return guess;
  };

  // Probe two seeds (-3h and +3h around a rough guess) to capture both Fall-Back occurrences if ambiguous.
  const baseGuess = solveFromSeed(desiredWallAsUtc);
  const earlierCandidate = solveFromSeed(baseGuess - 3 * 3600_000);
  const laterCandidate = solveFromSeed(baseGuess + 3 * 3600_000);

  const matchesDesired = (ms: number): boolean => {
    const p = getZonedWallParts(ms, timeZone);
    return (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    );
  };

  const valid = Array.from(new Set([earlierCandidate, baseGuess, laterCandidate])).filter(
    matchesDesired,
  );

  if (valid.length === 0) {
    // Spring-Forward nonexistent gap: baseGuess lands cleanly across the jump.
    return new Date(baseGuess).toISOString();
  }

  if (valid.length > 1 && preferNearEpochMs !== undefined && Number.isFinite(preferNearEpochMs)) {
    valid.sort(
      (a, b) => Math.abs(a - preferNearEpochMs) - Math.abs(b - preferNearEpochMs),
    );
    return new Date(valid[0]).toISOString();
  }

  valid.sort((a, b) => a - b);
  return new Date(valid[0]).toISOString();
}

const DEFAULT_TIMED_DURATION_MS = 60 * 60_000;

function diffDateKeysDays(startYmd: string, endYmd: string): number | null {
  const sm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startYmd.trim());
  const em = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endYmd.trim());
  if (!sm || !em) return null;
  const sy = Number(sm[1]);
  const ey = Number(em[1]);
  if (sy < 1000 || ey < 1000) return null;
  const startUtc = Date.UTC(sy, Number(sm[2]) - 1, Number(sm[3]));
  const endUtc = Date.UTC(ey, Number(em[2]) - 1, Number(em[3]));
  return Math.round((endUtc - startUtc) / 86_400_000);
}

function recordToFormTiming(
  record: Pick<CalendarEventRecord, "startIso" | "endIso" | "isAllDay">,
  timeZone: string,
): { startLocal: string; endLocal: string } {
  if (record.isAllDay) {
    const startYmd = extractZonedYmd(record.startIso, timeZone);
    const rawEndYmd = extractZonedYmd(record.endIso, timeZone);
    // Google stores exclusive end dates for all-day events (e.g. 2026-12-11..2026-12-12 for a 1-day event).
    // Display the inclusive end date in `<input type="date">`.
    let inclusiveEnd = rawEndYmd;
    if (rawEndYmd > startYmd) {
      inclusiveEnd = addDaysToDateKey(rawEndYmd, -1);
    }
    if (inclusiveEnd < startYmd) {
      inclusiveEnd = startYmd;
    }
    return { startLocal: startYmd, endLocal: inclusiveEnd };
  }
  return {
    startLocal: isoToZonedDatetimeLocal(record.startIso, timeZone),
    endLocal: isoToZonedDatetimeLocal(record.endIso, timeZone),
  };
}

/**
 * Initializes the Edit Event form strictly from the selected account's `CalendarEventRecord`
 * (never from `MergedCalendarEvent`'s merged primary-account title or description).
 */
export function createEditFormState(params: {
  modalEpoch: number;
  event: MergedCalendarEvent;
  participation: MergedAccountParticipation;
  rawRecord: CalendarEventRecord;
  timeZone: string;
}): EditEventFormState | null {
  const { modalEpoch, event, participation, rawRecord, timeZone } = params;
  if (!isWritableParticipationRole(participation.accessRole)) {
    return null;
  }
  const { startLocal, endLocal } = recordToFormTiming(rawRecord, timeZone);
  const location = rawRecord.location ?? "";
  const description = rawRecord.description ?? "";

  const origStartMs = Date.parse(rawRecord.startIso);
  const origEndMs = Date.parse(rawRecord.endIso);
  const timedDurationMs =
    !rawRecord.isAllDay &&
    Number.isFinite(origStartMs) &&
    Number.isFinite(origEndMs) &&
    origEndMs > origStartMs
      ? origEndMs - origStartMs
      : DEFAULT_TIMED_DURATION_MS;

  const startYmdPart = startLocal.slice(0, 10);
  const endYmdPart = endLocal.slice(0, 10);
  const initialSpan = diffDateKeysDays(startYmdPart, endYmdPart);
  const allDaySpanDays = initialSpan !== null && initialSpan >= 0 ? initialSpan : 0;

  const explicitOrg = rawRecord.organizerEmail?.trim().toLowerCase() || null;
  const attendeeOrgRecord = rawRecord.attendees.find((a) => a.organizer && a.email?.trim());
  const organizerEmail =
    explicitOrg ??
    attendeeOrgRecord?.email.trim().toLowerCase() ??
    (participation.email.trim().toLowerCase() || null);

  let organizerDisplayName: string | null = null;
  const attendeeMetaByEmail: Record<string, EditAttendeeMeta> = {};
  const initialGuestEmails: string[] = [];
  const seenGuestEmails = new Set<string>();

  for (const att of rawRecord.attendees) {
    const normEmail = att.email?.trim().toLowerCase() ?? "";
    if (!normEmail) continue;
    attendeeMetaByEmail[normEmail] = {
      displayName: att.displayName?.trim() || null,
      responseStatus: att.responseStatus ?? "needsAction",
    };
    if (organizerEmail && normEmail === organizerEmail) {
      organizerDisplayName = att.displayName?.trim() || organizerDisplayName;
      continue;
    }
    if (!seenGuestEmails.has(normEmail)) {
      seenGuestEmails.add(normEmail);
      initialGuestEmails.push(normEmail);
    }
  }

  const normalizedConfUrl = normalizeHttpsConferenceUrl(rawRecord.conferenceUrl);
  const initialVideoCallMode: VideoCallMode = normalizedConfUrl
    ? isGoogleMeetConferenceUrl(normalizedConfUrl)
      ? "google_meet"
      : "custom_url"
    : "none";
  const initialCustomConferenceUrl =
    initialVideoCallMode === "custom_url" && normalizedConfUrl ? normalizedConfUrl : "";

  return {
    modalEpoch,
    idempotencyKey: createClientIdempotencyKey(),
    event,
    participation,
    participationKey: getParticipationKey(participation),
    eventId: rawRecord.id,
    accountId: rawRecord.accountId,
    originalStartIso: rawRecord.startIso,
    originalEndIso: rawRecord.endIso,
    initialTitle: rawRecord.title,
    initialIsAllDay: rawRecord.isAllDay,
    initialStartLocal: startLocal,
    initialEndLocal: endLocal,
    initialLocation: location,
    initialDescription: description,
    initialConferenceUrl: normalizedConfUrl,
    initialVideoCallMode,
    initialCustomConferenceUrl,
    organizerEmail,
    organizerDisplayName,
    initialGuestEmails,
    guestEmails: [...initialGuestEmails],
    attendeeInput: "",
    attendeeMetaByEmail,
    title: rawRecord.title,
    isAllDay: rawRecord.isAllDay,
    startLocal,
    endLocal,
    timedDurationMs,
    allDaySpanDays,
    location,
    description,
    videoCallMode: initialVideoCallMode,
    customConferenceUrl: initialCustomConferenceUrl,
    scope: "single",
  };
}

const VALID_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function parseAttendeeEmailTokens(rawInput: string): {
  emails: string[];
  invalid: string[];
} {
  const emails: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const chunk of rawInput.split(/[,;\n\r]+/)) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;

    // Support pasted `"Display Name <person@example.com>"` entries as well as plain emails.
    const angleMatch = /<([^<>]+)>/.exec(trimmed);
    if (angleMatch) {
      const candidate = angleMatch[1].trim().toLowerCase();
      if (VALID_EMAIL_RE.test(candidate)) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          emails.push(candidate);
        }
      } else {
        invalid.push(trimmed);
      }
      continue;
    }

    for (const spaceToken of trimmed.split(/\s+/)) {
      const clean = spaceToken.trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (VALID_EMAIL_RE.test(lower)) {
        if (!seen.has(lower)) {
          seen.add(lower);
          emails.push(lower);
        }
      } else {
        invalid.push(clean);
      }
    }
  }

  return { emails, invalid };
}

export function addEditFormAttendees(
  state: EditEventFormState,
  entries: ReadonlyArray<string | { email: string; displayName?: string | null }>,
): EditEventFormState {
  const nextGuests = [...state.guestEmails];
  const existingSet = new Set(nextGuests);
  const nextMeta = { ...state.attendeeMetaByEmail };
  let changed = false;

  for (const entry of entries) {
    const rawEmail = typeof entry === "string" ? entry : entry.email;
    const email = rawEmail.trim().toLowerCase();
    if (!email || !VALID_EMAIL_RE.test(email)) continue;
    if (state.organizerEmail && email === state.organizerEmail) continue;
    if (!existingSet.has(email)) {
      existingSet.add(email);
      nextGuests.push(email);
      changed = true;
    }
    const displayName =
      typeof entry === "string" ? null : (entry.displayName?.trim() || null);
    if (!nextMeta[email]) {
      nextMeta[email] = { displayName, responseStatus: "needsAction" };
      changed = true;
    } else if (!nextMeta[email].displayName && displayName) {
      nextMeta[email] = { ...nextMeta[email], displayName };
      changed = true;
    }
  }

  if (!changed && state.attendeeInput === "") {
    return state;
  }

  return {
    ...state,
    idempotencyKey: createClientIdempotencyKey(),
    guestEmails: nextGuests,
    attendeeInput: "",
    attendeeMetaByEmail: nextMeta,
  };
}

export function setEditFormVideoCallMode(
  state: EditEventFormState,
  nextMode: VideoCallMode,
): EditEventFormState {
  if (state.videoCallMode === nextMode) {
    return state;
  }
  let nextLocation = state.location;
  // If Location was solely holding the old custom conference URL, clear it when switching to None or Google Meet.
  if (
    (nextMode === "none" || nextMode === "google_meet") &&
    state.initialConferenceUrl &&
    state.location.trim() === state.initialConferenceUrl
  ) {
    nextLocation = "";
  } else if (
    nextMode === "custom_url" &&
    !state.location.trim() &&
    state.initialLocation.trim() === state.initialConferenceUrl &&
    state.customConferenceUrl.trim()
  ) {
    nextLocation = state.customConferenceUrl.trim();
  }
  return {
    ...state,
    idempotencyKey: createClientIdempotencyKey(),
    videoCallMode: nextMode,
    location: nextLocation,
  };
}

export function updateEditFormCustomConferenceUrl(
  state: EditEventFormState,
  nextUrl: string,
): EditEventFormState {
  const prevCustom = state.customConferenceUrl.trim();
  let nextLocation = state.location;
  if (
    (prevCustom && state.location.trim() === prevCustom) ||
    (state.initialConferenceUrl && state.location.trim() === state.initialConferenceUrl)
  ) {
    nextLocation = nextUrl.trim();
  }
  return {
    ...state,
    idempotencyKey: createClientIdempotencyKey(),
    videoCallMode: "custom_url",
    customConferenceUrl: nextUrl,
    location: nextLocation,
  };
}

export function removeEditFormAttendee(
  state: EditEventFormState,
  emailToRemove: string,
): EditEventFormState {
  const norm = emailToRemove.trim().toLowerCase();
  if (!norm || (state.organizerEmail && norm === state.organizerEmail)) {
    return state;
  }
  const filtered = state.guestEmails.filter((e) => e !== norm);
  if (filtered.length === state.guestEmails.length) {
    return state;
  }
  return {
    ...state,
    idempotencyKey: createClientIdempotencyKey(),
    guestEmails: filtered,
  };
}

export function buildOptimisticEditedAttendees(
  existingRecord: CalendarEventRecord,
  attendeeEmails: readonly string[],
  metaByEmail: Readonly<Record<string, EditAttendeeMeta>> = {},
): AttendeeRecord[] {
  const existingByEmail = new Map(
    existingRecord.attendees.map((a) => [a.email.trim().toLowerCase(), a]),
  );
  const orgEmail = existingRecord.organizerEmail?.trim().toLowerCase() || null;

  return attendeeEmails.map((raw) => {
    const email = raw.trim().toLowerCase();
    const prior = existingByEmail.get(email);
    if (prior) {
      return prior;
    }
    const isOrg = orgEmail !== null && email === orgEmail;
    const meta = metaByEmail[email];
    return {
      email,
      displayName: meta?.displayName ?? null,
      ...(isOrg ? { organizer: true, self: true } : {}),
      responseStatus: isOrg ? "accepted" : (meta?.responseStatus ?? "needsAction"),
    };
  });
}

/**
 * Updates `startLocal` in the Edit Event modal and automatically shifts `endLocal`
 * so the event's duration (`timedDurationMs` or `allDaySpanDays`) is preserved.
 * Preserves the stored duration across intermediate partial/empty keystrokes.
 */
export function updateEditFormStartLocal(
  state: EditEventFormState,
  nextStartLocal: string,
  timeZone: string,
): EditEventFormState {
  const nextKey = createClientIdempotencyKey();
  const trimmed = nextStartLocal.trim();

  if (state.isAllDay) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!m || Number(m[1]) < 1000) {
      return {
        ...state,
        idempotencyKey: nextKey,
        startLocal: nextStartLocal,
      };
    }
    const spanDays = Math.max(0, state.allDaySpanDays);
    const nextEndLocal = addDaysToDateKey(trimmed, spanDays);
    return {
      ...state,
      idempotencyKey: nextKey,
      startLocal: nextStartLocal,
      endLocal: nextEndLocal,
    };
  }

  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(trimmed);
  if (!m || Number(m[1]) < 1000) {
    return {
      ...state,
      idempotencyKey: nextKey,
      startLocal: nextStartLocal,
    };
  }

  const origStartMs = Date.parse(state.originalStartIso);
  const resolvedStartIso = zonedDatetimeLocalToIso(
    trimmed,
    timeZone,
    Number.isFinite(origStartMs) ? origStartMs : undefined,
  );
  if (!resolvedStartIso) {
    return {
      ...state,
      idempotencyKey: nextKey,
      startLocal: nextStartLocal,
    };
  }

  const nextStartMs = Date.parse(resolvedStartIso);
  const durationMs = Math.max(60_000, state.timedDurationMs || DEFAULT_TIMED_DURATION_MS);
  const nextEndIso = new Date(nextStartMs + durationMs).toISOString();
  const nextEndLocal = isoToZonedDatetimeLocal(nextEndIso, timeZone);

  return {
    ...state,
    idempotencyKey: nextKey,
    startLocal: nextStartLocal,
    endLocal: nextEndLocal || state.endLocal,
  };
}

/**
 * Updates `endLocal` in the Edit Event modal and refreshes the preserved duration
 * whenever the new end timestamp forms a valid positive interval after `startLocal`.
 */
export function updateEditFormEndLocal(
  state: EditEventFormState,
  nextEndLocal: string,
  timeZone: string,
): EditEventFormState {
  const nextKey = createClientIdempotencyKey();
  const trimmedEnd = nextEndLocal.trim();

  if (state.isAllDay) {
    const span = diffDateKeysDays(state.startLocal, trimmedEnd);
    return {
      ...state,
      idempotencyKey: nextKey,
      endLocal: nextEndLocal,
      allDaySpanDays: span !== null && span >= 0 ? span : state.allDaySpanDays,
    };
  }

  const sm = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(state.startLocal.trim());
  const em = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(trimmedEnd);
  if (sm && em && Number(sm[1]) >= 1000 && Number(em[1]) >= 1000) {
    const origStartMs = Date.parse(state.originalStartIso);
    const origEndMs = Date.parse(state.originalEndIso);
    const startIso = zonedDatetimeLocalToIso(
      state.startLocal,
      timeZone,
      Number.isFinite(origStartMs) ? origStartMs : undefined,
    );
    const endIso = zonedDatetimeLocalToIso(
      trimmedEnd,
      timeZone,
      Number.isFinite(origEndMs) ? origEndMs : undefined,
    );
    if (startIso && endIso) {
      const diffMs = Date.parse(endIso) - Date.parse(startIso);
      if (Number.isFinite(diffMs) && diffMs > 0) {
        return {
          ...state,
          idempotencyKey: nextKey,
          endLocal: nextEndLocal,
          timedDurationMs: diffMs,
        };
      }
    }
  }

  return {
    ...state,
    idempotencyKey: nextKey,
    endLocal: nextEndLocal,
  };
}

/**
 * Toggles `isAllDay` inside the Edit Event modal while preserving the calendar date
 * in `timeZone` (so a Dec 11 8pm LA timed event becomes Dec 11 all-day, and a Dec 11
 * all-day event becomes Dec 11 09:00–10:00 in LA).
 */
export function toggleEditFormAllDay(
  state: EditEventFormState,
  nextIsAllDay: boolean,
  timeZone: string,
): EditEventFormState {
  if (nextIsAllDay === state.isAllDay) {
    return state;
  }

  if (nextIsAllDay) {
    const startYmd = /^\d{4}-\d{2}-\d{2}/.exec(state.startLocal)?.[0] ??
      extractZonedYmd(state.originalStartIso, timeZone);
    const endCandidate = /^\d{4}-\d{2}-\d{2}/.exec(state.endLocal)?.[0] ?? startYmd;
    const endYmd = endCandidate >= startYmd ? endCandidate : startYmd;
    const span = diffDateKeysDays(startYmd, endYmd);
    return {
      ...state,
      idempotencyKey: createClientIdempotencyKey(),
      isAllDay: true,
      startLocal: startYmd,
      endLocal: endYmd,
      allDaySpanDays: span !== null && span >= 0 ? span : state.allDaySpanDays,
    };
  }

  const startYmd = /^\d{4}-\d{2}-\d{2}$/.test(state.startLocal)
    ? state.startLocal
    : extractZonedYmd(state.originalStartIso, timeZone);
  const endYmd = /^\d{4}-\d{2}-\d{2}$/.test(state.endLocal) && state.endLocal >= startYmd
    ? state.endLocal
    : startYmd;

  // If the event was originally timed and the user toggled All-Day on and right back off on the original dates,
  // restore initial timed inputs directly; if they moved dates first, preserve the new date + initial time/duration.
  if (!state.initialIsAllDay) {
    const initStartYmd = state.initialStartLocal.slice(0, 10);
    const initEndYmd = state.initialEndLocal.slice(0, 10);
    if (startYmd === initStartYmd && endYmd === initEndYmd) {
      return {
        ...state,
        idempotencyKey: createClientIdempotencyKey(),
        isAllDay: false,
        startLocal: state.initialStartLocal,
        endLocal: state.initialEndLocal,
      };
    }
    const timeSuffix = state.initialStartLocal.slice(10) || "T09:00";
    const baseState: EditEventFormState = {
      ...state,
      isAllDay: false,
    };
    return updateEditFormStartLocal(baseState, `${startYmd}${timeSuffix}`, timeZone);
  }

  const nextStartLocal = `${startYmd}T09:00`;
  const nextEndLocal = `${endYmd}T10:00`;
  return updateEditFormEndLocal(
    {
      ...state,
      idempotencyKey: createClientIdempotencyKey(),
      isAllDay: false,
      startLocal: nextStartLocal,
      endLocal: nextEndLocal,
    },
    nextEndLocal,
    timeZone,
  );
}

/**
 * Computes a minimal `UpdateEventRequest` containing ONLY fields modified by the user.
 * Returns `{ changed: false }` when no fields changed, preventing cross-account overwrites
 * and preserving untouched Fall-Back DST instants.
 */
export function buildChangedUpdatePayload(
  state: EditEventFormState,
  timeZone: string,
):
  | { changed: false }
  | { changed: true; payload: UpdateEventRequest; nextStartIso: string; nextEndIso: string }
  | { error: string } {
  const payload: UpdateEventRequest = {};
  let hasFieldChange = false;

  const trimmedTitle = state.title.trim();
  if (!trimmedTitle) {
    return { error: "Event title cannot be empty" };
  }
  if (trimmedTitle !== state.initialTitle.trim()) {
    payload.title = trimmedTitle;
    hasFieldChange = true;
  }

  if (state.location !== state.initialLocation) {
    payload.location = state.location;
    hasFieldChange = true;
  }

  if (state.description !== state.initialDescription) {
    payload.description = state.description;
    hasFieldChange = true;
  }

  // Commit any typed-but-unsubmitted email(s) sitting in `attendeeInput` when Save Changes is pressed
  let effectiveGuests = [...state.guestEmails];
  if (state.attendeeInput.trim()) {
    const parsedPending = parseAttendeeEmailTokens(state.attendeeInput);
    if (parsedPending.invalid.length > 0) {
      return {
        error: `Invalid attendee email: ${parsedPending.invalid.join(", ")}`,
      };
    }
    const guestSet = new Set(effectiveGuests);
    for (const email of parsedPending.emails) {
      if (state.organizerEmail && email === state.organizerEmail) continue;
      if (!guestSet.has(email)) {
        guestSet.add(email);
        effectiveGuests.push(email);
      }
    }
  }

  const initialGuestSet = new Set(state.initialGuestEmails);
  const effectiveGuestSet = new Set(effectiveGuests);
  const attendeesChanged =
    initialGuestSet.size !== effectiveGuestSet.size ||
    effectiveGuests.some((email) => !initialGuestSet.has(email));

  if (attendeesChanged) {
    const selfAccountEmail = state.participation.email.trim().toLowerCase();
    const isSelfOrganized =
      !state.organizerEmail || state.organizerEmail === selfAccountEmail;

    if (effectiveGuests.length === 0 && isSelfOrganized) {
      payload.attendeeEmails = [];
    } else if (state.organizerEmail) {
      payload.attendeeEmails = [state.organizerEmail, ...effectiveGuests];
    } else {
      payload.attendeeEmails = effectiveGuests;
    }
    hasFieldChange = true;
  }

  if (state.videoCallMode === "custom_url") {
    const normalizedCustom = normalizeHttpsConferenceUrl(state.customConferenceUrl);
    if (!normalizedCustom) {
      return { error: "Enter a valid https:// video call link" };
    }
    if (
      state.initialVideoCallMode !== "custom_url" ||
      normalizedCustom !== state.initialCustomConferenceUrl
    ) {
      payload.videoCallMode = "custom_url";
      payload.customConferenceUrl = normalizedCustom;
      hasFieldChange = true;
    }
  } else if (state.videoCallMode === "google_meet") {
    if (state.initialVideoCallMode !== "google_meet") {
      payload.videoCallMode = "google_meet";
      hasFieldChange = true;
    }
  } else if (state.videoCallMode === "none") {
    if (state.initialVideoCallMode !== "none") {
      payload.videoCallMode = "none";
      hasFieldChange = true;
    }
  }

  const timingEdited =
    state.isAllDay !== state.initialIsAllDay ||
    state.startLocal !== state.initialStartLocal ||
    state.endLocal !== state.initialEndLocal;

  let nextStartIso = state.originalStartIso;
  let nextEndIso = state.originalEndIso;

  if (timingEdited) {
    if (state.isAllDay) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(state.startLocal) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(state.endLocal)
      ) {
        return { error: "Please enter valid start and end dates" };
      }
      if (state.endLocal < state.startLocal) {
        return { error: "End date cannot be before start date" };
      }
      nextStartIso = state.startLocal;
      // Convert inclusive UI date back to Google's exclusive end date.
      nextEndIso = addDaysToDateKey(state.endLocal, 1);
      payload.isAllDay = true;
      payload.startIso = nextStartIso;
      payload.endIso = nextEndIso;
      hasFieldChange = true;
    } else {
      const origStartMs = Date.parse(state.originalStartIso);
      const origEndMs = Date.parse(state.originalEndIso);
      const resolvedStart = zonedDatetimeLocalToIso(
        state.startLocal,
        timeZone,
        Number.isFinite(origStartMs) ? origStartMs : undefined,
      );
      const resolvedEnd = zonedDatetimeLocalToIso(
        state.endLocal,
        timeZone,
        Number.isFinite(origEndMs) ? origEndMs : undefined,
      );
      if (!resolvedStart || !resolvedEnd) {
        return { error: "Please enter valid start and end times" };
      }
      if (Date.parse(resolvedEnd) <= Date.parse(resolvedStart)) {
        return { error: "End time must be after start time" };
      }
      nextStartIso = resolvedStart;
      nextEndIso = resolvedEnd;
      if (state.isAllDay !== state.initialIsAllDay) {
        payload.isAllDay = false;
      }
      payload.startIso = nextStartIso;
      payload.endIso = nextEndIso;
      hasFieldChange = true;
    }
  }

  if (!hasFieldChange) {
    return { changed: false };
  }

  if (state.event.recurringEventId) {
    payload.scope = state.scope;
  }

  return {
    changed: true,
    payload,
    nextStartIso,
    nextEndIso,
  };
}

/**
 * Filters merged events strictly to those overlapping the active rendered grid horizon,
 * preventing keyboard `j`/`k` and single-key actions (`y`/`n`/`m`, `e`, `Delete`) from
 * acting on off-screen events weeks or months away.
 */
export function filterEventsForActiveHorizon(
  events: readonly MergedCalendarEvent[],
  range: DateHorizonRange | null,
): MergedCalendarEvent[] {
  return filterMergedEventsForRange(events, range);
}

const DESKTOP_IPC_HISTORY_BUFFER_MS = 48 * 60 * 60 * 1000;

function isDesktopRecognizedMeetingUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (host === "meet.google.com") {
    return /^\/(?:lookup\/[^/?#]+|_meet\/[^/?#]+|[a-z0-9]{2,}-[a-z0-9]{2,}-[a-z0-9]{2,}|[a-z0-9-]{6,})\/?$/i.test(
      pathname,
    );
  }
  if (
    host === "zoom.us" ||
    host.endsWith(".zoom.us") ||
    host === "zoom.com" ||
    host.endsWith(".zoom.com") ||
    host.endsWith(".zoomgov.com")
  ) {
    return /^\/(?:j|w|wc|my|s)\/[^?#]+/i.test(pathname);
  }
  if (
    host === "teams.microsoft.com" ||
    host.endsWith(".teams.microsoft.com") ||
    host === "teams.live.com"
  ) {
    return /^\/(?:l\/meetup-join|meet)\/[^?#]+/i.test(pathname);
  }
  if (host === "webex.com" || host.endsWith(".webex.com")) {
    return /^\/(?:meet|join|m|wbxmjs)\/[^?#]+/i.test(pathname);
  }
  if (
    host === "whereby.com" ||
    host.endsWith(".whereby.com") ||
    host === "around.co" ||
    host.endsWith(".around.co") ||
    host === "chime.aws" ||
    host.endsWith(".chime.aws") ||
    host === "meet.jit.si" ||
    host === "bluejeans.com" ||
    host.endsWith(".bluejeans.com") ||
    host.endsWith(".daily.co") ||
    host === "tuple.app" ||
    host.endsWith(".tuple.app")
  ) {
    return /^\/[^?#]+/i.test(pathname);
  }
  if (
    host === "gotomeeting.com" ||
    host.endsWith(".gotomeeting.com") ||
    host === "goto.com" ||
    host.endsWith(".goto.com")
  ) {
    return /^\/join\/[^?#]+/i.test(pathname);
  }
  if (host === "cal.com" || host.endsWith(".cal.com")) {
    return /^\/video\/[^?#]+/i.test(pathname);
  }
  if (host === "riverside.fm" || host.endsWith(".riverside.fm")) {
    return /^\/studio\/[^?#]+/i.test(pathname);
  }
  if (host === "app.slack.com") {
    return /^\/huddle\/[^?#]+/i.test(pathname);
  }
  return false;
}

function validateDesktopConferenceUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return isDesktopRecognizedMeetingUrl(parsed) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function scanDesktopMeetingUrlInText(text: string | null | undefined): string | null {
  if (!text) return null;
  const matches = text.match(/https:\/\/[^\s<>"'`]+/gi);
  if (!matches) return null;
  for (const rawMatch of matches) {
    const cleaned = rawMatch.replace(/[.,;:!?)\]>]+$/, "");
    const validated = validateDesktopConferenceUrl(cleaned);
    if (validated) return validated;
  }
  return null;
}

/**
 * Projects `MergedCalendarEvent[]` into a compact wire payload for Electron `davecal:sync-state` IPC:
 * - Drops historical events that already ended >48h ago while keeping 100% of active/today/future events
 *   out to the full +400d sync horizon (preserving distant `joinTarget` fallback behavior).
 * - Pre-extracts any recognized `https://` conference URL from `description` / `location` before setting
 *   `description: null`, and trims large external guest attendee lists down to own-account entries
 *   (or 1 sentinel guest when no own-account email appears in `attendees`, preserving non-empty attendee
 *   semantics for `isInvitedAppointment` and `resolveOwnEventResponseRank`).
 */
export function projectMergedEventsForDesktopIpc(
  mergedEvents: readonly MergedCalendarEvent[],
  nowMs: number = Date.now(),
  accounts?: readonly Pick<AccountRecord, "email">[],
): MergedCalendarEvent[] {
  const cutoffMs = nowMs - DESKTOP_IPC_HISTORY_BUFFER_MS;
  const ownEmailSet =
    accounts && accounts.length > 0
      ? new Set(accounts.map((a) => a.email.trim().toLowerCase()).filter(Boolean))
      : null;
  const projected: MergedCalendarEvent[] = [];

  for (const ev of mergedEvents) {
    let endMs: number;
    if (ev.isAllDay) {
      const endKey = ev.endIso.trim().slice(0, 10);
      endMs = Date.parse(`${endKey}T00:00:00.000Z`);
    } else {
      endMs = Date.parse(ev.endIso);
    }
    if (Number.isFinite(endMs) && endMs < cutoffMs) {
      continue;
    }

    const resolvedConferenceUrl =
      validateDesktopConferenceUrl(ev.conferenceUrl) ??
      scanDesktopMeetingUrlInText(ev.location) ??
      scanDesktopMeetingUrlInText(ev.description) ??
      ev.conferenceUrl;

    let projectedAttendees = ev.attendees;
    if (ownEmailSet !== null && ev.attendees.length > 2) {
      const ownMatches = ev.attendees.filter((att) =>
        ownEmailSet.has(att.email.trim().toLowerCase()),
      );
      projectedAttendees = ownMatches.length > 0 ? ownMatches : [ev.attendees[0]];
    }

    if (
      ev.description === null &&
      resolvedConferenceUrl === ev.conferenceUrl &&
      projectedAttendees === ev.attendees
    ) {
      projected.push(ev);
    } else {
      projected.push({
        ...ev,
        conferenceUrl: resolvedConferenceUrl,
        description: null,
        attendees: projectedAttendees,
      });
    }
  }

  return projected;
}

/**
 * Resolves a timezone-safe anchor `Date` when jumping to an event (e.g. from the macOS tray),
 * ensuring `YYYY-MM-DD` all-day events land on that exact calendar date in `timeZone`
 * rather than shifting backward by one day west of UTC.
 */
export function resolveEventAnchorDate(
  event: Pick<MergedCalendarEvent, "startIso" | "isAllDay">,
  timeZone: string,
): Date | null {
  if (event.isAllDay || /^\d{4}-\d{2}-\d{2}$/.test(event.startIso.trim())) {
    const ymd = event.startIso.trim().slice(0, 10);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (m) {
      return zonedNoonToDate(
        { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) },
        timeZone,
      );
    }
  }
  const startMs = Date.parse(event.startIso);
  return Number.isFinite(startMs) ? new Date(startMs) : null;
}

/**
 * Resolves the default target account for Quick Create, always honoring an active Solo account
 * ahead of any stale manual selection from a previous cancelled draft.
 */
export function resolveDefaultWriteAccountId(params: {
  soloAccountId: string | null;
  manualAccountId: string | null;
  visibleAccounts: readonly AccountRecord[];
  orderedAccounts: readonly AccountRecord[];
}): string | null {
  const { soloAccountId, manualAccountId, visibleAccounts, orderedAccounts } = params;
  if (soloAccountId && orderedAccounts.some((a) => a.id === soloAccountId)) {
    return soloAccountId;
  }
  if (manualAccountId && visibleAccounts.some((a) => a.id === manualAccountId)) {
    return manualAccountId;
  }
  return visibleAccounts[0]?.id ?? orderedAccounts[0]?.id ?? null;
}

/**
 * Finds sibling cached `CalendarEventRecord`s across connected accounts/sub-calendars
 * that represent the exact same event copy for optimistic edit/delete updates:
 * 1) Secondary subscribed mirrors sharing `(googleCalendarId, googleEventId)`
 * 2) Cross-account `iCalUid` copies when the editing account is the event organizer
 * 3) Manually duplicated own appointments with identical `(title, isAllDay, startIso, endIso)`
 */
export function findSiblingCachedEventRecords(params: {
  targetRecord: CalendarEventRecord;
  events: readonly CalendarEventRecord[];
  calendars: readonly SubCalendarRecord[];
  accounts: readonly AccountRecord[];
}): Array<{ record: CalendarEventRecord; accessRole: string }> {
  const { targetRecord, events, calendars, accounts } = params;
  const calById = new Map(calendars.map((c) => [c.id, c]));
  const accById = new Map(accounts.map((a) => [a.id, a]));
  const ownedEmails = new Set(accounts.map((a) => a.email.trim().toLowerCase()));

  const targetCal = calById.get(targetRecord.subCalendarId);
  const targetAcc = accById.get(targetRecord.accountId);
  if (!targetCal) return [];

  const targetGoogleCalId = targetCal.googleCalendarId.trim().toLowerCase();
  const targetOrg = targetRecord.organizerEmail?.trim().toLowerCase() || "";
  const isSelfOrganized =
    Boolean(targetOrg) &&
    Boolean(targetAcc) &&
    targetOrg === targetAcc!.email.trim().toLowerCase();
  const cleanUid = targetRecord.iCalUid?.trim() || "";
  const normTitle = targetRecord.title.replace(/\s+/g, " ").trim().toLowerCase();
  const canMatchDuplicates =
    Boolean(normTitle) &&
    normTitle !== "(no title)" &&
    normTitle !== "(untitled)" &&
    targetGoogleCalId !== "primary" &&
    (!targetOrg || ownedEmails.has(targetOrg));

  const out: Array<{ record: CalendarEventRecord; accessRole: string }> = [];

  for (const ev of events) {
    if (ev.id === targetRecord.id || ev.deletedAt !== null || ev.status === "cancelled") {
      continue;
    }
    const cal = calById.get(ev.subCalendarId);
    if (!cal) continue;
    const googleCalId = cal.googleCalendarId.trim().toLowerCase();

    // 1. Exact same underlying Google Calendar + Google Event ID subscribed on another account
    if (
      targetGoogleCalId !== "primary" &&
      googleCalId === targetGoogleCalId &&
      ev.googleEventId === targetRecord.googleEventId
    ) {
      out.push({ record: ev, accessRole: cal.accessRole });
      continue;
    }

    // 2. Organizer editing a cross-account invited occurrence sharing iCalUid + startIso
    if (
      isSelfOrganized &&
      cleanUid &&
      ev.iCalUid?.trim() === cleanUid &&
      ev.startIso === targetRecord.startIso
    ) {
      out.push({ record: ev, accessRole: cal.accessRole });
      continue;
    }

    // 3. Manually duplicated personal appointment across writable own accounts
    if (
      canMatchDuplicates &&
      googleCalId !== "primary" &&
      ev.isAllDay === targetRecord.isAllDay &&
      ev.startIso === targetRecord.startIso &&
      ev.endIso === targetRecord.endIso
    ) {
      const evTitle = ev.title.replace(/\s+/g, " ").trim().toLowerCase();
      const evOrg = ev.organizerEmail?.trim().toLowerCase() || "";
      const distinctUrls =
        Boolean(targetRecord.conferenceUrl) &&
        Boolean(ev.conferenceUrl) &&
        targetRecord.conferenceUrl !== ev.conferenceUrl;
      if (
        evTitle === normTitle &&
        (!evOrg || ownedEmails.has(evOrg)) &&
        !distinctUrls
      ) {
        out.push({ record: ev, accessRole: cal.accessRole });
      }
    }
  }

  return out;
}

export interface DayRolloverHorizonCheck {
  prevTodayKey: string;
  nextTodayKey: string;
  activeRange: Pick<DateHorizonRange, "rangeStartKey" | "rangeEndKey">;
  hasActiveOverlay: boolean;
}

/**
 * Returns true when midnight crossed while the user was viewing today's horizon (with no modal open)
 * and the new calendar day stepped outside the previously rendered range (e.g. Day view overnight,
 * or Week view rolling over from Saturday night to Sunday morning).
 */
export function shouldAdvanceHorizonOnDayRollover(
  input: DayRolloverHorizonCheck,
): boolean {
  if (input.prevTodayKey === input.nextTodayKey || input.hasActiveOverlay) {
    return false;
  }
  const wasViewingPreviousToday =
    input.prevTodayKey >= input.activeRange.rangeStartKey &&
    input.prevTodayKey <= input.activeRange.rangeEndKey;
  if (!wasViewingPreviousToday) {
    return false;
  }
  const nextTodayStillInRange =
    input.nextTodayKey >= input.activeRange.rangeStartKey &&
    input.nextTodayKey <= input.activeRange.rangeEndKey;
  return !nextTodayStillInRange;
}

export interface AppViewScrollCheck {
  isClientMounted: boolean;
  viewMode: CalendarViewMode;
  activeOverlay: ActiveOverlay;
  selectedMergeKey: string | null;
  isGridPointerDown: boolean;
}

/**
 * Determines whether opening, focusing, or switching back to davecal should bring
 * the current-time red line into view (skipping Month view, active overlays/selections,
 * and in-flight pointer clicks directly onto an unfocused calendar grid).
 */
export function shouldScrollCurrentTimeOnAppView(
  input: AppViewScrollCheck,
): boolean {
  if (!input.isClientMounted || input.viewMode === "month") {
    return false;
  }
  if (input.activeOverlay !== "none" || input.selectedMergeKey !== null) {
    return false;
  }
  if (input.isGridPointerDown) {
    return false;
  }
  return true;
}

export interface DragTargetBaselineSnapshot {
  eventId: string;
  accountId: string;
  subCalendarId: string;
  participation: MergedAccountParticipation;
  participationKey: string;
  isExplicitPin: boolean;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  etag: string | null;
  recurringEventId: string | null;
  iCalUid: string | null;
}

export type ResolveEventDragTargetFailureReason =
  | "ghost"
  | "stale-pin"
  | "read-only"
  | "optimistic-pending"
  | "missing-record"
  | "surface-mismatch"
  | "in-flight"
  | "series-in-flight";

export type ResolveEventDragTargetResult =
  | {
      ok: true;
      participation: MergedAccountParticipation;
      rawRecord: CalendarEventRecord;
      baseline: DragTargetBaselineSnapshot;
      affectedIds: string[];
      seriesKeys: string[];
    }
  | {
      ok: false;
      reason: ResolveEventDragTargetFailureReason;
      silent?: boolean;
      message?: string;
    };

export function collectRecurringSeriesLockKeys(
  records: readonly Pick<
    CalendarEventRecord,
    "subCalendarId" | "recurringEventId" | "iCalUid"
  >[],
): string[] {
  const keys = new Set<string>();
  for (const rec of records) {
    if (!rec.recurringEventId) continue;
    keys.add(`${rec.subCalendarId}::series::${rec.recurringEventId}`);
    const cleanUid = rec.iCalUid?.trim() || "";
    if (cleanUid) {
      keys.add(`uid-series::${cleanUid}`);
    }
  }
  return Array.from(keys);
}

export interface ResolveEventDragTargetParams {
  event: MergedCalendarEvent;
  expectedTimeGridSurface?: "timed" | "banner";
  events: readonly CalendarEventRecord[];
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  selectedMergeKey: string | null;
  pinnedParticipationKey: string | null;
  isExplicitParticipationPin: boolean;
  inFlightEventIds: ReadonlySet<string>;
  inFlightSeriesKeys: ReadonlySet<string>;
  ghostMergeKey?: string;
}

/**
 * Resolves the authoritative writable `CalendarEventRecord` and baseline snapshot for a drag-reschedule:
 * 1) Rejects synthetic ghost drafts.
 * 2) If the dragged event is currently selected with an explicit user-chosen participation pin,
 *    fails closed when that copy vanished or is read-only (never silently redirecting to another copy).
 * 3) Otherwise prefers an enabled, writable participation belonging to `event.organizerEmail`
 *    ahead of an automatically selected attendee copy, falling back to primary/first writable.
 * 4) Verifies raw-record existence, TimeGrid surface agreement, and shared event + recurring-series locks.
 */
export function resolveEventDragTarget(
  params: ResolveEventDragTargetParams,
): ResolveEventDragTargetResult {
  const ghostKey = params.ghostMergeKey ?? "__quick_create_ghost__";
  const { event } = params;
  if (event.mergeKey === ghostKey) {
    return { ok: false, reason: "ghost", silent: true };
  }

  const accountById = new Map(params.accounts.map((a) => [a.id, a]));
  const calendarById = new Map(params.calendars.map((c) => [c.id, c]));

  const isLiveWritable = (p: MergedAccountParticipation): boolean => {
    const acc = accountById.get(p.accountId);
    if (!acc || !acc.enabled) return false;
    const cal = calendarById.get(p.subCalendarId);
    const role = cal ? cal.accessRole : p.accessRole;
    return isWritableParticipationRole(role);
  };

  const isSameSelected = params.selectedMergeKey === event.mergeKey;
  const hasExplicitPin =
    isSameSelected &&
    params.isExplicitParticipationPin &&
    params.pinnedParticipationKey !== null;

  let chosen: MergedAccountParticipation | undefined;
  let chosenByExplicitPin = false;

  if (hasExplicitPin) {
    const pinned = event.participations.find(
      (p) => getParticipationKey(p) === params.pinnedParticipationKey,
    );
    if (!pinned) {
      return {
        ok: false,
        reason: "stale-pin",
        message: "Selected calendar copy is no longer available",
      };
    }
    if (!isLiveWritable(pinned)) {
      return {
        ok: false,
        reason: "read-only",
        message: "This calendar event is read-only",
      };
    }
    chosen = pinned;
    chosenByExplicitPin = true;
  } else {
    const writableList = event.participations.filter(isLiveWritable);
    if (writableList.length === 0) {
      return {
        ok: false,
        reason: "read-only",
        message: "This calendar event is read-only",
      };
    }

    const organizerLower = event.organizerEmail?.trim().toLowerCase() || null;
    const organizerWritable = organizerLower
      ? writableList.filter((p) => p.email.trim().toLowerCase() === organizerLower)
      : [];

    if (organizerWritable.length > 0) {
      const pinnedOrg =
        isSameSelected && params.pinnedParticipationKey
          ? organizerWritable.find(
              (p) => getParticipationKey(p) === params.pinnedParticipationKey,
            )
          : undefined;
      chosen =
        pinnedOrg ??
        organizerWritable.find((p) => p.eventId === event.primaryEventId) ??
        organizerWritable[0];
    } else {
      const pinnedWritable =
        isSameSelected && params.pinnedParticipationKey
          ? writableList.find(
              (p) => getParticipationKey(p) === params.pinnedParticipationKey,
            )
          : undefined;
      chosen =
        pinnedWritable ??
        writableList.find((p) => p.eventId === event.primaryEventId) ??
        writableList[0];
    }
  }

  if (!chosen) {
    return {
      ok: false,
      reason: "read-only",
      message: "This calendar event is read-only",
    };
  }

  if (chosen.eventId.startsWith("optimistic-")) {
    return {
      ok: false,
      reason: "optimistic-pending",
      message: "Event is still saving; try again in a moment",
    };
  }

  const rawRecord = params.events.find(
    (e) =>
      e.id === chosen!.eventId && e.deletedAt === null && e.status !== "cancelled",
  );
  if (!rawRecord) {
    return {
      ok: false,
      reason: "missing-record",
      message: "Selected calendar copy is no longer in local cache",
    };
  }

  if (
    params.expectedTimeGridSurface !== undefined &&
    !doesTimingMatchTimeGridSurface(rawRecord, params.expectedTimeGridSurface)
  ) {
    return {
      ok: false,
      reason: "surface-mismatch",
      message: "Calendar copies have different durations; use Edit to reschedule",
    };
  }

  const siblings = findSiblingCachedEventRecords({
    targetRecord: rawRecord,
    events: params.events,
    calendars: params.calendars,
    accounts: params.accounts,
  });
  const allRecords = [rawRecord, ...siblings.map((s) => s.record)];
  const affectedIds = allRecords.map((r) => r.id);
  const seriesKeys = collectRecurringSeriesLockKeys(allRecords);

  if (affectedIds.some((id) => params.inFlightEventIds.has(id))) {
    return {
      ok: false,
      reason: "in-flight",
      message: "Please wait for the current event update to finish",
    };
  }
  if (seriesKeys.some((key) => params.inFlightSeriesKeys.has(key))) {
    return {
      ok: false,
      reason: "series-in-flight",
      message: "Another move for this recurring series is still saving",
    };
  }

  return {
    ok: true,
    participation: chosen,
    rawRecord,
    affectedIds,
    seriesKeys,
    baseline: {
      eventId: rawRecord.id,
      accountId: rawRecord.accountId,
      subCalendarId: rawRecord.subCalendarId,
      participation: chosen,
      participationKey: getParticipationKey(chosen),
      isExplicitPin: chosenByExplicitPin,
      startIso: rawRecord.startIso,
      endIso: rawRecord.endIso,
      isAllDay: rawRecord.isAllDay,
      etag: rawRecord.etag,
      recurringEventId: rawRecord.recurringEventId,
      iCalUid: rawRecord.iCalUid,
    },
  };
}

export function hasRecurringDestinationCollision(params: {
  movingRecords: readonly CalendarEventRecord[];
  nextStartIso: string;
  events: readonly CalendarEventRecord[];
}): boolean {
  const movingIds = new Set(params.movingRecords.map((r) => r.id));
  const recurringMoving = params.movingRecords.filter(
    (r) => r.recurringEventId !== null,
  );
  if (recurringMoving.length === 0) {
    return false;
  }

  const nextStartMs = Date.parse(params.nextStartIso);
  const nextStartDateKey = params.nextStartIso.trim().slice(0, 10);

  for (const moving of recurringMoving) {
    const movingUid = moving.iCalUid?.trim() || "";
    const destMergeKey = computeEventMergeKey({
      iCalUid: moving.iCalUid,
      eventId: moving.id,
      startIso: params.nextStartIso,
      isAllDay: moving.isAllDay,
    });

    for (const other of params.events) {
      if (
        movingIds.has(other.id) ||
        other.deletedAt !== null ||
        other.status === "cancelled"
      ) {
        continue;
      }

      const sameCalendarSeries =
        other.subCalendarId === moving.subCalendarId &&
        other.recurringEventId !== null &&
        other.recurringEventId === moving.recurringEventId;
      const otherUid = other.iCalUid?.trim() || "";
      const sameUidSeries = Boolean(movingUid) && otherUid === movingUid;

      if (!sameCalendarSeries && !sameUidSeries) {
        continue;
      }

      const otherMergeKey = computeEventMergeKey({
        iCalUid: other.iCalUid,
        eventId: other.id,
        startIso: other.startIso,
        isAllDay: other.isAllDay,
      });
      if (otherMergeKey === destMergeKey) {
        return true;
      }

      if (moving.isAllDay && other.isAllDay) {
        if (other.startIso.trim().slice(0, 10) === nextStartDateKey) {
          return true;
        }
      } else if (!moving.isAllDay && !other.isAllDay) {
        const otherStartMs = Date.parse(other.startIso);
        if (
          Number.isFinite(nextStartMs) &&
          Number.isFinite(otherStartMs) &&
          otherStartMs === nextStartMs
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

export type ValidateEventDragCommitResult =
  | {
      ok: true;
      liveRecord: CalendarEventRecord;
      siblings: Array<{ record: CalendarEventRecord; accessRole: string }>;
      affectedIds: string[];
      seriesKeys: string[];
    }
  | {
      ok: false;
      message: string;
    };

export function validateEventDragCommit(params: {
  baseline: DragTargetBaselineSnapshot;
  nextStartIso: string;
  nextEndIso: string;
  events: readonly CalendarEventRecord[];
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  inFlightEventIds: ReadonlySet<string>;
  inFlightSeriesKeys: ReadonlySet<string>;
}): ValidateEventDragCommitResult {
  const { baseline } = params;
  const liveRecord = params.events.find(
    (e) =>
      e.id === baseline.eventId &&
      e.deletedAt === null &&
      e.status !== "cancelled",
  );
  if (!liveRecord) {
    return { ok: false, message: "Event was removed while dragging" };
  }

  const account = params.accounts.find((a) => a.id === liveRecord.accountId);
  const calendar = params.calendars.find((c) => c.id === liveRecord.subCalendarId);
  if (!account || !account.enabled || !calendar || !isWritableParticipationRole(calendar.accessRole)) {
    return { ok: false, message: "This calendar event is read-only" };
  }

  if (
    liveRecord.etag !== baseline.etag ||
    liveRecord.startIso !== baseline.startIso ||
    liveRecord.endIso !== baseline.endIso ||
    liveRecord.isAllDay !== baseline.isAllDay
  ) {
    return {
      ok: false,
      message: "Event changed while dragging; move cancelled",
    };
  }

  const siblings = findSiblingCachedEventRecords({
    targetRecord: liveRecord,
    events: params.events,
    calendars: params.calendars,
    accounts: params.accounts,
  });
  const allRecords = [liveRecord, ...siblings.map((s) => s.record)];
  const affectedIds = allRecords.map((r) => r.id);
  const seriesKeys = collectRecurringSeriesLockKeys(allRecords);

  if (affectedIds.some((id) => params.inFlightEventIds.has(id))) {
    return {
      ok: false,
      message: "Please wait for the current event update to finish",
    };
  }
  if (seriesKeys.some((key) => params.inFlightSeriesKeys.has(key))) {
    return {
      ok: false,
      message: "Another move for this recurring series is still saving",
    };
  }

  if (
    hasRecurringDestinationCollision({
      movingRecords: allRecords,
      nextStartIso: params.nextStartIso,
      events: params.events,
    })
  ) {
    return {
      ok: false,
      message:
        "Another occurrence of this recurring event already starts at that time",
    };
  }

  return {
    ok: true,
    liveRecord,
    siblings,
    affectedIds,
    seriesKeys,
  };
}

export function resolveSurvivingSelectionMergeKey(
  record: CalendarEventRecord | null | undefined,
): string | null {
  if (!record || record.deletedAt !== null || record.status === "cancelled") {
    return null;
  }
  return computeEventMergeKey({
    iCalUid: record.iCalUid,
    eventId: record.id,
    startIso: record.startIso,
    isAllDay: record.isAllDay,
  });
}

export interface UnreconciledMoveLockGuard {
  kind: "uncertain-sync" | "pending-tombstone";
  accountId: string;
  eventId: string;
  postFailureVerifiedSyncSeq: number;
  resetEpoch: number;
}

/**
 * Determines whether a held post-failure move lock can be safely released:
 * - Always releases on cache reset or auth revocation (`resetEpoch` mismatch / `authRequired`).
 * - For `pending-tombstone` (after a `409` deleted-event conflict whose immediate `pullDeltas()` failed):
 *   releases once the deleted `eventId` is absent from `liveEvents` OR a verified account sync completes.
 * - For `uncertain-sync` (after a `404`/`5xx`/network failure where Google acceptance was uncertain):
 *   releases only once a verified `"synced"` provider sync + delta refresh initiated AFTER the failure completes.
 */
export function canReleaseUnreconciledMoveGuard(
  guard: UnreconciledMoveLockGuard,
  currentState: {
    currentResetEpoch: number;
    currentVerifiedSyncSeq: number;
    authRequired: boolean;
    liveEvents: readonly Pick<CalendarEventRecord, "id">[];
  },
): boolean {
  if (
    currentState.currentResetEpoch !== guard.resetEpoch ||
    currentState.authRequired
  ) {
    return true;
  }
  if (currentState.currentVerifiedSyncSeq > guard.postFailureVerifiedSyncSeq) {
    return true;
  }
  if (
    guard.kind === "pending-tombstone" &&
    !currentState.liveEvents.some((e) => e.id === guard.eventId)
  ) {
    return true;
  }
  return false;
}

export type IdleBuildReloadDecision =
  | { action: "none" }
  | { action: "defer"; targetBuildId: string }
  | { action: "reload"; targetBuildId: string };

export function shouldTriggerIdleBuildReload(params: {
  clientBuildId: string | null | undefined;
  serverBuildId: string | null | undefined;
  alreadyReloadedBuildId?: string | null | undefined;
  isBusy: boolean;
}): IdleBuildReloadDecision {
  const clientId = params.clientBuildId?.trim() ?? "";
  const serverId = params.serverBuildId?.trim() ?? "";
  if (!clientId || clientId === "dev" || !serverId || serverId === "dev") {
    return { action: "none" };
  }
  if (clientId === serverId) {
    return { action: "none" };
  }
  if ((params.alreadyReloadedBuildId?.trim() ?? "") === serverId) {
    return { action: "none" };
  }
  if (params.isBusy) {
    return { action: "defer", targetBuildId: serverId };
  }
  return { action: "reload", targetBuildId: serverId };
}
