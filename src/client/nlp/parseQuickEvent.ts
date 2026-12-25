import * as chrono from "chrono-node";
import { isKnownMeetingUrl, sanitizeHttpUrl } from "@/client/keyboard/events";
import {
  getZonedParts as getGridZonedParts,
  zonedDateTimeToMs,
} from "@/client/layout/dateGrid";
import type { CreateEventRequest, TimeSlotRange, VideoCallMode } from "@/types/calendar";
import { formatClock12Hour } from "./quickCreateTiming";

export interface ParseQuickEventOptions {
  input: string;
  now?: Date;
  timeZone?: string;
  defaultDurationMinutes?: number;
  initialSlotRange?: TimeSlotRange | null;
  initialSlotIsAllDay?: boolean;
}

export interface ParsedExplicitDateSpec {
  kind: "calendar" | "weekday";
  year: number | null;
  month: number;
  day: number;
  spanDays: number;
}

export type ParsedInlineVideoCall =
  | { mode: "google_meet" }
  | { mode: "custom_url"; url: string };

export interface ParsedQuickEventDraft {
  rawInput: string;
  title: string;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string;
  allDayStartDate: string | null;
  allDayEndDateExclusive: string | null;
  durationMinutes: number;
  /** Resolved timed duration (explicit duration -> dragged timed slot -> default 30m) preserved even on all-day drafts. */
  resolvedTimedDurationMinutes: number;
  location: string | null;
  inlineVideoCall: ParsedInlineVideoCall | null;
  attendeeEmails: string[];
  invalidAttendeeTokens: string[];
  /** Non-null when an explicit local wall time does not exist on the target date (e.g. Spring-Forward DST gap). */
  invalidTimeError: string | null;
  hasExplicitDate: boolean;
  hasExplicitTime: boolean;
  hasExplicitDuration: boolean;
  hasExplicitAllDay: boolean;
  /** Canonical signature of ONLY the time/all-day instruction(s) in `input` (including token count). */
  timeInstructionKey: string;
  /** True when the winning time/all-day instruction is unambiguous (e.g. `4pm`, `14:00`, `all day`, `in 2h`, `noon`), false for bare trailing numbers like `tomorrow 15` or `at 1` while still typing `15m` or `at 1 Market St`. */
  isWinningTimeDefinite: boolean;
  /** Canonical signature of ONLY the explicit calendar date instruction in `input`. */
  dateInstructionKey: string;
  /** Raw explicit date specification used to evaluate forward-date rollover against a manually chosen time. */
  parsedDateSpec: ParsedExplicitDateSpec | null;
}

interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

interface ZonedWallClockParts extends CalendarDateParts {
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const AT_TOKEN_REGEX = /(^|[\s,;()<>[\]"])([^\s,;()<>[\]"]*@[^\s,;()<>[\]"]+)(?=$|[\s,;()<>[\]"])/g;
const STRICT_EMAIL_REGEX =
  /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const ALL_DAY_GLOBAL_REGEX = /(?:^|\s)all[- ]?day(?=$|[\s,;])/gi;
const RELATIVE_START_GLOBAL_REGEX =
  /(?:^|\s)in\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)(?=$|[\s,;])/gi;
const COMPOUND_DURATION_REGEX =
  /(?:^|\s)(?:for\s+)?(\d+)\s*(?:hours?|hrs?|h)\s*(\d+)\s*(?:minutes?|mins?|m)?(?=$|[\s,;])/i;
const HOURS_DURATION_REGEX =
  /(?:^|\s)(?:for\s+)?(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)(?=$|[\s,;])/i;
const MINUTES_DURATION_REGEX =
  /(?:^|\s)(?:for\s+)?(\d+)\s*(?:minutes?|mins?|m)(?=$|[\s,;])/i;
const NON_LOCATION_VERB_PREFIX_REGEX = /\b(?:look|stare|glance|aim)\s*$/i;
const TRAILING_CONNECTOR_REGEX = /\s+(?:with|and|&|,)+\s*$/i;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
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
      weekday: "short",
      hour12: false,
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function resolveSystemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function getZonedParts(date: Date, timeZone: string): ZonedWallClockParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  let dayPeriod: string | undefined;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour":
        hour = Number.parseInt(part.value, 10) % 24;
        break;
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
      case "weekday":
        weekday = WEEKDAY_MAP[part.value] ?? 0;
        break;
      case "dayPeriod":
        dayPeriod = part.value;
        break;
    }
  }
  if (dayPeriod) {
    const lower = dayPeriod.trim().toLowerCase();
    if (lower.startsWith("p") && hour >= 1 && hour <= 11) hour += 12;
    else if (lower.startsWith("a") && hour === 12) hour = 0;
  }

  return { year, month, day, hour, minute, second, weekday };
}

function zonedWallClockToValidatedDate(
  parts: CalendarDateParts & { hour: number; minute: number; second?: number },
  timeZone: string,
): { instant: Date; exists: boolean } {
  const dateKey = formatCalendarDate(parts);
  const second = parts.second ?? 0;
  const ms = zonedDateTimeToMs(
    dateKey,
    parts.hour * 60 + parts.minute + second / 60,
    timeZone,
    "earlier",
  );
  const actual = getGridZonedParts(ms, timeZone);
  const exists =
    actual.dateKey === dateKey &&
    actual.hour === parts.hour &&
    actual.minute === parts.minute;
  return { instant: new Date(ms), exists };
}

function formatCalendarDate(parts: CalendarDateParts): string {
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addCalendarDays(parts: CalendarDateParts, deltaDays: number): CalendarDateParts {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function compareCalendarDates(a: CalendarDateParts, b: CalendarDateParts): number {
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return aMs - bMs;
}

function daysBetweenCalendarDates(a: CalendarDateParts, b: CalendarDateParts): number {
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bMs - aMs) / 86400000);
}

function parseIsoCalendarDate(
  iso: string,
  timeZone: string,
  treatMidnightUtcAsDateOnly: boolean,
): CalendarDateParts {
  const trimmed = iso.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split("-").map(Number);
    return { year: y, month: m, day: d };
  }
  if (treatMidnightUtcAsDateOnly) {
    const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T00:00:00(?:\.000)?Z$/);
    if (dateOnlyMatch) {
      return {
        year: Number.parseInt(dateOnlyMatch[1], 10),
        month: Number.parseInt(dateOnlyMatch[2], 10),
        day: Number.parseInt(dateOnlyMatch[3], 10),
      };
    }
  }
  const parsed = new Date(trimmed);
  return getZonedParts(parsed, timeZone);
}

