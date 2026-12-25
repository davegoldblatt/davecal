import type { CalendarViewMode } from "../../types/calendar";

export interface DateKeyParts {
  year: number;
  month: number;
  day: number;
}

export interface ZonedDateTimeParts extends DateKeyParts {
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
  minuteOfDay: number;
}

export interface CalendarDayColumn {
  dateKey: string;
  dayStartMs: number;
  nextDayStartMs: number;
  isToday: boolean;
  isCurrentMonth: boolean;
  dayOfWeek: number;
  weekdayShort: string;
  dayNumber: number;
  monthShort: string;
  fullLabel: string;
}

export interface DateHorizonRange {
  mode: CalendarViewMode;
  nDays: number;
  weekStartsOn: 0 | 1;
  timeZone: string;
  anchorDateKey: string;
  rangeStartKey: string;
  rangeEndKey: string;
  rangeStartMs: number;
  rangeEndMs: number;
  days: CalendarDayColumn[];
  weeks: CalendarDayColumn[][];
}

export interface BuildDateRangeOptions {
  mode: CalendarViewMode;
  anchorDate: Date | string;
  nDays?: number;
  weekStartsOn?: 0 | 1;
  timeZone?: string;
  todayKey?: string;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEADING_DATE_KEY_RE = /^(\d{4}-\d{2}-\d{2})/;
const WEEKDAY_SHORT_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_SHORT_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();
const tzAbbrevFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zonedFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * Returns the runtime's default IANA timezone identifier, falling back to UTC.
 */
export function getDefaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Returns a short human-readable timezone abbreviation (e.g. "PST", "UTC") for a given instant.
 */
export function getTimeZoneShortName(timeZone: string, epochMs = Date.now()): string {
  try {
    let formatter = tzAbbrevFormatterCache.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "short",
      });
      tzAbbrevFormatterCache.set(timeZone, formatter);
    }
    const part = formatter
      .formatToParts(new Date(epochMs))
      .find((entry) => entry.type === "timeZoneName");
    return part?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad4(value: number): string {
  return String(value).padStart(4, "0");
}

/**
 * Formats calendar parts into a canonical YYYY-MM-DD date key.
 */
export function formatDateKeyFromParts(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Parses a strict YYYY-MM-DD calendar date key into numeric components.
 */
export function parseDateKey(dateKey: string): DateKeyParts {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) {
    throw new Error(`Invalid YYYY-MM-DD date key: "${dateKey}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Out-of-range calendar date key: "${dateKey}"`);
  }
  return { year, month, day };
}

/**
 * Extracts a leading YYYY-MM-DD date key from a date-only string or ISO timestamp without timezone shifting.
 */
export function extractLeadingDateKey(value: string): string | null {
  const match = LEADING_DATE_KEY_RE.exec(value.trim());
  if (!match) {
    return null;
  }
  try {
    parseDateKey(match[1]);
    return match[1];
  } catch {
    return null;
  }
}

/**
 * Compares two YYYY-MM-DD keys lexicographically (-1, 0, 1).
 */
export function compareDateKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Adds a whole number of calendar days to a YYYY-MM-DD key in UTC-neutral calendar math.
 */
export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const next = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatDateKeyFromParts(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate()
  );
}

/**
 * Adds whole months to a YYYY-MM-DD key, clamping overflowing day-of-month (e.g. Jan 31 -> Feb 28).
 */
export function addMonthsToDateKey(dateKey: string, deltaMonths: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return formatDateKeyFromParts(targetYear, targetMonth, Math.min(day, daysInTargetMonth));
}

/**
 * Returns the signed whole-day delta (b - a) between two YYYY-MM-DD keys.
 */
export function diffDateKeys(a: string, b: string): number {
  const pa = parseDateKey(a);
  const pb = parseDateKey(b);
  const msA = Date.UTC(pa.year, pa.month - 1, pa.day);
  const msB = Date.UTC(pb.year, pb.month - 1, pb.day);
  return Math.round((msB - msA) / 86_400_000);
}

