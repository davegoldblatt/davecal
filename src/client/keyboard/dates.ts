import * as chrono from "chrono-node";
import type { CalendarViewMode, MergedCalendarEvent } from "../../types/calendar";

export interface CalendarDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

export interface ZonedDateTimeParts extends CalendarDateParts {
  hour: number;
  minute: number;
  second: number;
}

export interface ParsedDateJump {
  date: Date;
  dateKey: string;
  matchedText: string;
  formattedLabel: string;
}

const DEFAULT_N_DAYS = 4;
const MIN_N_DAYS = 2;
const MAX_N_DAYS = 7;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * Resolve an explicit IANA timezone or fall back to the runtime's local timezone.
 */
export function resolveDisplayTimeZone(timeZone?: string): string {
  if (timeZone && timeZone.trim().length > 0) {
    try {
      getPartsFormatter(timeZone);
      return timeZone;
    } catch {
      // Fall back to runtime timezone if caller passes an invalid zone identifier.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * Clamp N-day view span to the supported 2..7 day horizon range.
 */
export function clampNDays(nDays?: number): number {
  if (typeof nDays !== "number" || !Number.isFinite(nDays)) {
    return DEFAULT_N_DAYS;
  }
  return Math.min(MAX_N_DAYS, Math.max(MIN_N_DAYS, Math.trunc(nDays)));
}

/**
 * Extract wall-clock calendar date and time parts for an instant in a target IANA timezone.
 */
export function getZonedDateParts(date: Date, timeZone?: string): ZonedDateTimeParts {
  const tz = resolveDisplayTimeZone(timeZone);
  const parts = getPartsFormatter(tz).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayPeriod: string | undefined;

  for (const part of parts) {
    if (part.type === "dayPeriod") {
      dayPeriod = part.value;
      continue;
    }
    const val = Number(part.value);
    if (part.type === "year") year = val;
    else if (part.type === "month") month = val;
    else if (part.type === "day") day = val;
    else if (part.type === "hour") hour = val === 24 ? 0 : val;
    else if (part.type === "minute") minute = val;
    else if (part.type === "second") second = val;
  }
  if (dayPeriod) {
    const lower = dayPeriod.trim().toLowerCase();
    if (lower.startsWith("p") && hour >= 1 && hour <= 11) hour += 12;
    else if (lower.startsWith("a") && hour === 12) hour = 0;
  }

  return { year, month, day, hour, minute, second };
}

/**
 * Format calendar parts as an ISO date key (YYYY-MM-DD).
 */
export function formatDateKey(parts: CalendarDateParts): string {
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Parse a leading YYYY-MM-DD date prefix cleanly without timezone shifting.
 */
export function parseDateKey(dateKey: string): CalendarDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateKey.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return { year, month, day };
}

/**
 * Number of days in a 1-indexed Gregorian month.
 */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Convert a calendar date to 12:00:00 wall-clock time in the target timezone.
 * Using noon avoids midnight DST gaps while preserving the exact date when formatted in `timeZone`.
 */
export function zonedNoonToDate(parts: CalendarDateParts, timeZone?: string): Date {
  const tz = resolveDisplayTimeZone(timeZone);
  const desiredUtcMs = Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0);
  let guessMs = desiredUtcMs;

  for (let i = 0; i < 3; i++) {
    const actual = getZonedDateParts(new Date(guessMs), tz);
    const actualUtcMs = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second
    );
    const diffMs = desiredUtcMs - actualUtcMs;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }

  return new Date(guessMs);
}

/**
 * Add Gregorian calendar days without DST hour-length drift.
 */
export function addCalendarDays(parts: CalendarDateParts, deltaDays: number): CalendarDateParts {
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

/**
 * Add calendar months while clamping end-of-month dates (e.g., Jan 31 + 1m -> Feb 28/29).
 */
export function addCalendarMonths(parts: CalendarDateParts, deltaMonths: number): CalendarDateParts {
  const totalMonths = parts.year * 12 + (parts.month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(parts.day, daysInMonth(targetYear, targetMonth));
  return {
    year: targetYear,
    month: targetMonth,
    day: clampedDay,
  };
}

/**
 * Step an anchor date forward or backward by one full calendar view horizon.
 */
export function stepAnchorDate(
  anchorDate: Date,
  viewMode: CalendarViewMode,
  direction: -1 | 1,
  options?: { nDays?: number; timeZone?: string }
): Date {
  const tz = resolveDisplayTimeZone(options?.timeZone);
  const current = getZonedDateParts(anchorDate, tz);

  let next: CalendarDateParts;
  if (viewMode === "day") {
    next = addCalendarDays(current, direction);
  } else if (viewMode === "nday") {
    next = addCalendarDays(current, direction * clampNDays(options?.nDays));
  } else if (viewMode === "week") {
    next = addCalendarDays(current, direction * 7);
  } else {
    next = addCalendarMonths(current, direction);
  }

  return zonedNoonToDate(next, tz);
}

/**
 * Format a date cleanly in the display timezone for human display (e.g., "Sun, Mar 14, 2027").
 */
export function formatDateLabel(date: Date, timeZone?: string): string {
  const tz = resolveDisplayTimeZone(timeZone);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

/**
 * Resolve an event's calendar date key in `timeZone`, preserving date-only all-day starts.
 */
export function resolveEventDateKey(event: MergedCalendarEvent, timeZone?: string): string {
  if (event.isAllDay) {
    const parsed = parseDateKey(event.startIso);
    if (parsed) {
      return formatDateKey(parsed);
    }
  }
  const startMs = Date.parse(event.startIso);
  const instant = Number.isFinite(startMs) ? new Date(startMs) : new Date();
  return formatDateKey(getZonedDateParts(instant, timeZone));
}

/**
 * Resolve an event's calendar anchor `Date` at noon in `timeZone`, safe for all-day and timed hits.
 */
export function resolveEventDate(event: MergedCalendarEvent, timeZone?: string): Date {
  const tz = resolveDisplayTimeZone(timeZone);
  const key = resolveEventDateKey(event, tz);
  const parts = parseDateKey(key);
  if (parts) {
    return zonedNoonToDate(parts, tz);
  }
  const startMs = Date.parse(event.startIso);
  return Number.isFinite(startMs) ? new Date(startMs) : new Date();
}

const ELAPSED_TIME_UNIT_REGEX =
  /^(?:in\s+(an?|half\s+an|\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec)|(?:(an?|half\s+an|\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec)\s+(ago|from\s+now|later)))$/i;

function parseUnitQuantity(rawQty: string): number | null {
  const lower = rawQty.trim().toLowerCase();
  if (lower === "a" || lower === "an") return 1;
  if (lower === "half an") return 0.5;
  const num = Number(lower);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function unitToMs(rawUnit: string): number {
  const u = rawUnit.toLowerCase();
  if (u.startsWith("h")) return 3_600_000;
  if (u.startsWith("m")) return 60_000;
  return 1_000;
}

function parsePureElapsedTimeOffsetMs(query: string): number | null {
  const match = ELAPSED_TIME_UNIT_REGEX.exec(query.trim());
  if (!match) return null;

  const isFutureIn = match[1] !== undefined;
  const qtyText = isFutureIn ? match[1] : match[3];
  const unitText = isFutureIn ? match[2] : match[4];
  const directionWord = isFutureIn ? "later" : match[5]?.toLowerCase() ?? "later";

  const qty = parseUnitQuantity(qtyText);
  if (qty === null) return null;

  const sign = directionWord === "ago" ? -1 : 1;
  return sign * qty * unitToMs(unitText);
}

/**
 * Parse natural-language date jump phrases via `chrono-node` in `timeZone`,
 * independent of host OS timezone and DST wall-clock gaps.
 */
export function parseNaturalDateJump(
  query: string,
  options?: { referenceDate?: Date; timeZone?: string }
): ParsedDateJump | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const tz = resolveDisplayTimeZone(options?.timeZone);
  const referenceDate = options?.referenceDate ?? new Date();

  // Pure elapsed offsets ("in 1 hour", "in 21 hours", "30 mins ago") must add exact
  // epoch milliseconds before projecting into `tz` so host OS DST transitions never shift them.
  const directElapsedMs = parsePureElapsedTimeOffsetMs(trimmed);
  if (directElapsedMs !== null) {
    const targetInstant = new Date(referenceDate.getTime() + directElapsedMs);
    const zonedParts = getZonedDateParts(targetInstant, tz);
    const date = zonedNoonToDate(zonedParts, tz);
    return {
      date,
      dateKey: formatDateKey(zonedParts),
      matchedText: trimmed,
      formattedLabel: formatDateLabel(date, tz),
    };
  }

  // chrono-node treats "previous Tuesday" / "prev Tue" as a forward weekday match;
  // normalizing to "last" makes explicit past cues resolve backward reliably.
  const normalized = trimmed.replace(/\b(previous|prev)\b/gi, "last");
  const hasExplicitPastCue = /\b(last|ago|yesterday)\b/i.test(normalized);
  const parseOptions = { forwardDate: !hasExplicitPastCue };

  // Check instant-relative expressions (e.g., "2 hours and 15 mins ago") using a
  // DST-free UTC-anchor reference so host `.setHours()` calls never absorb a DST shift.
  const instantProbe = chrono.parse(normalized, referenceDate, parseOptions)[0];
  if (instantProbe && instantProbe.tags().has("result/relativeDateAndTime")) {
    const neutralRef = new Date(Date.UTC(2026, 0, 15, 12, 0, 0));
    const neutralMatch = chrono.parse(normalized, neutralRef, parseOptions)[0];
    const elapsedDeltaMs = neutralMatch
      ? neutralMatch.date().getTime() - neutralRef.getTime()
      : instantProbe.date().getTime() - referenceDate.getTime();
    const targetInstant = new Date(referenceDate.getTime() + elapsedDeltaMs);
    if (Number.isNaN(targetInstant.getTime())) return null;
    const zonedParts = getZonedDateParts(targetInstant, tz);
    const date = zonedNoonToDate(zonedParts, tz);
    return {
      date,
      dateKey: formatDateKey(zonedParts),
      matchedText: instantProbe.text,
      formattedLabel: formatDateLabel(date, tz),
    };
  }

  // Evaluate calendar-date expressions relative to noon wall-clock in `tz`
  // so 2am host DST jumps cannot advance the anchor calendar day.
  const refParts = getZonedDateParts(referenceDate, tz);
  const wallNoonRef = new Date(refParts.year, refParts.month - 1, refParts.day, 12, 0, 0);
  const match = chrono.parse(normalized, wallNoonRef, parseOptions)[0];
  if (!match) return null;

  const parsedYear = match.start.get("year");
  const parsedMonth = match.start.get("month");
  const parsedDay = match.start.get("day");

  let targetParts: CalendarDateParts;
  if (parsedYear !== null && parsedMonth !== null && parsedDay !== null) {
    targetParts = { year: parsedYear, month: parsedMonth, day: parsedDay };
  } else {
    const fallback = match.date();
    if (Number.isNaN(fallback.getTime())) return null;
    targetParts = {
      year: fallback.getFullYear(),
      month: fallback.getMonth() + 1,
      day: fallback.getDate(),
    };
  }

  const date = zonedNoonToDate(targetParts, tz);
  return {
    date,
    dateKey: formatDateKey(targetParts),
    matchedText: match.text,
    formattedLabel: formatDateLabel(date, tz),
  };
}
