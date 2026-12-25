export const MAX_DISPLAY_TIMEZONES = 5;

export interface WorkingHoursConfig {
  startHour: number;
  endHour: number;
}

export const DEFAULT_WORKING_HOURS: WorkingHoursConfig = {
  startHour: 9,
  endHour: 18,
};

export interface TimeZoneOption {
  timeZone: string;
  label: string;
  region: string;
}

export const COMMON_TIMEZONES: readonly TimeZoneOption[] = [
  { timeZone: "America/Los_Angeles", label: "PT", region: "San Francisco / LA" },
  { timeZone: "America/Denver", label: "MT", region: "Denver" },
  { timeZone: "America/Chicago", label: "CT", region: "Chicago / Austin" },
  { timeZone: "America/New_York", label: "ET", region: "New York" },
  { timeZone: "America/Toronto", label: "ET", region: "Toronto" },
  { timeZone: "America/Sao_Paulo", label: "BRT", region: "São Paulo" },
  { timeZone: "Europe/London", label: "GMT/BST", region: "London" },
  { timeZone: "Europe/Berlin", label: "CET/CEST", region: "Berlin" },
  { timeZone: "Europe/Paris", label: "CET/CEST", region: "Paris" },
  { timeZone: "Asia/Dubai", label: "GST", region: "Dubai" },
  { timeZone: "Asia/Kolkata", label: "IST", region: "Bengaluru / Mumbai" },
  { timeZone: "Asia/Kathmandu", label: "NPT", region: "Kathmandu" },
  { timeZone: "Asia/Singapore", label: "SGT", region: "Singapore" },
  { timeZone: "Asia/Tokyo", label: "JST", region: "Tokyo" },
  { timeZone: "Australia/Sydney", label: "AEST/AEDT", region: "Sydney" },
  { timeZone: "Pacific/Auckland", label: "NZST/NZDT", region: "Auckland" },
  { timeZone: "UTC", label: "UTC", region: "UTC" },
] as const;

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekdayShort: string;
  monthShort: string;
  dateKey: string;
  minuteOfDay: number;
}

export interface ZonedDayBounds {
  dateKey: string;
  timeZone: string;
  dayStartMs: number;
  dayEndMs: number;
  dayDurationMinutes: number;
}

export interface PrimaryMinuteInterval {
  startMinute: number;
  endMinute: number;
  startIso: string;
  endIso: string;
}

export interface UnitFractionRange {
  start: number;
  end: number;
}

export interface GutterZoneCell {
  timeZone: string;
  abbreviation: string;
  localDateKey: string;
  localHour: number;
  localMinute: number;
  localLabel: string;
  dayDelta: number;
  workingFractions: UnitFractionRange[];
  isWorkingHour: boolean;
}

export interface GutterHourRow {
  rowIndex: number;
  primaryStartIso: string;
  primaryHour: number;
  primaryMinute: number;
  primaryLabel: string;
  isNonexistentPrimaryHour: boolean;
  activeZoneCountInWorkHours: number;
  allZonesOverlap: boolean;
  overlapFractions: UnitFractionRange[];
  zones: GutterZoneCell[];
}

export interface WorkingHourOverlapResult {
  referenceDateYmd: string;
  primaryTimeZone: string;
  timeZones: string[];
  workingHours: WorkingHoursConfig;
  dayStartMs: number;
  dayEndMs: number;
  dayDurationMinutes: number;
  hasFullOverlap: boolean;
  totalOverlapMinutes: number;
  overlapIntervals: PrimaryMinuteInterval[];
  hourlyRows: GutterHourRow[];
}

interface CuratedZoneLabels {
  generic: string;
  standard: string;
  daylight: string;
}