/**
 * Returns weekday index (0 = Sunday .. 6 = Saturday) for a YYYY-MM-DD key.
 */
export function getDayOfWeekFromDateKey(dateKey: string): number {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * Extracts wall-clock components in `timeZone` for an epoch millisecond timestamp.
 */
export function getZonedParts(epochMs: number, timeZone: string): ZonedDateTimeParts {
  const formatter = getZonedFormatter(timeZone);
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayPeriod: string | undefined;

  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
    else if (part.type === "dayPeriod") dayPeriod = part.value;
  }

  if (dayPeriod) {
    const lower = dayPeriod.trim().toLowerCase();
    if (lower.startsWith("p") && hour >= 1 && hour <= 11) {
      hour += 12;
    } else if (lower.startsWith("a") && hour === 12) {
      hour = 0;
    }
  }
  if (hour === 24) {
    hour = 0;
  }

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey: formatDateKeyFromParts(year, month, day),
    minuteOfDay: hour * 60 + minute + second / 60,
  };
}

/**
 * Formats an instant as a YYYY-MM-DD date key in `timeZone`.
 */
export function formatDateKeyInTimeZone(dateOrMs: Date | number, timeZone: string): string {
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  return getZonedParts(ms, timeZone).dateKey;
}

/**
 * Maps an instant to fractional wall-clock minutes [0, 1440) in `timeZone`.
 */
export function isoToWallClockMinutes(dateOrMs: string | number, timeZone: string): number {
  const ms = typeof dateOrMs === "number" ? dateOrMs : Date.parse(dateOrMs);
  const parts = getZonedParts(ms, timeZone);
  return parts.hour * 60 + parts.minute + parts.second / 60;
}

/**
 * Computes `timeZone` UTC offset in milliseconds at `epochMs` (positive east of UTC, negative west).
 */
export function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const wholeSecEpoch = Math.floor(epochMs / 1000) * 1000;
  return asUtc - wholeSecEpoch;
}

function isAtOrAfterWallTarget(
  parts: ZonedDateTimeParts,
  targetDateKey: string,
  targetMinuteOfDay: number
): boolean {
  const dateCmp = compareDateKeys(parts.dateKey, targetDateKey);
  if (dateCmp !== 0) {
    return dateCmp > 0;
  }
  return parts.minuteOfDay >= targetMinuteOfDay - 1e-6;
}

/**
 * Resolves a calendar date key + minuteOfDay in `timeZone` to an exact epoch millisecond timestamp.
 *
 * - For repeated fall-back DST hours, `disambiguate` selects `"earlier"` (default) or `"later"`.
 * - For skipped spring-forward gaps (including midnight jumps such as America/Santiago on 2026-09-06),
 *   resolves to the first valid post-transition instant on or after the requested wall time.
 */
