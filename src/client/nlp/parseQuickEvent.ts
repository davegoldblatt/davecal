import * as chrono from "chrono-node";
import type { CreateEventRequest, TimeSlotRange } from "@/types/calendar";

export interface ParseQuickEventOptions {
  input: string;
  now?: Date;
  timeZone?: string;
  defaultDurationMinutes?: number;
  initialSlotRange?: TimeSlotRange | null;
  initialSlotIsAllDay?: boolean;
}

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
  location: string | null;
  attendeeEmails: string[];
  invalidAttendeeTokens: string[];
  hasExplicitDate: boolean;
  hasExplicitTime: boolean;
  hasExplicitDuration: boolean;
  hasExplicitAllDay: boolean;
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
const ALL_DAY_REGEX = /(?:^|\s)all[- ]?day(?=$|[\s,;])/i;
const RELATIVE_START_REGEX =
  /(?:^|\s)in\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)(?=$|[\s,;])/i;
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
    }
  }

  return { year, month, day, hour, minute, second, weekday };
}

function getTimezoneOffsetMinutes(instant: Date, timeZone: string): number {
  const p = getZonedParts(instant, timeZone);
  const zonedUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const roundedInstantMs = Math.floor(instant.getTime() / 1000) * 1000;
  return (zonedUtcMs - roundedInstantMs) / 60000;
}

function zonedWallClockToDate(
  parts: CalendarDateParts & { hour: number; minute: number; second?: number },
  timeZone: string,
): Date {
  const second = parts.second ?? 0;
  const targetUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    second,
  );
  const offset1 = getTimezoneOffsetMinutes(new Date(targetUtcMs), timeZone);
  let candidate = new Date(targetUtcMs - offset1 * 60000);
  const offset2 = getTimezoneOffsetMinutes(candidate, timeZone);
  if (offset2 !== offset1) {
    candidate = new Date(targetUtcMs - offset2 * 60000);
  }
  return candidate;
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

function extractAllDayFlag(text: string): {
  hasExplicitAllDay: boolean;
  cleanedText: string;
} {
  const match = text.match(ALL_DAY_REGEX);
  if (!match) {
    return { hasExplicitAllDay: false, cleanedText: text };
  }
  return {
    hasExplicitAllDay: true,
    cleanedText: text.replace(ALL_DAY_REGEX, " "),
  };
}

function extractRelativeStart(
  text: string,
  now: Date,
): {
  relativeStartDate: Date | null;
  cleanedText: string;
} {
  const match = text.match(RELATIVE_START_REGEX);
  if (!match) {
    return { relativeStartDate: null, cleanedText: text };
  }
  const value = Number.parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  const minutes = unit.startsWith("h") ? value * 60 : value;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) {
    return { relativeStartDate: null, cleanedText: text };
  }
  const relativeStartDate = new Date(now.getTime() + Math.round(minutes * 60000));
  return {
    relativeStartDate,
    cleanedText: text.replace(RELATIVE_START_REGEX, " "),
  };
}

function extractDuration(text: string): {
  durationMinutes: number | null;
  cleanedText: string;
} {
  const compound = text.match(COMPOUND_DURATION_REGEX);
  if (compound) {
    const hours = Number.parseInt(compound[1], 10);
    const mins = Number.parseInt(compound[2], 10);
    const total = hours * 60 + mins;
    if (total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        cleanedText: text.replace(COMPOUND_DURATION_REGEX, " "),
      };
    }
  }

  const hoursMatch = text.match(HOURS_DURATION_REGEX);
  if (hoursMatch) {
    const total = Math.round(Number.parseFloat(hoursMatch[1]) * 60);
    if (Number.isFinite(total) && total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        cleanedText: text.replace(HOURS_DURATION_REGEX, " "),
      };
    }
  }

  const minsMatch = text.match(MINUTES_DURATION_REGEX);
  if (minsMatch) {
    const total = Number.parseInt(minsMatch[1], 10);
    if (total > 0 && total <= 1440) {
      return {
        durationMinutes: total,
        cleanedText: text.replace(MINUTES_DURATION_REGEX, " "),
      };
    }
  }

  return { durationMinutes: null, cleanedText: text };
}