function allDayDatesToIsoRange(
  startDate: CalendarDateParts,
  endDateExclusive: CalendarDateParts,
): { startIso: string; endIso: string; allDayStartDate: string; allDayEndDateExclusive: string } {
  const startStr = formatCalendarDate(startDate);
  const endStr = formatCalendarDate(endDateExclusive);
  return {
    startIso: `${startStr}T00:00:00.000Z`,
    endIso: `${endStr}T00:00:00.000Z`,
    allDayStartDate: startStr,
    allDayEndDateExclusive: endStr,
  };
}

function isValidCompleteEmail(token: string): boolean {
  if (!STRICT_EMAIL_REGEX.test(token)) {
    return false;
  }
  const [localPart] = token.split("@");
  return Boolean(localPart && !localPart.includes(".."));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractAttendeeEmails(text: string): {
  emails: string[];
  invalidAttendeeTokens: string[];
  cleanedText: string;
} {
  const seen = new Set<string>();
  const emails: string[] = [];
  const invalidSeen = new Set<string>();
  const invalidAttendeeTokens: string[] = [];
  const validSpans: Array<{ raw: string }> = [];

  for (const match of text.matchAll(AT_TOKEN_REGEX)) {
    const rawToken = match[2];
    const atIndex = rawToken.indexOf("@");
    const localPart = rawToken.slice(0, atIndex);
    const domainPart = rawToken.slice(atIndex + 1);

    // Tokens starting with '@' (like '@Zoom' or '@zoom.us') are location markers, not recipient emails.
    if (!localPart) {
      continue;
    }

    if (isValidCompleteEmail(rawToken)) {
      const normalized = rawToken.toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        emails.push(normalized);
      }
      validSpans.push({ raw: rawToken });
    } else if (domainPart.includes(".")) {
      if (!invalidSeen.has(rawToken)) {
        invalidSeen.add(rawToken);
        invalidAttendeeTokens.push(rawToken);
      }
    }
  }

  if (emails.length === 0) {
    return { emails, invalidAttendeeTokens, cleanedText: text };
  }

  const validPattern = validSpans.map((s) => escapeRegExp(s.raw)).join("|");
  const clauseRegex = new RegExp(
    `(?:\\b(?:with|invite)\\s+)?(?:${validPattern})(?:\\s*(?:,|&|\\band\\b)\\s*(?:${validPattern}))*`,
    "gi",
  );
  let cleanedText = text.replace(clauseRegex, " ");
  cleanedText = cleanedText.replace(/\s+(?:,|&|\band\b)\s+(?=\s|$)/gi, " ");
  return { emails, invalidAttendeeTokens, cleanedText };
}

interface ConsumedSpan {
  index: number;
  length: number;
}

function blankSpan(text: string, index: number, length: number): string {
  if (length <= 0) {
    return text;
  }
  return `${text.slice(0, index)}${" ".repeat(length)}${text.slice(index + length)}`;
}

/**
 * Replaces a matched clause with a same-length `;`-delimited placeholder so `chrono`
 * never merges separate tokens before and after a stripped `all day`, `in Xh`, or `45m` clause.
 */
function blankSpanWithDelimiter(text: string, index: number, length: number): string {
  if (length <= 0) {
    return text;
  }
  const placeholder =
    length === 1 ? ";" : ` ;${" ".repeat(Math.max(0, length - 2))}`;
  return `${text.slice(0, index)}${placeholder}${text.slice(index + length)}`;
}

interface AllDayMatchSpan extends ConsumedSpan {
  endIndex: number;
}

const INLINE_HTTPS_URL_CLAUSE_RE =
  /(?:^|\s)(?:(?:at|@|on|via)\s+)?(https:\/\/[^\s,;<>[\]"]+)(?=$|[\s,;])/gi;
const INLINE_GOOGLE_MEET_CLAUSE_RE =
  /(?:^|\s)(?:\+meet\b|(?:on|via|with)\s+google\s+meet\b)(?=$|[\s,;])/gi;

function extractInlineVideoCall(text: string): {
  inlineVideoCall: ParsedInlineVideoCall | null;
  spans: ConsumedSpan[];
  cleanedText: string;
} {
  let cleanedText = text;
  let inlineVideoCall: ParsedInlineVideoCall | null = null;
  const spans: ConsumedSpan[] = [];

  for (const match of text.matchAll(INLINE_HTTPS_URL_CLAUSE_RE)) {
    const rawUrl = match[1];
    const safe = sanitizeHttpUrl(rawUrl);
    if (safe && safe.startsWith("https://") && isKnownMeetingUrl(safe)) {
      const idx = match.index ?? 0;
      const len = match[0].length;
      inlineVideoCall = { mode: "custom_url", url: safe };
      spans.push({ index: idx, length: len });
      cleanedText = blankSpanWithDelimiter(cleanedText, idx, len);
    }
  }

  for (const match of cleanedText.matchAll(INLINE_GOOGLE_MEET_CLAUSE_RE)) {
    const idx = match.index ?? 0;
    const len = match[0].length;
    if (!inlineVideoCall) {
      inlineVideoCall = { mode: "google_meet" };
    }
    spans.push({ index: idx, length: len });
    cleanedText = blankSpanWithDelimiter(cleanedText, idx, len);
  }

  return { inlineVideoCall, spans, cleanedText };
}

function extractAllDayFlags(text: string): {
  matches: AllDayMatchSpan[];
  cleanedText: string;
} {
  const matches: AllDayMatchSpan[] = [];
  let cleanedText = text;
  for (const match of text.matchAll(ALL_DAY_GLOBAL_REGEX)) {
    const idx = match.index ?? 0;
    const len = match[0].length;
    matches.push({ index: idx, length: len, endIndex: idx + len });
    cleanedText = blankSpanWithDelimiter(cleanedText, idx, len);
  }
  return { matches, cleanedText };
}

interface RelativeStartMatchSpan extends ConsumedSpan {
  endIndex: number;
  minutes: number;
  relativeStartDate: Date;
}

function extractRelativeStarts(
  text: string,
  now: Date,
): {
  matches: RelativeStartMatchSpan[];
  cleanedText: string;
} {
  const matches: RelativeStartMatchSpan[] = [];
  let cleanedText = text;
  for (const match of text.matchAll(RELATIVE_START_GLOBAL_REGEX)) {
    const value = Number.parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    const minutes = unit.startsWith("h") ? value * 60 : value;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) {
      continue;
    }
    const idx = match.index ?? 0;
    const len = match[0].length;
    const roundedMinutes = Math.round(minutes);
    matches.push({
      index: idx,
      length: len,
      endIndex: idx + len,
      minutes: roundedMinutes,
      relativeStartDate: new Date(now.getTime() + Math.round(minutes * 60000)),
    });
    cleanedText = blankSpanWithDelimiter(cleanedText, idx, len);
  }
  return { matches, cleanedText };
}

function extractDuration(text: string): {
  durationMinutes: number | null;
  span: ConsumedSpan | null;
  cleanedText: string;
} {
  const compound = COMPOUND_DURATION_REGEX.exec(text);
  if (compound) {
    const hours = Number.parseInt(compound[1], 10);
    const mins = Number.parseInt(compound[2], 10);
    const total = hours * 60 + mins;
    if (total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        span: { index: compound.index, length: compound[0].length },
        cleanedText: blankSpanWithDelimiter(text, compound.index, compound[0].length),
      };
    }
  }

  const hoursMatch = HOURS_DURATION_REGEX.exec(text);
  if (hoursMatch) {
    const total = Math.round(Number.parseFloat(hoursMatch[1]) * 60);
    if (Number.isFinite(total) && total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        span: { index: hoursMatch.index, length: hoursMatch[0].length },
        cleanedText: blankSpanWithDelimiter(text, hoursMatch.index, hoursMatch[0].length),
      };
    }
  }

  const minsMatch = MINUTES_DURATION_REGEX.exec(text);
  if (minsMatch) {
    const total = Number.parseInt(minsMatch[1], 10);
    if (total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        span: { index: minsMatch.index, length: minsMatch[0].length },
        cleanedText: blankSpanWithDelimiter(text, minsMatch.index, minsMatch[0].length),
      };
    }
  }

  return { durationMinutes: null, span: null, cleanedText: text };
}