export function zonedDateTimeToMs(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string,
  disambiguate: "earlier" | "later" = "earlier"
): number {
  const dayCarry = Math.floor(minuteOfDay / 1440);
  const normalizedMin = ((minuteOfDay % 1440) + 1440) % 1440;
  const normalizedDateKey = dayCarry === 0 ? dateKey : addDaysToDateKey(dateKey, dayCarry);

  const totalSeconds = Math.round(normalizedMin * 60);
  const carryDaysFromRounding = Math.floor(totalSeconds / 86_400);
  const secOfDay = totalSeconds % 86_400;
  const finalDateKey =
    carryDaysFromRounding === 0
      ? normalizedDateKey
      : addDaysToDateKey(normalizedDateKey, carryDaysFromRounding);

  const hour = Math.floor(secOfDay / 3600);
  const minute = Math.floor((secOfDay % 3600) / 60);
  const second = secOfDay % 60;
  const targetMin = hour * 60 + minute + second / 60;

  const { year, month, day } = parseDateKey(finalDateKey);
  const targetUtcLike = Date.UTC(year, month - 1, day, hour, minute, second);

  // Sample offsets across a +/-24h window to discover all offsets active near this wall time.
  const offsetProbeDeltas = [-24 * 3600_000, -12 * 3600_000, 0, 12 * 3600_000, 24 * 3600_000];
  const candidateOffsets = new Set<number>();
  for (const delta of offsetProbeDeltas) {
    candidateOffsets.add(getTimeZoneOffsetMs(targetUtcLike + delta, timeZone));
  }

  const exactMatches: number[] = [];
  for (const offsetMs of candidateOffsets) {
    const candidateMs = targetUtcLike - offsetMs;
    const p = getZonedParts(candidateMs, timeZone);
    if (
      p.dateKey === finalDateKey &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === second
    ) {
      exactMatches.push(candidateMs);
    }
  }

  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) => a - b);
    return disambiguate === "later" ? exactMatches[exactMatches.length - 1] : exactMatches[0];
  }

  // Spring-forward gap: binary-search to 1-second precision for the first valid instant at/after target.
  let lo = Math.floor((targetUtcLike - 24 * 3600_000) / 1000);
  let hi = Math.ceil((targetUtcLike + 24 * 3600_000) / 1000);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const p = getZonedParts(mid * 1000, timeZone);
    if (isAtOrAfterWallTarget(p, finalDateKey, targetMin)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo * 1000;
}

/**
 * Returns the exact first valid instant of `dateKey` in `timeZone` (00:00:00, or transition instant if midnight is skipped).
 */
export function zonedDayStartMs(dateKey: string, timeZone: string): number {
  return zonedDateTimeToMs(dateKey, 0, timeZone, "earlier");
}

/**
 * Converts a grid `(dateKey, minuteOfDay)` slot into a UTC ISO-8601 string.
 */
export function gridSlotToIso(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string,
  disambiguate: "earlier" | "later" = "earlier"
): string {
  return new Date(zonedDateTimeToMs(dateKey, minuteOfDay, timeZone, disambiguate)).toISOString();
}

/**
 * Adds elapsed minutes to an ISO timestamp, guaranteeing positive forward motion across DST.
 */
export function addMinutesToIso(startIso: string, durationMinutes: number): string {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) {
    throw new Error(`Invalid ISO timestamp: "${startIso}"`);
  }
  return new Date(startMs + durationMinutes * 60_000).toISOString();
}

/**
 * Normalizes an anchor Date or string (YYYY-MM-DD or ISO) into a YYYY-MM-DD date key in `timeZone`.
 */
export function resolveAnchorDateKey(anchorDate: Date | string, timeZone: string): string {
  if (typeof anchorDate === "string") {
    const trimmed = anchorDate.trim();
    if (DATE_KEY_RE.test(trimmed)) {
      parseDateKey(trimmed);
      return trimmed;
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return formatDateKeyInTimeZone(parsedMs, timeZone);
    }
    throw new Error(`Invalid anchor date: "${anchorDate}"`);
  }
  if (!Number.isFinite(anchorDate.getTime())) {
    throw new Error("Invalid anchor Date instance");
  }
  return formatDateKeyInTimeZone(anchorDate.getTime(), timeZone);
}

/**
 * Clamps N-Day window count into the supported 2..7 range.
 */
export function clampNDays(nDays: number | undefined): number {
  if (nDays === undefined || !Number.isFinite(nDays)) {
    return 4;
  }
  return Math.max(2, Math.min(7, Math.trunc(nDays)));
}

function buildDayColumn(
  dateKey: string,
  timeZone: string,
  todayKey: string,
  anchorMonth: number
): CalendarDayColumn {
  const { month, day } = parseDateKey(dateKey);
  const dayOfWeek = getDayOfWeekFromDateKey(dateKey);
  const weekdayShort = WEEKDAY_SHORT_NAMES[dayOfWeek];
  const monthShort = MONTH_SHORT_NAMES[month - 1];
  const dayStartMs = zonedDayStartMs(dateKey, timeZone);
  const nextDayStartMs = zonedDayStartMs(addDaysToDateKey(dateKey, 1), timeZone);

  return {
    dateKey,
    dayStartMs,
    nextDayStartMs,
    isToday: dateKey === todayKey,
    isCurrentMonth: month === anchorMonth,
    dayOfWeek,
    weekdayShort,
    dayNumber: day,
    monthShort,
    fullLabel: `${weekdayShort}, ${monthShort} ${day}`,
  };
}