const CURATED_ZONE_LABELS: Record<string, CuratedZoneLabels> = {
  "America/Los_Angeles": { generic: "PT", standard: "PST", daylight: "PDT" },
  "America/Vancouver": { generic: "PT", standard: "PST", daylight: "PDT" },
  "America/Tijuana": { generic: "PT", standard: "PST", daylight: "PDT" },
  "America/Denver": { generic: "MT", standard: "MST", daylight: "MDT" },
  "America/Edmonton": { generic: "MT", standard: "MST", daylight: "MDT" },
  "America/Phoenix": { generic: "MST", standard: "MST", daylight: "MST" },
  "America/Chicago": { generic: "CT", standard: "CST", daylight: "CDT" },
  "America/Winnipeg": { generic: "CT", standard: "CST", daylight: "CDT" },
  "America/New_York": { generic: "ET", standard: "EST", daylight: "EDT" },
  "America/Toronto": { generic: "ET", standard: "EST", daylight: "EDT" },
  "America/Detroit": { generic: "ET", standard: "EST", daylight: "EDT" },
  "America/Anchorage": { generic: "AKT", standard: "AKST", daylight: "AKDT" },
  "Pacific/Honolulu": { generic: "HT", standard: "HST", daylight: "HST" },
  "America/Sao_Paulo": { generic: "BRT", standard: "BRT", daylight: "BRST" },
  "Europe/London": { generic: "GMT", standard: "GMT", daylight: "BST" },
  "Europe/Berlin": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Paris": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Amsterdam": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Rome": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Madrid": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Zurich": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Stockholm": { generic: "CET", standard: "CET", daylight: "CEST" },
  "Europe/Athens": { generic: "EET", standard: "EET", daylight: "EEST" },
  "Europe/Helsinki": { generic: "EET", standard: "EET", daylight: "EEST" },
  "Asia/Dubai": { generic: "GST", standard: "GST", daylight: "GST" },
  "Asia/Kolkata": { generic: "IST", standard: "IST", daylight: "IST" },
  "Asia/Kathmandu": { generic: "NPT", standard: "NPT", daylight: "NPT" },
  "Asia/Singapore": { generic: "SGT", standard: "SGT", daylight: "SGT" },
  "Asia/Hong_Kong": { generic: "HKT", standard: "HKT", daylight: "HKT" },
  "Asia/Tokyo": { generic: "JST", standard: "JST", daylight: "JST" },
  "Asia/Seoul": { generic: "KST", standard: "KST", daylight: "KST" },
  "Australia/Sydney": { generic: "AEST", standard: "AEST", daylight: "AEDT" },
  "Australia/Melbourne": { generic: "AEST", standard: "AEST", daylight: "AEDT" },
  "Pacific/Auckland": { generic: "NZST", standard: "NZST", daylight: "NZDT" },
  UTC: { generic: "UTC", standard: "UTC", daylight: "UTC" },
  "Etc/UTC": { generic: "UTC", standard: "UTC", daylight: "UTC" },
};

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();
const shortTzFormatterCache = new Map<string, Intl.DateTimeFormat>();
const validityCache = new Map<string, boolean>();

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

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = partsFormatterCache.get(timeZone);
  if (!formatter) {
    // Use numeric 2-digit month without weekday so Apple NSDateFormatter in iOS Hermes
    // emits "MM/dd/yyyy, HH:mm:ss" rather than "EEE, MMM dd, yyyy 'at' HH:mm:ss"
    // (whose quoted 'at' literal shifts Hermes DateTimeFormatApple::formatToParts token indices).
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
    partsFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function normalizeFormatted24Hour(rawHour: number, dayPeriod?: string): number {
  if (dayPeriod) {
    const lower = dayPeriod.trim().toLowerCase();
    if (lower.startsWith("p") && rawHour >= 1 && rawHour <= 11) {
      return rawHour + 12;
    }
    if (lower.startsWith("a") && rawHour === 12) {
      return 0;
    }
  }
  return rawHour === 24 ? 0 : rawHour;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

export function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
  const match = DATE_KEY_RE.exec(dateKey.trim());
  if (!match) {
    throw new Error(`Invalid YYYY-MM-DD date key: "${dateKey}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() + 1 !== month ||
    utcCheck.getUTCDate() !== day
  ) {
    throw new Error(`Nonexistent calendar date: "${dateKey}"`);
  }
  return { year, month, day };
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatDateKey(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate()
  );
}

/**
 * Signed calendar-day delta: `targetDateKey - baseDateKey` (can be -2, -1, 0, +1, +2, etc.).
 */
export function diffDateKeysDays(targetDateKey: string, baseDateKey: string): number {
  const a = parseDateKey(targetDateKey);
  const b = parseDateKey(baseDateKey);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msA - msB) / 86_400_000);
}

export function formatDateKeyLabel(dateKey: string): string {
  const { year, month, day } = parseDateKey(dateKey);
  const weekday =
    WEEKDAY_SHORT_NAMES[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
  const monthShort = MONTH_SHORT_NAMES[month - 1] ?? "Jan";
  return `${weekday}, ${monthShort} ${day}`;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed) return false;
  const cached = validityCache.get(trimmed);
  if (cached !== undefined) return cached;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    validityCache.set(trimmed, true);
    return true;
  } catch {
    validityCache.set(trimmed, false);
    return false;
  }
}

/**
 * Normalizes 1..5 valid IANA timezones, deduplicated while keeping index 0 as primary.
 */
export function normalizeTimeZones(
  zones: readonly string[],
  primaryFallback = "UTC"
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of zones) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed) || !isValidIanaTimeZone(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_DISPLAY_TIMEZONES) break;
  }
  if (out.length === 0) {
    const fallback = isValidIanaTimeZone(primaryFallback) ? primaryFallback.trim() : "UTC";
    out.push(fallback);
  }
  return out;
}

export function addTimeZone(zones: readonly string[], timeZone: string): string[] {
  const normalized = normalizeTimeZones(zones);
  const trimmed = timeZone.trim();
  if (!isValidIanaTimeZone(trimmed) || normalized.includes(trimmed)) {
    return normalized;
  }
  if (normalized.length >= MAX_DISPLAY_TIMEZONES) {
    return normalized;
  }
  return [...normalized, trimmed];
}

export function removeTimeZone(zones: readonly string[], timeZone: string): string[] {
  const normalized = normalizeTimeZones(zones);
  const trimmed = timeZone.trim();
  if (normalized[0] === trimmed) {
    return normalized;
  }
  return normalized.filter((tz) => tz !== trimmed);
}

export function toggleTimeZone(zones: readonly string[], timeZone: string): string[] {
  const normalized = normalizeTimeZones(zones);
  const trimmed = timeZone.trim();
  if (!isValidIanaTimeZone(trimmed)) return normalized;
  if (normalized[0] === trimmed) return normalized;
  return normalized.includes(trimmed)
    ? removeTimeZone(normalized, trimmed)
    : addTimeZone(normalized, trimmed);
}

export function getZonedParts(epochMs: number, timeZone: string): ZonedDateTimeParts {
  const parts = getPartsFormatter(timeZone).formatToParts(new Date(epochMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayPeriod: string | undefined;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      case "dayPeriod":
        dayPeriod = part.value;
        break;
      default:
        break;
    }
  }

  hour = normalizeFormatted24Hour(hour, dayPeriod);
  const monthShort = MONTH_SHORT_NAMES[month - 1] ?? "Jan";
  const weekdayShort =
    WEEKDAY_SHORT_NAMES[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekdayShort,
    monthShort,
    dateKey: formatDateKey(year, month, day),
    minuteOfDay: hour * 60 + minute + second / 60,
  };
}

export function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const wholeSecEpoch = Math.floor(epochMs / 1000) * 1000;
  return asUtc - wholeSecEpoch;
}

export function formatUtcOffsetLabel(offsetMs: number): string {
  const totalMinutes = Math.round(offsetMs / 60_000);
  if (totalMinutes === 0) return "UTC";
  const sign = totalMinutes > 0 ? "+" : "-";
  const abs = Math.abs(totalMinutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return mins === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${pad2(mins)}`;
}

export function isDaylightSavingAt(epochMs: number, timeZone: string): boolean {
  const { year } = getZonedParts(epochMs, timeZone);
  const janOffset = getTimeZoneOffsetMs(Date.UTC(year, 0, 1, 12, 0, 0), timeZone);
  const julOffset = getTimeZoneOffsetMs(Date.UTC(year, 6, 1, 12, 0, 0), timeZone);
  if (janOffset === julOffset) return false;
  const current = getTimeZoneOffsetMs(epochMs, timeZone);
  return current === Math.max(janOffset, julOffset);
}

/**
 * Returns compact human-friendly timezone labels (e.g. PT/PDT/PST, ET/EDT/EST, GMT/BST, CET/CEST, SGT)
 * with a clean UTC offset fallback for arbitrary IANA zones.
 */
export function getTimezoneAbbreviation(
  timeZone: string,
  atMs: number,
  mode: "generic" | "instant" = "generic"
): string {
  const trimmed = timeZone.trim();
  const curated = CURATED_ZONE_LABELS[trimmed];
  if (curated) {
    if (mode === "generic") {
      // Non-US seasonal zones (London GMT/BST, Europe CET/CEST, Sydney AEST/AEDT) carry seasonal info cleanly.
      const dst = isDaylightSavingAt(atMs, trimmed);
      if (
        curated.generic === "PT" ||
        curated.generic === "ET" ||
        curated.generic === "CT" ||
        curated.generic === "MT" ||
        curated.generic === "AKT" ||
        curated.generic === "HT"
      ) {
        return curated.generic;
      }
      return dst ? curated.daylight : curated.standard;
    }
    return isDaylightSavingAt(atMs, trimmed) ? curated.daylight : curated.standard;
  }

  let shortFmt = shortTzFormatterCache.get(trimmed);
  if (!shortFmt) {
    shortFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      timeZoneName: "short",
    });
    shortTzFormatterCache.set(trimmed, shortFmt);
  }
  const shortName = shortFmt
    .formatToParts(new Date(atMs))
    .find((p) => p.type === "timeZoneName")?.value;

  if (shortName && !shortName.includes(" ")) {
    if (shortName === "GMT" && getTimeZoneOffsetMs(atMs, trimmed) === 0) {
      return "GMT";
    }
    if (shortName.startsWith("GMT+") || shortName.startsWith("GMT-")) {
      return shortName.replace(/^GMT/, "UTC");
    }
    return shortName;
  }
  return formatUtcOffsetLabel(getTimeZoneOffsetMs(atMs, trimmed));
}

function normalizeWallMinuteTarget(dateKey: string, minuteOfDay: number) {
  const dayCarry = Math.floor(minuteOfDay / 1440);
  const normalizedMin = ((minuteOfDay % 1440) + 1440) % 1440;
  const shiftedDateKey = dayCarry === 0 ? dateKey : addDaysToDateKey(dateKey, dayCarry);

  const totalSeconds = Math.round(normalizedMin * 60);
  const carryFromRound = Math.floor(totalSeconds / 86_400);
  const secOfDay = totalSeconds % 86_400;
  const finalDateKey =
    carryFromRound === 0 ? shiftedDateKey : addDaysToDateKey(shiftedDateKey, carryFromRound);

  const hour = Math.floor(secOfDay / 3600);
  const minute = Math.floor((secOfDay % 3600) / 60);
  const second = secOfDay % 60;
  return {
    finalDateKey,
    hour,
    minute,
    second,
    targetMinuteOfDay: hour * 60 + minute + second / 60,
  };
}

/**
 * Finds all real UTC timestamps matching a local wall clock `(dateKey, minuteOfDay)` in `timeZone`.
 * Returns 0 items for nonexistent spring-forward wall times, 1 normally, or 2 for fall-back repeated times.
 */
export function findMatchingWallInstants(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string
): number[] {
  const target = normalizeWallMinuteTarget(dateKey, minuteOfDay);
  const { year, month, day } = parseDateKey(target.finalDateKey);
  const targetUtcLike = Date.UTC(year, month - 1, day, target.hour, target.minute, target.second);
  const probeDeltas = [-24 * 3600_000, -12 * 3600_000, 0, 12 * 3600_000, 24 * 3600_000];
  const candidateOffsets = new Set<number>();
  for (const delta of probeDeltas) {
    candidateOffsets.add(getTimeZoneOffsetMs(targetUtcLike + delta, timeZone));
  }

  const matches: number[] = [];
  for (const offsetMs of candidateOffsets) {
    const candidateMs = targetUtcLike - offsetMs;
    const p = getZonedParts(candidateMs, timeZone);
    if (
      p.dateKey === target.finalDateKey &&
      p.hour === target.hour &&
      p.minute === target.minute &&
      p.second === target.second
    ) {
      matches.push(candidateMs);
    }
  }
  matches.sort((a, b) => a - b);
  return matches;
}

export function isAmbiguousLocalTime(epochMs: number, timeZone: string): boolean {
  const p = getZonedParts(epochMs, timeZone);
  return findMatchingWallInstants(p.dateKey, p.hour * 60 + p.minute, timeZone).length > 1;
}

function isAtOrAfterWallTarget(
  parts: ZonedDateTimeParts,
  targetDateKey: string,
  targetMinuteOfDay: number
): boolean {
  if (parts.dateKey !== targetDateKey) {
    return parts.dateKey > targetDateKey;
  }
  return parts.minuteOfDay >= targetMinuteOfDay - 1e-6;
}

/**
 * Resolves a local wall-clock `(dateKey, minuteOfDay)` in `timeZone` to UTC epoch ms.
 * When the wall time falls inside a spring-forward gap, returns the first valid instant at or after it.
 */
export function zonedWallTimeToUtcMs(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string,
  disambiguate: "earlier" | "later" = "earlier"
): number {
  const matches = findMatchingWallInstants(dateKey, minuteOfDay, timeZone);
  if (matches.length > 0) {
    return disambiguate === "later" ? matches[matches.length - 1] : matches[0];
  }

  const target = normalizeWallMinuteTarget(dateKey, minuteOfDay);
  const { year, month, day } = parseDateKey(target.finalDateKey);
  const targetUtcLike = Date.UTC(year, month - 1, day, target.hour, target.minute, target.second);

  let lo = Math.floor((targetUtcLike - 24 * 3600_000) / 1000);
  let hi = Math.ceil((targetUtcLike + 24 * 3600_000) / 1000);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const p = getZonedParts(mid * 1000, timeZone);
    if (isAtOrAfterWallTarget(p, target.finalDateKey, target.targetMinuteOfDay)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo * 1000;
}

/**
 * Resolves a local wall-clock `(dateKey, minuteOfDay)` strictly, returning `null` inside spring-forward gaps.
 */
export function zonedWallTimeToExactUtcMs(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string,
  disambiguate: "earlier" | "later" = "earlier"
): number | null {
  const matches = findMatchingWallInstants(dateKey, minuteOfDay, timeZone);
  if (matches.length === 0) return null;
  return disambiguate === "later" ? matches[matches.length - 1] : matches[0];
}

/**
 * Resolves a grid wall-clock drag `[startMinute, endMinute)` (`0 <= start < end <= 1440`) to exact instants.
 * - Entirely nonexistent spring-forward selections return `null`.
 * - Partial spring-forward selections (e.g. Lord Howe 02:00-03:00 where 02:30-03:00 exists) keep the valid part.
 * - Repeated fall-back hours use one consistent occurrence (`disambiguate`) for both endpoints, preventing 75m inflation.
 */
export function resolveWallRangeToMs(
  dateKey: string,
  startMinute: number,
  endMinute: number,
  timeZone: string,
  disambiguate: "earlier" | "later" = "earlier"
): { startMs: number; endMs: number } | null {
  if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute) || endMinute <= startMinute) {
    return null;
  }
  const clampedStart = Math.max(0, Math.min(1440, startMinute));
  const clampedEnd = Math.max(0, Math.min(1440, endMinute));
  if (clampedEnd <= clampedStart) return null;

  const startMatches = findMatchingWallInstants(dateKey, clampedStart, timeZone);
  const startMs =
    startMatches.length > 0
      ? disambiguate === "later"
        ? startMatches[startMatches.length - 1]
        : startMatches[0]
      : zonedWallTimeToUtcMs(dateKey, clampedStart, timeZone, disambiguate);

  let endMs: number;
  if (clampedEnd === 1440) {
    endMs = zonedWallTimeToUtcMs(addDaysToDateKey(dateKey, 1), 0, timeZone, "earlier");
  } else {
    const endMatches = findMatchingWallInstants(dateKey, clampedEnd, timeZone);
    const prevMinuteMatches = findMatchingWallInstants(dateKey, clampedEnd - 1, timeZone);

    if (
      disambiguate === "earlier" &&
      endMatches.length === 1 &&
      prevMinuteMatches.length > 1 &&
      prevMinuteMatches[0] + 60_000 > startMs
    ) {
      // Closing boundary of the repeated fall-back hour (e.g. 0:45-2:00 or 1:45-2:00 in occurrence 1 ends at 1:00am PST).
      endMs = prevMinuteMatches[0] + 60_000;
    } else if (endMatches.length > 0) {
      endMs =
        disambiguate === "later" ? endMatches[endMatches.length - 1] : endMatches[0];
    } else {
      endMs = zonedWallTimeToUtcMs(dateKey, clampedEnd, timeZone, disambiguate);
    }
  }

  if (endMs <= startMs) return null;
  return { startMs, endMs };
}