function extractLocation(text: string): {
  location: string | null;
  cleanedText: string;
} {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return { location: null, cleanedText: "" };
  }

  // Match explicit "@ Location" or "at Location" clauses, skipping phrases like "look at ..."
  const match = /(?:^|\s)(@|at)\s+([^\n]+)$/i.exec(normalized);
  if (match) {
    const prefix = normalized.slice(0, match.index);
    const marker = match[1].toLowerCase();
    const candidate = match[2].trim().replace(/[,\s]+$/, "");
    if (candidate && (marker === "@" || !NON_LOCATION_VERB_PREFIX_REGEX.test(prefix))) {
      return {
        location: candidate,
        cleanedText: prefix.trim(),
      };
    }
  }

  // Also support "@Word" without space after "@" (not an email because emails were stripped earlier)
  const tightAtMatch = /(?:^|\s)@([^\s,]+(?:\s+[^\s,]+)*)$/.exec(normalized);
  if (tightAtMatch) {
    const prefix = normalized.slice(0, tightAtMatch.index);
    const candidate = tightAtMatch[1].trim().replace(/[,\s]+$/, "");
    if (candidate) {
      return {
        location: candidate,
        cleanedText: prefix.trim(),
      };
    }
  }

  return { location: null, cleanedText: normalized };
}

function snapToNextHalfHour(now: Date, timeZone: string): Date {
  const parts = getZonedParts(now, timeZone);
  const minutesUntilBoundary = 30 - (parts.minute % 30);
  const flooredMinuteMs = Math.floor(now.getTime() / 60000) * 60000;
  return new Date(flooredMinuteMs + minutesUntilBoundary * 60000);
}

function componentsHasTime(components: chrono.ParsedComponents): boolean {
  return (
    components.isCertain("hour") ||
    components.isCertain("minute") ||
    components.tags().has("result/relativeDateAndTime")
  );
}

function componentsHasDate(components: chrono.ParsedComponents): boolean {
  return (
    components.isCertain("day") ||
    components.isCertain("month") ||
    components.isCertain("year") ||
    components.isCertain("weekday") ||
    components.tags().has("result/relativeDate")
  );
}

function resultTimeComponents(result: chrono.ParsedResult): chrono.ParsedComponents | null {
  if (componentsHasTime(result.start)) {
    return result.start;
  }
  if (result.end && componentsHasDate(result.end) && componentsHasTime(result.end)) {
    return result.end;
  }
  return null;
}

function resultRangeEndTimeComponents(
  result: chrono.ParsedResult,
): chrono.ParsedComponents | null {
  if (componentsHasTime(result.start) && result.end && componentsHasTime(result.end)) {
    return result.end;
  }
  return null;
}

const NON_ADDRESS_FOLLOW_WORD_RE =
  /^(?:at|with|for|in|on|from|to|until|till|by|and|or|all|via|about|re|regarding|am|pm|a\.?m\.?|p\.?m\.?)$/i;
const STREET_DESIGNATOR_RE =
  /\b(?:st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pl|place|plz|plaza|pkwy|parkway|cir|circle|ter|terrace|hwy|highway|loop|alley|sq|square|ctr|center|bldg|building|ste|suite|apt|fl|floor|rm|room|pier|wharf|broadway|embarcadero)\b\.?/i;
// Require full 2+ char `am`/`pm` (never single-letter `a`/`p`, which matches `at 1 P` while typing `at 1 Park Ave`),
// `:mm` minutes, or an explicit time-of-day keyword so intermediate partial words never permanently clear an override.
const DEFINITE_TIME_TEXT_RE =
  /:\d{2}|(?:\d|\b)\s*(?:a\.?m\.?|p\.?m\.?)(?=\b|\s|$)|\b(?:noon|midnight|morning|afternoon|evening|night|tonight)\b/i;

const ALLOWED_LOWERCASE_TZ_ABBREV_RE = /^(?:utc|gmt|pst|pdt|mst|mdt|cst|cdt|est|edt)$/;