function stripSpan(text: string, index: number, length: number): string {
  return `${text.slice(0, index)} ${text.slice(index + length)}`;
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

function resolveChronoDateParts(
  components: chrono.ParsedComponents,
  fallbackDate: CalendarDateParts,
  timeZone: string,
  now: Date,
  applyForwardDate: boolean,
  anchorToDate?: CalendarDateParts | null,
): { instant: Date; calendarDate: CalendarDateParts; hasTime: boolean; hasDate: boolean } {
  const hasExplicitZone = components.isCertain("timezoneOffset");
  const hasTime =
    components.isCertain("hour") ||
    components.isCertain("minute") ||
    components.tags().has("result/relativeDateAndTime");
  const hasExplicitCalendarDate =
    components.isCertain("day") ||
    components.isCertain("month") ||
    components.isCertain("year") ||
    components.tags().has("result/relativeDate");
  const hasWeekdayOnly =
    components.isCertain("weekday") &&
    !components.isCertain("day") &&
    !components.isCertain("month");
  const hasDate = hasExplicitCalendarDate || hasWeekdayOnly;

  const hour = components.get("hour") ?? 12;
  const minute = components.get("minute") ?? 0;
  const second = components.get("second") ?? 0;

  if (hasExplicitZone) {
    const explicitOffsetMinutes = components.get("timezoneOffset") ?? 0;
    const explicitNow = new Date(now.getTime() + explicitOffsetMinutes * 60000);
    const explicitFallbackDate: CalendarDateParts = {
      year: explicitNow.getUTCFullYear(),
      month: explicitNow.getUTCMonth() + 1,
      day: explicitNow.getUTCDate(),
    };
    let year = components.isCertain("year")
      ? (components.get("year") ?? explicitFallbackDate.year)
      : explicitFallbackDate.year;
    let month = components.isCertain("month")
      ? (components.get("month") ?? explicitFallbackDate.month)
      : explicitFallbackDate.month;
    let day = components.isCertain("day")
      ? (components.get("day") ?? explicitFallbackDate.day)
      : explicitFallbackDate.day;

    if (!hasDate && anchorToDate) {
      year = anchorToDate.year;
      month = anchorToDate.month;
      day = anchorToDate.day;
    } else if (hasWeekdayOnly) {
      year = components.get("year") ?? fallbackDate.year;
      month = components.get("month") ?? fallbackDate.month;
      day = components.get("day") ?? fallbackDate.day;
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
        components.isCertain("month") &&
        components.isCertain("day") &&
        !components.isCertain("year") &&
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
    };
  }

  let calDate: CalendarDateParts;
  if (!hasDate) {
    calDate = anchorToDate ? { ...anchorToDate } : { ...fallbackDate };
  } else {
    calDate = {
      year: components.isCertain("year")
        ? (components.get("year") ?? fallbackDate.year)
        : fallbackDate.year,
      month: components.get("month") ?? fallbackDate.month,
      day: components.get("day") ?? fallbackDate.day,
    };
    if (hasWeekdayOnly) {
      calDate = {
        year: components.get("year") ?? fallbackDate.year,
        month: components.get("month") ?? fallbackDate.month,
        day: components.get("day") ?? fallbackDate.day,
      };
    }
  }

  let resolved = zonedWallClockToDate(
    { ...calDate, hour, minute, second },
    timeZone,
  );

  if (applyForwardDate) {
    if (!hasDate && !anchorToDate && hasTime && resolved.getTime() <= now.getTime()) {
      calDate = addCalendarDays(calDate, 1);
      resolved = zonedWallClockToDate({ ...calDate, hour, minute, second }, timeZone);
    } else if (hasWeekdayOnly) {
      if (
        compareCalendarDates(calDate, fallbackDate) < 0 ||
        (compareCalendarDates(calDate, fallbackDate) === 0 &&
          hasTime &&
          resolved.getTime() <= now.getTime())
      ) {
        calDate = addCalendarDays(calDate, 7);
        resolved = zonedWallClockToDate({ ...calDate, hour, minute, second }, timeZone);
      }
    } else if (
      components.isCertain("month") &&
      components.isCertain("day") &&
      !components.isCertain("year")
    ) {
      const dateIsPast = hasTime
        ? resolved.getTime() <= now.getTime()
        : compareCalendarDates(calDate, fallbackDate) < 0;
      if (dateIsPast) {
        calDate = { ...calDate, year: calDate.year + 1 };
        resolved = zonedWallClockToDate({ ...calDate, hour, minute, second }, timeZone);
      }
    }
  }

  return {
    instant: resolved,
    calendarDate: calDate,
    hasTime,
    hasDate,
  };
}

function choosePrimaryChronoResult(results: chrono.ParsedResult[]): chrono.ParsedResult | null {
  if (results.length === 0) {
    return null;
  }
  if (results.length === 1) {
    return results[0];
  }
  // Prefer result with both explicit date & time, or explicit time, preferring the later token
  let best = results[results.length - 1];
  let bestScore = -1;
  for (const r of results) {
    const hasTime = r.start.isCertain("hour") || r.start.isCertain("minute");
    const hasDate =
      r.start.isCertain("day") ||
      r.start.isCertain("month") ||
      r.start.isCertain("weekday") ||
      r.start.tags().has("result/relativeDate");
    const score = (hasDate ? 2 : 0) + (hasTime ? 3 : 0) + (r.end ? 1 : 0);
    if (score >= bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

export function parseQuickEvent(options: ParseQuickEventOptions): ParsedQuickEventDraft {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone || resolveSystemTimeZone();
  const defaultDurationMinutes = options.defaultDurationMinutes ?? 30;
  const rawInput = options.input;

  const emailResult = extractAttendeeEmails(rawInput);
  const allDayResult = extractAllDayFlag(emailResult.cleanedText);
  const relativeStartResult = extractRelativeStart(allDayResult.cleanedText, now);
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

  const chronoResults = chrono.en.casual.parse(
    workingForChrono,
    { instant: refWallUtc, timezone: 0 },
    { forwardDate: false },
  );
  const primaryChrono = choosePrimaryChronoResult(chronoResults);

  const textWithoutDate = primaryChrono
    ? stripSpan(workingForChrono, primaryChrono.index, primaryChrono.text.length)
    : workingForChrono;
  const locationResult = extractLocation(textWithoutDate);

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

  let isAllDay = false;
  let startIso: string;
  let endIso: string;
  let allDayStartDate: string | null = null;
  let allDayEndDateExclusive: string | null = null;
  let finalDurationMinutes = resolvedDurationMinutes;
  let hasExplicitDate = false;
  let hasExplicitTime = false;

  if (relativeStartResult.relativeStartDate) {
    hasExplicitDate = true;
    hasExplicitTime = true;
    const startInstant = relativeStartResult.relativeStartDate;
    const endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
    startIso = startInstant.toISOString();
    endIso = endInstant.toISOString();
  } else if (primaryChrono) {
    const startResolved = resolveChronoDateParts(
      primaryChrono.start,
      nowParts,
      timeZone,
      now,
      true,
      slotCalendarDate,
    );
    hasExplicitDate = startResolved.hasDate;
    hasExplicitTime = startResolved.hasTime;

    if (allDayResult.hasExplicitAllDay) {
      isAllDay = true;
      const startCal = hasExplicitDate
        ? startResolved.calendarDate
        : (slotCalendarDate ?? { year: nowParts.year, month: nowParts.month, day: nowParts.day });
      let endCalExclusive = addCalendarDays(startCal, 1);
      if (primaryChrono.end) {
        const endResolved = resolveChronoDateParts(
          primaryChrono.end,
          startCal,
          timeZone,
          now,
          false,
          startCal,
        );
        let endCal = endResolved.calendarDate;
        if (compareCalendarDates(endCal, startCal) < 0 && !primaryChrono.end.isCertain("year")) {
          endCal = { ...endCal, year: endCal.year + 1 };
        }
        if (compareCalendarDates(endCal, startCal) >= 0) {
          endCalExclusive = addCalendarDays(endCal, 1);
        }
      }
      const range = allDayDatesToIsoRange(startCal, endCalExclusive);
      startIso = range.startIso;
      endIso = range.endIso;
      allDayStartDate = range.allDayStartDate;
      allDayEndDateExclusive = range.allDayEndDateExclusive;
      finalDurationMinutes = daysBetweenCalendarDates(startCal, endCalExclusive) * 1440;
    } else if (hasExplicitDate && !hasExplicitTime) {
      // Date typed without explicit time: preserve timed slot time-of-day if present, else all-day
      if (slotRange && !slotIsAllDay && !primaryChrono.end && slotStartDate) {
        const slotTimeParts = getZonedParts(slotStartDate, timeZone);
        const startInstant = zonedWallClockToDate(
          {
            ...startResolved.calendarDate,
            hour: slotTimeParts.hour,
            minute: slotTimeParts.minute,
            second: 0,
          },
          timeZone,
        );
        const endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
        startIso = startInstant.toISOString();
        endIso = endInstant.toISOString();
      } else {
        isAllDay = true;
        const startCal = startResolved.calendarDate;
        let endCalExclusive = addCalendarDays(startCal, 1);
        if (primaryChrono.end) {
          const endResolved = resolveChronoDateParts(
            primaryChrono.end,
            startCal,
            timeZone,
            now,
            false,
            startCal,
          );
          let endCal = endResolved.calendarDate;
          if (compareCalendarDates(endCal, startCal) < 0 && !primaryChrono.end.isCertain("year")) {
            endCal = { ...endCal, year: endCal.year + 1 };
          }
          if (compareCalendarDates(endCal, startCal) >= 0) {
            endCalExclusive = addCalendarDays(endCal, 1);
          }
        }
        const range = allDayDatesToIsoRange(startCal, endCalExclusive);
        startIso = range.startIso;
        endIso = range.endIso;
        allDayStartDate = range.allDayStartDate;
        allDayEndDateExclusive = range.allDayEndDateExclusive;
        finalDurationMinutes = daysBetweenCalendarDates(startCal, endCalExclusive) * 1440;
      }
    } else {
      // Timed event (hasExplicitTime is true, possibly with explicit date or anchored date)
      const startInstant = startResolved.instant;
      let endInstant: Date;
      if (durationResult.durationMinutes != null) {
        endInstant = new Date(startInstant.getTime() + durationResult.durationMinutes * 60000);
      } else if (primaryChrono.end) {
        const endResolved = resolveChronoDateParts(
          primaryChrono.end,
          startResolved.calendarDate,
          timeZone,
          startInstant,
          false,
          startResolved.calendarDate,
        );
        endInstant = endResolved.instant;
        if (endInstant.getTime() <= startInstant.getTime()) {
          // Handle ambiguous ranges like "11am - 1" or overnight "11pm - 1am"
          const plus12h = new Date(endInstant.getTime() + 12 * 3600000);
          if (!primaryChrono.end.isCertain("meridiem") && plus12h.getTime() > startInstant.getTime()) {
            endInstant = plus12h;
          } else {
            const nextDay = addCalendarDays(startResolved.calendarDate, 1);
            const endParts = getZonedParts(endInstant, timeZone);
            endInstant = zonedWallClockToDate(
              { ...nextDay, hour: endParts.hour, minute: endParts.minute, second: 0 },
              timeZone,
            );
          }
        }
      } else {
        endInstant = new Date(startInstant.getTime() + resolvedDurationMinutes * 60000);
      }
      startIso = startInstant.toISOString();
      endIso = endInstant.toISOString();
      finalDurationMinutes = Math.max(
        1,
        Math.round((endInstant.getTime() - startInstant.getTime()) / 60000),
      );
    }
  } else if (allDayResult.hasExplicitAllDay) {
    isAllDay = true;
    const startCal = slotCalendarDate ?? {
      year: nowParts.year,
      month: nowParts.month,
      day: nowParts.day,
    };
    const endCalExclusive = addCalendarDays(startCal, 1);
    const range = allDayDatesToIsoRange(startCal, endCalExclusive);
    startIso = range.startIso;
    endIso = range.endIso;
    allDayStartDate = range.allDayStartDate;
    allDayEndDateExclusive = range.allDayEndDateExclusive;
    finalDurationMinutes = 1440;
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
    location: locationResult.location,
    attendeeEmails: emailResult.emails,
    invalidAttendeeTokens: emailResult.invalidAttendeeTokens,
    hasExplicitDate,
    hasExplicitTime,
    hasExplicitDuration: durationResult.durationMinutes != null,
    hasExplicitAllDay: allDayResult.hasExplicitAllDay,
  };
}

export function draftToCreateEventRequest(
  draft: ParsedQuickEventDraft,
  target: {
    accountId: string;
    subCalendarId?: string;
    extraAttendeeEmails?: string[];
    createMeetLink?: boolean;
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
    createMeetLink: Boolean(target.createMeetLink),
  };
}