export function getZonedDayBoundsMs(dateKey: string, timeZone: string): ZonedDayBounds {
  const dayStartMs = zonedWallTimeToUtcMs(dateKey, 0, timeZone, "earlier");
  const dayEndMs = zonedWallTimeToUtcMs(addDaysToDateKey(dateKey, 1), 0, timeZone, "earlier");
  return {
    dateKey,
    timeZone,
    dayStartMs,
    dayEndMs,
    dayDurationMinutes: Math.round((dayEndMs - dayStartMs) / 60_000),
  };
}

interface MsInterval {
  startMs: number;
  endMs: number;
}

function mergeMsIntervals(intervals: MsInterval[]): MsInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: MsInterval[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, curr.endMs);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function intersectMsIntervalLists(a: MsInterval[], b: MsInterval[]): MsInterval[] {
  const out: MsInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const startMs = Math.max(a[i].startMs, b[j].startMs);
    const endMs = Math.min(a[i].endMs, b[j].endMs);
    if (startMs < endMs) {
      out.push({ startMs, endMs });
    }
    if (a[i].endMs < b[j].endMs) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

function clipToWindow(intervals: MsInterval[], windowStartMs: number, windowEndMs: number): MsInterval[] {
  const out: MsInterval[] = [];
  for (const iv of intervals) {
    const startMs = Math.max(iv.startMs, windowStartMs);
    const endMs = Math.min(iv.endMs, windowEndMs);
    if (startMs < endMs) {
      out.push({ startMs, endMs });
    }
  }
  return out;
}

function toFractions(intervals: MsInterval[], rowStartMs: number, rowEndMs: number): UnitFractionRange[] {
  const rowSpan = rowEndMs - rowStartMs;
  if (rowSpan <= 0) return [];
  return clipToWindow(intervals, rowStartMs, rowEndMs).map((iv) => ({
    start: (iv.startMs - rowStartMs) / rowSpan,
    end: (iv.endMs - rowStartMs) / rowSpan,
  }));
}

function collectWorkingIntervalsForZone(
  timeZone: string,
  dayStartMs: number,
  dayEndMs: number,
  workingHours: WorkingHoursConfig
): MsInterval[] {
  const startLocalDate = getZonedParts(dayStartMs, timeZone).dateKey;
  const endLocalDate = getZonedParts(Math.max(dayStartMs, dayEndMs - 1), timeZone).dateKey;

  const candidateDates: string[] = [];
  let cursor = addDaysToDateKey(startLocalDate, -1);
  const stopAfter = addDaysToDateKey(endLocalDate, 1);
  while (cursor <= stopAfter) {
    candidateDates.push(cursor);
    cursor = addDaysToDateKey(cursor, 1);
  }

  const startMin = workingHours.startHour * 60;
  const endMin = workingHours.endHour * 60;
  const raw: MsInterval[] = [];

  for (const localDate of candidateDates) {
    const startMs = zonedWallTimeToUtcMs(localDate, startMin, timeZone, "earlier");
    const endMs = zonedWallTimeToUtcMs(localDate, endMin, timeZone, "later");
    if (endMs > startMs) {
      raw.push({ startMs, endMs });
    }
  }

  return clipToWindow(mergeMsIntervals(raw), dayStartMs, dayEndMs);
}

function formatGutterHourLabel(hour: number, minute: number, isPrimary: boolean): string {
  if (isPrimary && hour === 0 && minute === 0) return "";
  const period = hour >= 12 ? "p" : "a";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return minute === 0 ? `${h12}${period}` : `${h12}:${pad2(minute)}${period}`;
}

/**
 * Computes exact working-hour (`[startHour, endHour)`, default 9am-6pm) intersection across 1..5 IANA timezones
 * on `referenceDateYmd` (in `timeZones[0]`), plus 24 aligned ruler rows with proportional overlap fractions.
 */
export function computeWorkingHourOverlap(
  timeZonesInput: readonly string[],
  referenceDateYmd: string,
  workingHoursInput: Partial<WorkingHoursConfig> = {}
): WorkingHourOverlapResult {
  const timeZones = normalizeTimeZones(timeZonesInput);
  const primaryTimeZone = timeZones[0];
  const workingHours: WorkingHoursConfig = {
    startHour: workingHoursInput.startHour ?? DEFAULT_WORKING_HOURS.startHour,
    endHour: workingHoursInput.endHour ?? DEFAULT_WORKING_HOURS.endHour,
  };

  const bounds = getZonedDayBoundsMs(referenceDateYmd, primaryTimeZone);
  const perZoneIntervals = timeZones.map((tz) =>
    collectWorkingIntervalsForZone(tz, bounds.dayStartMs, bounds.dayEndMs, workingHours)
  );

  let intersection = perZoneIntervals[0] ?? [];
  for (let i = 1; i < perZoneIntervals.length; i += 1) {
    intersection = intersectMsIntervalLists(intersection, perZoneIntervals[i]);
  }
  const mergedOverlap = mergeMsIntervals(intersection);

  const overlapIntervals: PrimaryMinuteInterval[] = mergedOverlap.map((iv) => ({
    startMinute: Math.round((iv.startMs - bounds.dayStartMs) / 60_000),
    endMinute: Math.round((iv.endMs - bounds.dayStartMs) / 60_000),
    startIso: new Date(iv.startMs).toISOString(),
    endIso: new Date(iv.endMs).toISOString(),
  }));

  const totalOverlapMinutes = overlapIntervals.reduce(
    (sum, iv) => sum + (iv.endMinute - iv.startMinute),
    0
  );

  const hourlyRows: GutterHourRow[] = [];
  for (let rowIndex = 0; rowIndex < 24; rowIndex += 1) {
    const rowStartMs = zonedWallTimeToUtcMs(
      referenceDateYmd,
      rowIndex * 60,
      primaryTimeZone,
      "earlier"
    );
    const nextHourStartMs =
      rowIndex === 23
        ? bounds.dayEndMs
        : zonedWallTimeToUtcMs(
            referenceDateYmd,
            (rowIndex + 1) * 60,
            primaryTimeZone,
            "earlier"
          );
    const isNonexistentPrimaryHour = nextHourStartMs <= rowStartMs;
    const validRowEndMs = isNonexistentPrimaryHour
      ? rowStartMs + 3600_000
      : Math.min(nextHourStartMs, rowStartMs + 3600_000);
    const validMinutes = isNonexistentPrimaryHour
      ? 0
      : Math.round((validRowEndMs - rowStartMs) / 60_000);
    const skippedLeadMinutes = isNonexistentPrimaryHour ? 0 : Math.max(0, 60 - validMinutes);
    const nominalRowStartMs = rowStartMs - skippedLeadMinutes * 60_000;
    const nominalRowEndMs = nominalRowStartMs + 3600_000;

    const overlapFractions = isNonexistentPrimaryHour
      ? []
      : toFractions(
          clipToWindow(mergedOverlap, rowStartMs, validRowEndMs),
          nominalRowStartMs,
          nominalRowEndMs
        );

    const rowParts = getZonedParts(rowStartMs, primaryTimeZone);
    const zones: GutterZoneCell[] = timeZones.map((tz, tzIndex) => {
      const p = getZonedParts(rowStartMs, tz);
      const workingFractions = isNonexistentPrimaryHour
        ? []
        : toFractions(
            clipToWindow(perZoneIntervals[tzIndex] ?? [], rowStartMs, validRowEndMs),
            nominalRowStartMs,
            nominalRowEndMs
          );
      const dayDelta = diffDateKeysDays(p.dateKey, referenceDateYmd);
      return {
        timeZone: tz,
        abbreviation: getTimezoneAbbreviation(tz, rowStartMs, "generic"),
        localDateKey: p.dateKey,
        localHour: p.hour,
        localMinute: p.minute,
        localLabel: isNonexistentPrimaryHour
          ? "—"
          : formatGutterHourLabel(p.hour, p.minute, tzIndex === 0),
        dayDelta,
        workingFractions,
        isWorkingHour: workingFractions.length > 0,
      };
    });

    const activeZoneCountInWorkHours = zones.filter((z) => z.isWorkingHour).length;
    hourlyRows.push({
      rowIndex,
      primaryStartIso: new Date(rowStartMs).toISOString(),
      primaryHour: isNonexistentPrimaryHour ? rowIndex : rowParts.hour,
      primaryMinute: isNonexistentPrimaryHour ? 0 : rowParts.minute,
      primaryLabel: isNonexistentPrimaryHour
        ? "—"
        : formatGutterHourLabel(rowParts.hour, rowParts.minute, true),
      isNonexistentPrimaryHour,
      activeZoneCountInWorkHours,
      allZonesOverlap: overlapFractions.length > 0,
      overlapFractions,
      zones,
    });
  }

  return {
    referenceDateYmd,
    primaryTimeZone,
    timeZones,
    workingHours,
    dayStartMs: bounds.dayStartMs,
    dayEndMs: bounds.dayEndMs,
    dayDurationMinutes: bounds.dayDurationMinutes,
    hasFullOverlap: totalOverlapMinutes > 0,
    totalOverlapMinutes,
    overlapIntervals,
    hourlyRows,
  };
}