function sanitizeChronoResults(
  rawResults: chrono.ParsedResult[],
  workingText: string,
  refWallUtc: Date,
): chrono.ParsedResult[] {
  const ref = { instant: refWallUtc, timezone: 0 };
  const out: chrono.ParsedResult[] = [];

  // 1) Strip lowercase non-standard timezone collisions (like "wit" -> WIT, "cat" -> CAT, "aft" -> AFT)
  // while keeping uppercase timezone codes (e.g. "UTC", "IST", "CET") and standard US/UTC zones.
  const tzCleanedResults = rawResults.map((r) => {
    if (r.start.isCertain("timezoneOffset")) {
      const trimmed = r.text.trimEnd();
      const tzTail = /^(.*\S)(\s+([A-Za-z]{2,5}))$/.exec(trimmed);
      if (tzTail) {
        const prefix = tzTail[1];
        const token = tzTail[3];
        const isExplicitlyUppercase = token === token.toUpperCase();
        if (!isExplicitlyUppercase && !ALLOWED_LOWERCASE_TZ_ABBREV_RE.test(token.toLowerCase())) {
          const reparsed = chrono.en.casual.parse(
            `${" ".repeat(r.index)}${workingText.slice(r.index, r.index + prefix.length)}`,
            ref,
            { forwardDate: false },
          )[0];
          if (reparsed) {
            return reparsed;
          }
        }
      }
    }
    return r;
  });

  // 2) Protect numeric street addresses like "at 1 Market St" / "at 1 Park Ave" (including after dates)
  // while keeping genuine clock times like "tomorrow at 10 via Zoom", "at 10 at Zoom", and "at 10 with Sam".
  for (let idx = 0; idx < tzCleanedResults.length; idx += 1) {
    const r = tzCleanedResults[idx];
    const trimmedText = r.text.trimEnd();
    const trailingAtNum = /^(.*?\S)?(?:^|\s)(at\s+\d{1,4}(?:\s+[ap])?)$/i.exec(trimmedText);
    if (trailingAtNum) {
      const hasEarlierDefiniteTime = tzCleanedResults
        .slice(0, idx)
        .some((prev) => DEFINITE_TIME_TEXT_RE.test(prev.text));
      const afterIdx = r.index + trimmedText.length;
      const rem = workingText.slice(afterIdx);
      const wordMatch = /^\s+([A-Za-z][A-Za-z0-9.'-]*)/.exec(rem);
      const singleLetterTrail = /\s+[ap]$/i.test(trailingAtNum[2]);

      if (wordMatch && !NON_ADDRESS_FOLLOW_WORD_RE.test(wordMatch[1])) {
        const wordStart = afterIdx + rem.indexOf(wordMatch[1]);
        const coveredByOtherChrono = tzCleanedResults.some(
          (other) =>
            other !== r &&
            wordStart >= other.index &&
            wordStart < other.index + other.text.length,
        );
        const looksLikeAddress =
          STREET_DESIGNATOR_RE.test(rem) ||
          (hasEarlierDefiniteTime && !singleLetterTrail);

        if (!coveredByOtherChrono && looksLikeAddress) {
          const prefix = trailingAtNum[1];
          if (prefix) {
            const reparsed = chrono.en.casual.parse(
              `${" ".repeat(r.index)}${workingText.slice(r.index, r.index + prefix.length)}`,
              ref,
              { forwardDate: false },
            )[0];
            if (reparsed) {
              out.push(reparsed);
            }
          }
          continue;
        }
      }
    }
    out.push(r);
  }

  return out;
}

function isChronoTimeResultDefinite(result: chrono.ParsedResult): boolean {
  if (resultRangeEndTimeComponents(result) !== null) {
    return true;
  }
  return DEFINITE_TIME_TEXT_RE.test(result.text);
}

function buildChronoTimeSignature(result: chrono.ParsedResult): string {
  const s = resultTimeComponents(result) ?? result.start;
  const sh = s.get("hour") ?? 12;
  const sm = s.get("minute") ?? 0;
  const smer = s.isCertain("meridiem") ? String(s.get("meridiem")) : "u";
  const stz = s.isCertain("timezoneOffset") ? String(s.get("timezoneOffset")) : "local";
  let endPart = "no-end";
  const rangeEnd = resultRangeEndTimeComponents(result);
  if (rangeEnd) {
    const eh = rangeEnd.get("hour") ?? 12;
    const em = rangeEnd.get("minute") ?? 0;
    const emer = rangeEnd.isCertain("meridiem") ? String(rangeEnd.get("meridiem")) : "u";
    endPart = `${eh}:${em}:${emer}`;
  }
  return `chrono:${sh}:${sm}:${smer}:${stz}:${endPart}`;
}

function resolveCombinedChronoDateAndTime(params: {
  dateComponents: chrono.ParsedComponents | null;
  timeComponents: chrono.ParsedComponents | null;
  fallbackDate: CalendarDateParts;
  timeZone: string;
  now: Date;
  applyForwardDate: boolean;
  anchorToDate?: CalendarDateParts | null;
}): {
  instant: Date;
  calendarDate: CalendarDateParts;
  hasTime: boolean;
  hasDate: boolean;
  invalidTimeError: string | null;
} {
  const {
    dateComponents,
    timeComponents,
    fallbackDate,
    timeZone,
    now,
    applyForwardDate,
    anchorToDate,
  } = params;

  const hasTime = Boolean(timeComponents && componentsHasTime(timeComponents));
  const hasExplicitCalendarDate = Boolean(
    dateComponents &&
      (dateComponents.isCertain("day") ||
        dateComponents.isCertain("month") ||
        dateComponents.isCertain("year") ||
        dateComponents.tags().has("result/relativeDate")),
  );
  const hasWeekdayOnly = Boolean(
    dateComponents &&
      dateComponents.isCertain("weekday") &&
      !dateComponents.isCertain("day") &&
      !dateComponents.isCertain("month"),
  );
  const hasDate = hasExplicitCalendarDate || hasWeekdayOnly;

  const zoneSource =
    timeComponents && timeComponents.isCertain("timezoneOffset")
      ? timeComponents
      : timeComponents &&
          timeComponents === dateComponents &&
          dateComponents.isCertain("timezoneOffset")
        ? dateComponents
        : null;
  const hasExplicitZone = zoneSource !== null;

  const hour = hasTime && timeComponents ? (timeComponents.get("hour") ?? 12) : 12;
  const minute = hasTime && timeComponents ? (timeComponents.get("minute") ?? 0) : 0;
  const second = hasTime && timeComponents ? (timeComponents.get("second") ?? 0) : 0;

  if (hasExplicitZone && zoneSource) {
    const explicitOffsetMinutes = zoneSource.get("timezoneOffset") ?? 0;
    const explicitNow = new Date(now.getTime() + explicitOffsetMinutes * 60000);
    const explicitFallbackDate: CalendarDateParts = {
      year: explicitNow.getUTCFullYear(),
      month: explicitNow.getUTCMonth() + 1,
      day: explicitNow.getUTCDate(),
    };
    let year =
      dateComponents && dateComponents.isCertain("year")
        ? (dateComponents.get("year") ?? explicitFallbackDate.year)
        : explicitFallbackDate.year;
    let month =
      dateComponents && dateComponents.isCertain("month")
        ? (dateComponents.get("month") ?? explicitFallbackDate.month)
        : explicitFallbackDate.month;
    let day =
      dateComponents && dateComponents.isCertain("day")
        ? (dateComponents.get("day") ?? explicitFallbackDate.day)
        : explicitFallbackDate.day;

    if (!hasDate && anchorToDate) {
      year = anchorToDate.year;
      month = anchorToDate.month;
      day = anchorToDate.day;
    } else if (hasWeekdayOnly && dateComponents) {
      year = dateComponents.get("year") ?? fallbackDate.year;
      month = dateComponents.get("month") ?? fallbackDate.month;
      day = dateComponents.get("day") ?? fallbackDate.day;
    }

    const buildExplicitInstant = (y: number, m: number, d: number): Date =>
      new Date(Date.UTC(y, m - 1, d, hour, minute, second) - explicitOffsetMinutes * 60000);

    let resolved = buildExplicitInstant(year, month, day);
    if (applyForwardDate) {
      if (!hasDate && !anchorToDate && resolved.getTime() <= now.getTime()) {
        const nextDay = addCalendarDays({ year, month, day }, 1);
        year = nextDay.year;
        month = nextDay.month;
        day = nextDay.day;
        resolved = buildExplicitInstant(year, month, day);
      } else if (hasWeekdayOnly) {
        const calDate = { year, month, day };
        if (
          compareCalendarDates(calDate, fallbackDate) < 0 ||
          (compareCalendarDates(calDate, fallbackDate) === 0 &&
            hasTime &&
            resolved.getTime() <= now.getTime())
        ) {
          const nextWeek = addCalendarDays(calDate, 7);
          year = nextWeek.year;
          month = nextWeek.month;
          day = nextWeek.day;
          resolved = buildExplicitInstant(year, month, day);
        }
      } else if (
        dateComponents &&
        dateComponents.isCertain("month") &&
        dateComponents.isCertain("day") &&
        !dateComponents.isCertain("year") &&
        resolved.getTime() <= now.getTime()
      ) {
        year += 1;
        resolved = buildExplicitInstant(year, month, day);
      }
    }

    return {
      instant: resolved,
      calendarDate: getZonedParts(resolved, timeZone),
      hasTime,
      hasDate,
      invalidTimeError: null,
    };
  }

  let calDate: CalendarDateParts;
  if (!hasDate || !dateComponents) {
    calDate = anchorToDate ? { ...anchorToDate } : { ...fallbackDate };
  } else if (hasWeekdayOnly) {
    calDate = {
      year: dateComponents.get("year") ?? fallbackDate.year,
      month: dateComponents.get("month") ?? fallbackDate.month,
      day: dateComponents.get("day") ?? fallbackDate.day,
    };
  } else {
    calDate = {
      year: dateComponents.isCertain("year")
        ? (dateComponents.get("year") ?? fallbackDate.year)
        : fallbackDate.year,
      month: dateComponents.get("month") ?? fallbackDate.month,
      day: dateComponents.get("day") ?? fallbackDate.day,
    };
  }

  let checked = zonedWallClockToValidatedDate(
    { ...calDate, hour, minute, second },
    timeZone,
  );

  if (applyForwardDate) {
    if (!hasDate && !anchorToDate && hasTime && checked.instant.getTime() <= now.getTime()) {
      calDate = addCalendarDays(calDate, 1);
      checked = zonedWallClockToValidatedDate({ ...calDate, hour, minute, second }, timeZone);
    } else if (hasWeekdayOnly) {
      if (
        compareCalendarDates(calDate, fallbackDate) < 0 ||
        (compareCalendarDates(calDate, fallbackDate) === 0 &&
          hasTime &&
          checked.instant.getTime() <= now.getTime())
      ) {
        calDate = addCalendarDays(calDate, 7);
        checked = zonedWallClockToValidatedDate({ ...calDate, hour, minute, second }, timeZone);
      }
    } else if (
      dateComponents &&
      dateComponents.isCertain("month") &&
      dateComponents.isCertain("day") &&
      !dateComponents.isCertain("year")
    ) {
      const dateIsPast = hasTime
        ? checked.instant.getTime() <= now.getTime()
        : compareCalendarDates(calDate, fallbackDate) < 0;
      if (dateIsPast) {
        calDate = { ...calDate, year: calDate.year + 1 };
        checked = zonedWallClockToValidatedDate({ ...calDate, hour, minute, second }, timeZone);
      }
    }
  }

  const invalidTimeError =
    hasTime && !checked.exists
      ? `${formatClock12Hour(hour, minute)} does not exist on ${formatCalendarDate(calDate)} due to Daylight Saving Time.`
      : null;

  return {
    instant: checked.instant,
    calendarDate: calDate,
    hasTime,
    hasDate,
    invalidTimeError,
  };
}

function resolveDateOnlySpan(
  dateChrono: chrono.ParsedResult,
  nowParts: CalendarDateParts,
  timeZone: string,
  now: Date,
  slotCalendarDate: CalendarDateParts | null,
): { startCal: CalendarDateParts; endCalExclusive: CalendarDateParts } {
  const startResolved = resolveCombinedChronoDateAndTime({
    dateComponents: dateChrono.start,
    timeComponents: null,
    fallbackDate: nowParts,
    timeZone,
    now,
    applyForwardDate: true,
    anchorToDate: slotCalendarDate,
  });
  const startCal = startResolved.calendarDate;
  let endCalExclusive = addCalendarDays(startCal, 1);

  if (dateChrono.end && componentsHasDate(dateChrono.end)) {
    const endResolved = resolveCombinedChronoDateAndTime({
      dateComponents: dateChrono.end,
      timeComponents: null,
      fallbackDate: startCal,
      timeZone,
      now,
      applyForwardDate: false,
      anchorToDate: startCal,
    });
    let endCal = endResolved.calendarDate;
    if (compareCalendarDates(endCal, startCal) < 0 && !dateChrono.end.isCertain("year")) {
      endCal = { ...endCal, year: endCal.year + 1 };
    }
    if (compareCalendarDates(endCal, startCal) >= 0) {
      endCalExclusive = addCalendarDays(endCal, 1);
    }
  }

  return { startCal, endCalExclusive };
}

function buildParsedExplicitDateSpec(
  dateChrono: chrono.ParsedResult,
  dateOnlySpan: { startCal: CalendarDateParts; endCalExclusive: CalendarDateParts },
  nowParts: CalendarDateParts,
): ParsedExplicitDateSpec {
  const s = dateChrono.start;
  const spanDays = Math.max(
    0,
    daysBetweenCalendarDates(dateOnlySpan.startCal, dateOnlySpan.endCalExclusive) - 1,
  );
  const hasWeekdayOnly =
    s.isCertain("weekday") && !s.isCertain("day") && !s.isCertain("month");
  if (hasWeekdayOnly) {
    return {
      kind: "weekday",
      year: s.get("year") ?? nowParts.year,
      month: s.get("month") ?? nowParts.month,
      day: s.get("day") ?? nowParts.day,
      spanDays,
    };
  }
  const hasFixedYear =
    s.isCertain("year") || s.tags().has("result/relativeDate");
  return {
    kind: "calendar",
    year: hasFixedYear ? dateOnlySpan.startCal.year : null,
    month: s.get("month") ?? dateOnlySpan.startCal.month,
    day: s.get("day") ?? dateOnlySpan.startCal.day,
    spanDays,
  };
}

type WinningTimeInstruction =
  | { kind: "none" }
  | { kind: "allday"; endIndex: number }
  | { kind: "relative"; endIndex: number; minutes: number; relativeStartDate: Date }
  | { kind: "chrono"; endIndex: number; result: chrono.ParsedResult };

export function parseQuickEvent(options: ParseQuickEventOptions): ParsedQuickEventDraft {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone || resolveSystemTimeZone();
  const defaultDurationMinutes = options.defaultDurationMinutes ?? 30;
  const rawInput = options.input;

  const emailResult = extractAttendeeEmails(rawInput);
  const videoResult = extractInlineVideoCall(emailResult.cleanedText);
  const allDayResult = extractAllDayFlags(videoResult.cleanedText);
  const relativeStartResult = extractRelativeStarts(allDayResult.cleanedText, now);
  const durationResult = extractDuration(relativeStartResult.cleanedText);

  const workingForChrono = durationResult.cleanedText;
  const nowParts = getZonedParts(now, timeZone);
  const refWallUtc = new Date(
    Date.UTC(
      nowParts.year,
      nowParts.month - 1,
      nowParts.day,
      nowParts.hour,
      nowParts.minute,
      nowParts.second,
    ),
  );

  const rawChronoResults = chrono.en.casual.parse(
    workingForChrono,
    { instant: refWallUtc, timezone: 0 },
    { forwardDate: false },
  );
  const chronoResults = sanitizeChronoResults(
    rawChronoResults,
    workingForChrono,
    refWallUtc,
  );

  // Extract date and time independently in either order, preferring the rightmost (latest) instruction.
  let dateChrono: chrono.ParsedResult | null = null;
  const timeChronoResults: chrono.ParsedResult[] = [];
  for (const r of chronoResults) {
    if (componentsHasDate(r.start)) {
      dateChrono = r;
    }
    if (resultTimeComponents(r) !== null) {
      timeChronoResults.push(r);
    }
  }

  const timeCandidates: Exclude<WinningTimeInstruction, { kind: "none" }>[] = [
    ...allDayResult.matches.map(
      (m): Exclude<WinningTimeInstruction, { kind: "none" }> => ({
        kind: "allday",
        endIndex: m.endIndex,
      }),
    ),
    ...relativeStartResult.matches.map(
      (m): Exclude<WinningTimeInstruction, { kind: "none" }> => ({
        kind: "relative",
        endIndex: m.endIndex,
        minutes: m.minutes,
        relativeStartDate: m.relativeStartDate,
      }),
    ),
    ...timeChronoResults.map(
      (r): Exclude<WinningTimeInstruction, { kind: "none" }> => ({
        kind: "chrono",
        endIndex: r.index + r.text.length,
        result: r,
      }),
    ),
  ];

  const timeTokenCount = timeCandidates.length;
  let winningTime: WinningTimeInstruction = { kind: "none" };
  for (const candidate of timeCandidates) {
    if (winningTime.kind === "none" || candidate.endIndex >= winningTime.endIndex) {
      winningTime = candidate;
    }
  }

  // Strip all consumed spans using plain whitespace on `emailResult.cleanedText` (no `;` placeholders).
  let textWithoutDateAndTime = emailResult.cleanedText;
  for (const s of videoResult.spans) {
    textWithoutDateAndTime = blankSpan(textWithoutDateAndTime, s.index, s.length);
  }
  for (const m of allDayResult.matches) {
    textWithoutDateAndTime = blankSpan(textWithoutDateAndTime, m.index, m.length);
  }
  for (const m of relativeStartResult.matches) {
    textWithoutDateAndTime = blankSpan(textWithoutDateAndTime, m.index, m.length);
  }
  if (durationResult.span) {
    textWithoutDateAndTime = blankSpan(
      textWithoutDateAndTime,
      durationResult.span.index,
      durationResult.span.length,
    );
  }
  if (dateChrono) {
    textWithoutDateAndTime = blankSpan(
      textWithoutDateAndTime,
      dateChrono.index,
      dateChrono.text.length,
    );
  }
  for (const tr of timeChronoResults) {
    textWithoutDateAndTime = blankSpan(textWithoutDateAndTime, tr.index, tr.text.length);
  }

  const locationResult = extractLocation(textWithoutDateAndTime);

  let title = locationResult.cleanedText.replace(/\s+/g, " ").trim();
  if (emailResult.emails.length > 0) {
    title = title.replace(TRAILING_CONNECTOR_REGEX, "").trim();
  }

  const slotRange = options.initialSlotRange ?? null;
  const slotIsAllDay = Boolean(options.initialSlotIsAllDay);
  const slotStartDate = slotRange ? new Date(slotRange.startIso) : null;
  const slotEndDate = slotRange ? new Date(slotRange.endIso) : null;
  const slotCalendarDate =
    slotRange && slotStartDate && !Number.isNaN(slotStartDate.getTime())
      ? parseIsoCalendarDate(slotRange.startIso, timeZone, slotIsAllDay)
      : null;

  const timedSlotDurationMinutes =
    slotRange &&
    !slotIsAllDay &&
    slotStartDate &&
    slotEndDate &&
    !Number.isNaN(slotStartDate.getTime()) &&
    !Number.isNaN(slotEndDate.getTime()) &&
    slotEndDate.getTime() > slotStartDate.getTime()
      ? Math.max(1, Math.round((slotEndDate.getTime() - slotStartDate.getTime()) / 60000))
      : null;

  const resolvedDurationMinutes =
    durationResult.durationMinutes ?? timedSlotDurationMinutes ?? defaultDurationMinutes;

  const dateOnlySpan = dateChrono
    ? resolveDateOnlySpan(dateChrono, nowParts, timeZone, now, slotCalendarDate)
    : null;
  const parsedDateSpec =
    dateChrono && dateOnlySpan
      ? buildParsedExplicitDateSpec(dateChrono, dateOnlySpan, nowParts)
      : null;

  const timeInstructionKey =
    winningTime.kind === "none"
      ? "0|none"
      : winningTime.kind === "allday"
        ? `${timeTokenCount}|allday`
        : winningTime.kind === "relative"
          ? `${timeTokenCount}|rel:${winningTime.minutes}`
          : `${timeTokenCount}|${buildChronoTimeSignature(winningTime.result)}`;

  const isWinningTimeDefinite =
    winningTime.kind === "allday" ||
    winningTime.kind === "relative" ||
    (winningTime.kind === "chrono" && isChronoTimeResultDefinite(winningTime.result));

  const dateInstructionKey =
    winningTime.kind === "relative"
      ? "rel-start"
      : parsedDateSpec
        ? `spec:${parsedDateSpec.kind}:${parsedDateSpec.year ?? "omitted"}:${parsedDateSpec.month}:${parsedDateSpec.day}:${parsedDateSpec.spanDays}`
        : "none";

  let isAllDay = false;
  let startIso: string;
  let endIso: string;
  let allDayStartDate: string | null = null;
  let allDayEndDateExclusive: string | null = null;
  let finalDurationMinutes = resolvedDurationMinutes;
  let hasExplicitDate = false;
  let hasExplicitTime = false;
  let hasExplicitAllDay = false;
  let invalidTimeError: string | null = null;

  if (winningTime.kind === "relative") {
    hasExplicitDate = true;
    hasExplicitTime = true;
    const startInstant = winningTime.relativeStartDate;
    const endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
    startIso = startInstant.toISOString();
    endIso = endInstant.toISOString();
  } else if (winningTime.kind === "allday") {
    isAllDay = true;
    hasExplicitAllDay = true;
    hasExplicitDate = Boolean(dateOnlySpan);
    const startCal = dateOnlySpan
      ? dateOnlySpan.startCal
      : (slotCalendarDate ?? {
          year: nowParts.year,
          month: nowParts.month,
          day: nowParts.day,
        });
    const endCalExclusive = dateOnlySpan
      ? dateOnlySpan.endCalExclusive
      : addCalendarDays(startCal, 1);
    const range = allDayDatesToIsoRange(startCal, endCalExclusive);
    startIso = range.startIso;
    endIso = range.endIso;
    allDayStartDate = range.allDayStartDate;
    allDayEndDateExclusive = range.allDayEndDateExclusive;
    finalDurationMinutes = daysBetweenCalendarDates(startCal, endCalExclusive) * 1440;
  } else if (winningTime.kind === "chrono") {
    const timeChrono = winningTime.result;
    const winningTimeComponents = resultTimeComponents(timeChrono) ?? timeChrono.start;
    const winningRangeEndComponents = resultRangeEndTimeComponents(timeChrono);
    const startResolved = resolveCombinedChronoDateAndTime({
      dateComponents: dateChrono?.start ?? null,
      timeComponents: winningTimeComponents,
      fallbackDate: nowParts,
      timeZone,
      now,
      applyForwardDate: true,
      anchorToDate: slotCalendarDate,
    });
    hasExplicitDate = startResolved.hasDate;
    hasExplicitTime = true;
    invalidTimeError = startResolved.invalidTimeError;

    const startInstant = startResolved.instant;
    let endInstant: Date;

    if (durationResult.durationMinutes != null) {
      endInstant = new Date(startInstant.getTime() + durationResult.durationMinutes * 60000);
    } else if (winningRangeEndComponents) {
      const endHasOwnDate = componentsHasDate(winningRangeEndComponents);
      const endResolved = resolveCombinedChronoDateAndTime({
        dateComponents: endHasOwnDate ? winningRangeEndComponents : null,
        timeComponents: winningRangeEndComponents,
        fallbackDate: startResolved.calendarDate,
        timeZone,
        now: startInstant,
        applyForwardDate: false,
        anchorToDate: startResolved.calendarDate,
      });
      endInstant = endResolved.instant;
      if (!invalidTimeError && endResolved.invalidTimeError) {
        invalidTimeError = endResolved.invalidTimeError;
      }

      if (endInstant.getTime() <= startInstant.getTime()) {
        // Handle ambiguous ranges like "11am - 1" or overnight "11pm - 1am"
        const endHour = winningRangeEndComponents.get("hour") ?? 12;
        const endMinute = winningRangeEndComponents.get("minute") ?? 0;
        const plus12Checked =
          !winningRangeEndComponents.isCertain("meridiem") && endHour < 12
            ? zonedWallClockToValidatedDate(
                {
                  ...startResolved.calendarDate,
                  hour: endHour + 12,
                  minute: endMinute,
                  second: 0,
                },
                timeZone,
              )
            : null;
        if (plus12Checked && plus12Checked.instant.getTime() > startInstant.getTime()) {
          endInstant = plus12Checked.instant;
          if (!invalidTimeError && !plus12Checked.exists) {
            invalidTimeError = `${formatClock12Hour(endHour + 12, endMinute)} does not exist on ${formatCalendarDate(startResolved.calendarDate)} due to Daylight Saving Time.`;
          }
        } else {
          const nextDay = addCalendarDays(startResolved.calendarDate, 1);
          const overnightChecked = zonedWallClockToValidatedDate(
            { ...nextDay, hour: endHour, minute: endMinute, second: 0 },
            timeZone,
          );
          endInstant = overnightChecked.instant;
          if (!invalidTimeError && !overnightChecked.exists) {
            invalidTimeError = `${formatClock12Hour(endHour, endMinute)} does not exist on ${formatCalendarDate(nextDay)} due to Daylight Saving Time.`;
          }
        }
      }
    } else if (parsedDateSpec && parsedDateSpec.spanDays > 0) {
      // Multi-day date range with an appended single time (e.g. "Sync Dec 20 - Dec 22 4pm")
      const finalCalDate = addCalendarDays(startResolved.calendarDate, parsedDateSpec.spanDays);
      const startParts = getGridZonedParts(startInstant.getTime(), timeZone);
      const endMinuteOnFinalDay = Math.min(
        1439,
        startParts.hour * 60 + startParts.minute + resolvedDurationMinutes,
      );
      const finalEndMs = zonedDateTimeToMs(
        formatCalendarDate(finalCalDate),
        endMinuteOnFinalDay,
        timeZone,
        "earlier",
      );
      endInstant =
        finalEndMs > startInstant.getTime()
          ? new Date(finalEndMs)
          : new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
    } else {
      endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
    }

    startIso = startInstant.toISOString();
    endIso = endInstant.toISOString();
    finalDurationMinutes = Math.max(
      1,
      Math.round((endInstant.getTime() - startInstant.getTime()) / 60000),
    );
  } else if (dateOnlySpan && dateChrono) {
    hasExplicitDate = true;
    // Date typed without explicit time: preserve timed slot time-of-day if present, else all-day
    if (slotRange && !slotIsAllDay && !dateChrono.end && slotStartDate) {
      const slotTimeParts = getZonedParts(slotStartDate, timeZone);
      const checked = zonedWallClockToValidatedDate(
        {
          ...dateOnlySpan.startCal,
          hour: slotTimeParts.hour,
          minute: slotTimeParts.minute,
          second: 0,
        },
        timeZone,
      );
      if (!checked.exists) {
        invalidTimeError = `${formatClock12Hour(slotTimeParts.hour, slotTimeParts.minute)} does not exist on ${formatCalendarDate(dateOnlySpan.startCal)} due to Daylight Saving Time.`;
      }
      const startInstant = checked.instant;
      const endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
      startIso = startInstant.toISOString();
      endIso = endInstant.toISOString();
    } else {
      isAllDay = true;
      const range = allDayDatesToIsoRange(dateOnlySpan.startCal, dateOnlySpan.endCalExclusive);
      startIso = range.startIso;
      endIso = range.endIso;
      allDayStartDate = range.allDayStartDate;
      allDayEndDateExclusive = range.allDayEndDateExclusive;
      finalDurationMinutes =
        daysBetweenCalendarDates(dateOnlySpan.startCal, dateOnlySpan.endCalExclusive) * 1440;
    }
  } else if (slotRange && slotIsAllDay && slotCalendarDate) {
    isAllDay = true;
    const slotEndCal =
      slotEndDate && !Number.isNaN(slotEndDate.getTime())
        ? parseIsoCalendarDate(slotRange.endIso, timeZone, true)
        : addCalendarDays(slotCalendarDate, 1);
    const endCalExclusive =
      compareCalendarDates(slotEndCal, slotCalendarDate) > 0
        ? slotEndCal
        : addCalendarDays(slotCalendarDate, 1);
    const range = allDayDatesToIsoRange(slotCalendarDate, endCalExclusive);
    startIso = range.startIso;
    endIso = range.endIso;
    allDayStartDate = range.allDayStartDate;
    allDayEndDateExclusive = range.allDayEndDateExclusive;
    finalDurationMinutes = daysBetweenCalendarDates(slotCalendarDate, endCalExclusive) * 1440;
  } else if (slotRange && slotStartDate && !Number.isNaN(slotStartDate.getTime())) {
    const startInstant = slotStartDate;
    const endInstant =
      durationResult.durationMinutes != null
        ? new Date(startInstant.getTime() + durationResult.durationMinutes * 60000)
        : slotEndDate && slotEndDate.getTime() > startInstant.getTime()
          ? slotEndDate
          : new Date(startInstant.getTime() + defaultDurationMinutes * 60000);
    startIso = startInstant.toISOString();
    endIso = endInstant.toISOString();
    finalDurationMinutes = Math.max(
      1,
      Math.round((endInstant.getTime() - startInstant.getTime()) / 60000),
    );
  } else {
    const startInstant = snapToNextHalfHour(now, timeZone);
    const endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
    startIso = startInstant.toISOString();
    endIso = endInstant.toISOString();
  }

  return {
    rawInput,
    title,
    startIso,
    endIso,
    isAllDay,
    timeZone,
    allDayStartDate,
    allDayEndDateExclusive,
    durationMinutes: finalDurationMinutes,
    resolvedTimedDurationMinutes: resolvedDurationMinutes,
    location: locationResult.location,
    inlineVideoCall: videoResult.inlineVideoCall,
    attendeeEmails: emailResult.emails,
    invalidAttendeeTokens: emailResult.invalidAttendeeTokens,
    invalidTimeError,
    hasExplicitDate,
    hasExplicitTime,
    hasExplicitDuration: durationResult.durationMinutes != null,
    hasExplicitAllDay,
    timeInstructionKey,
    isWinningTimeDefinite,
    dateInstructionKey,
    parsedDateSpec,
  };
}

export function draftToCreateEventRequest(
  draft: ParsedQuickEventDraft,
  target: {
    accountId: string;
    subCalendarId?: string;
    extraAttendeeEmails?: string[];
    createMeetLink?: boolean;
    videoCallMode?: VideoCallMode;
    customConferenceUrl?: string;
    description?: string;
  },
): CreateEventRequest {
  const mergedEmails: string[] = [];
  const seen = new Set<string>();
  for (const email of [...draft.attendeeEmails, ...(target.extraAttendeeEmails ?? [])]) {
    const normalized = email.trim().toLowerCase();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      mergedEmails.push(normalized);
    }
  }

  let videoFields: Pick<
    CreateEventRequest,
    "createMeetLink" | "videoCallMode" | "customConferenceUrl"
  >;
  if (target.videoCallMode === "custom_url" && target.customConferenceUrl?.trim()) {
    videoFields = {
      createMeetLink: false,
      videoCallMode: "custom_url",
      customConferenceUrl: target.customConferenceUrl.trim(),
    };
  } else if (target.videoCallMode === "google_meet") {
    videoFields = {
      createMeetLink: true,
      videoCallMode: "google_meet",
    };
  } else if (target.videoCallMode === "none") {
    videoFields = {
      createMeetLink: false,
      videoCallMode: "none",
    };
  } else if (target.createMeetLink !== undefined) {
    videoFields = {
      createMeetLink: Boolean(target.createMeetLink),
    };
  } else if (draft.inlineVideoCall?.mode === "custom_url") {
    videoFields = {
      createMeetLink: false,
      videoCallMode: "custom_url",
      customConferenceUrl: draft.inlineVideoCall.url,
    };
  } else if (draft.inlineVideoCall?.mode === "google_meet") {
    videoFields = {
      createMeetLink: true,
      videoCallMode: "google_meet",
    };
  } else {
    videoFields = {
      createMeetLink: false,
    };
  }

  return {
    accountId: target.accountId,
    ...(target.subCalendarId ? { subCalendarId: target.subCalendarId } : {}),
    title: draft.title.trim(),
    startIso: draft.startIso,
    endIso: draft.endIso,
    isAllDay: draft.isAllDay,
    timeZone: draft.timeZone,
    ...(draft.location ? { location: draft.location } : {}),
    ...(target.description ? { description: target.description } : {}),
    attendeeEmails: mergedEmails,
    ...videoFields,
  };
}