/**
 * Generates visible day columns and week rows for `day`, `nday` (2-7), `week`, or `month` horizons.
 */
export function buildDateRange(options: BuildDateRangeOptions): DateHorizonRange {
  const timeZone = options.timeZone ?? getDefaultTimeZone();
  const weekStartsOn: 0 | 1 = options.weekStartsOn ?? 0;
  const nDays = clampNDays(options.nDays);
  const anchorDateKey = resolveAnchorDateKey(options.anchorDate, timeZone);
  const todayKey = options.todayKey ?? formatDateKeyInTimeZone(Date.now(), timeZone);
  const anchorParts = parseDateKey(anchorDateKey);

  let rangeStartKey: string;
  let totalDays: number;

  if (options.mode === "day") {
    rangeStartKey = anchorDateKey;
    totalDays = 1;
  } else if (options.mode === "nday") {
    rangeStartKey = anchorDateKey;
    totalDays = nDays;
  } else if (options.mode === "week") {
    const dow = getDayOfWeekFromDateKey(anchorDateKey);
    const offsetFromStart = (dow - weekStartsOn + 7) % 7;
    rangeStartKey = addDaysToDateKey(anchorDateKey, -offsetFromStart);
    totalDays = 7;
  } else {
    const firstOfMonth = formatDateKeyFromParts(anchorParts.year, anchorParts.month, 1);
    const firstDow = getDayOfWeekFromDateKey(firstOfMonth);
    const leadingDays = (firstDow - weekStartsOn + 7) % 7;
    rangeStartKey = addDaysToDateKey(firstOfMonth, -leadingDays);

    const daysInMonth = new Date(Date.UTC(anchorParts.year, anchorParts.month, 0)).getUTCDate();
    const rawCellCount = leadingDays + daysInMonth;
    // Ensure Month view always renders at least 5 week rows (e.g. Feb 2026 Sun-start -> 5 rows instead of 4).
    totalDays = Math.max(35, Math.ceil(rawCellCount / 7) * 7);
  }

  const days: CalendarDayColumn[] = [];
  for (let i = 0; i < totalDays; i++) {
    const key = addDaysToDateKey(rangeStartKey, i);
    days.push(buildDayColumn(key, timeZone, todayKey, anchorParts.month));
  }

  const weeks: CalendarDayColumn[][] = [];
  if (options.mode === "month") {
    for (let i = 0; i < days.length; i += 7) {
      weeks.push(days.slice(i, i + 7));
    }
  } else {
    weeks.push(days);
  }

  const rangeEndKey = days[days.length - 1].dateKey;
  const rangeStartMs = days[0].dayStartMs;
  const rangeEndMs = days[days.length - 1].nextDayStartMs;

  return {
    mode: options.mode,
    nDays,
    weekStartsOn,
    timeZone,
    anchorDateKey,
    rangeStartKey,
    rangeEndKey,
    rangeStartMs,
    rangeEndMs,
    days,
    weeks,
  };
}

/**
 * Steps an anchor date key backward (-1) or forward (+1) by one view horizon.
 */
export function stepAnchorDateKey(
  anchorDateKey: string,
  mode: CalendarViewMode,
  direction: -1 | 1,
  nDays?: number
): string {
  if (mode === "day") {
    return addDaysToDateKey(anchorDateKey, direction);
  }
  if (mode === "nday") {
    return addDaysToDateKey(anchorDateKey, direction * clampNDays(nDays));
  }
  if (mode === "week") {
    return addDaysToDateKey(anchorDateKey, direction * 7);
  }
  return addMonthsToDateKey(anchorDateKey, direction);
}
