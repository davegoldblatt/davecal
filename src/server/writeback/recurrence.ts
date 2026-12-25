import { zonedDayStartMs } from "../../client/layout/dateGrid";

export interface GoogleDateField {
  date?: string | null;
  dateTime?: string | null;
  timeZone?: string | null;
}

function addDaysToYmd(ymd: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!match) return ymd;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  return d.toISOString().slice(0, 10);
}

function formatUtcRruleUntil(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function formatDateRruleUntil(ymd: string): string {
  return ymd.replace(/-/g, "");
}

function zonedWallDateTimeToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  });
  const targetLocalUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetLocalUtc;
  for (let i = 0; i < 2; i += 1) {
    const map: Record<string, number> = {};
    let dayPeriod: string | undefined;
    for (const part of fmt.formatToParts(new Date(guess))) {
      if (part.type === "dayPeriod") {
        dayPeriod = part.value;
      } else if (part.type !== "literal") {
        map[part.type] = Number(part.value);
      }
    }
    let h = map.hour === 24 ? 0 : (map.hour ?? 0);
    if (dayPeriod) {
      const lower = dayPeriod.trim().toLowerCase();
      if (lower.startsWith("p") && h >= 1 && h <= 11) h += 12;
      else if (lower.startsWith("a") && h === 12) h = 0;
    }
    const obs = Date.UTC(
      map.year ?? 1970,
      (map.month ?? 1) - 1,
      map.day ?? 1,
      h,
      map.minute ?? 0,
      map.second ?? 0,
    );
    guess -= obs - targetLocalUtc;
  }
  return guess;
}

export function getGoogleDateComparableMs(
  field: GoogleDateField | undefined,
  fallbackTimeZone = "UTC",
): number {
  if (!field) return 0;
  if (field.dateTime) {
    return new Date(field.dateTime).getTime();
  }
  if (field.date) {
    return zonedDayStartMs(field.date.slice(0, 10), field.timeZone || fallbackTimeZone || "UTC");
  }
  return 0;
}

/**
 * Extracts original occurrence timestamp from standard Google recurring instance IDs (`<master>_YYYYMMDD` or `<master>_YYYYMMDDTHHMMSSZ`).
 */
export function parseOriginalStartMsFromGoogleInstanceId(
  googleEventId: string,
  timeZone = "UTC",
): number | null {
  const dtMatch = /_(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(googleEventId);
  if (dtMatch) {
    return Date.UTC(
      Number(dtMatch[1]),
      Number(dtMatch[2]) - 1,
      Number(dtMatch[3]),
      Number(dtMatch[4]),
      Number(dtMatch[5]),
      Number(dtMatch[6]),
    );
  }
  const dateMatch = /_(\d{4})(\d{2})(\d{2})$/.exec(googleEventId);
  if (dateMatch) {
    return zonedDayStartMs(
      `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`,
      timeZone || "UTC",
    );
  }
  return null;
}

export function parseRruleCount(recurrence: string[] | undefined): number | null {
  if (!recurrence) return null;
  for (const line of recurrence) {
    if (!line.toUpperCase().startsWith("RRULE:")) continue;
    const match = /(?:^|;)COUNT=(\d+)(?:;|$)/i.exec(line.slice(6));
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

function updateRruleParams(
  rruleLine: string,
  updates: { removeKeys?: string[]; set?: Record<string, string> },
): string {
  const rawBody = rruleLine.slice(6);
  const removeSet = new Set((updates.removeKeys ?? []).map((k) => k.toUpperCase()));
  const pairs: string[] = [];

  for (const part of rawBody.split(";")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    if (removeSet.has(key) || (updates.set && key in updates.set)) {
      continue;
    }
    pairs.push(part);
  }

  if (updates.set) {
    for (const [key, value] of Object.entries(updates.set)) {
      pairs.push(`${key.toUpperCase()}=${value}`);
    }
  }

  return `RRULE:${pairs.join(";")}`;
}

function parseRecurrenceTokenMs(
  token: string,
  tzid: string | null,
  fallbackTimeZone: string,
): number | null {
  const trimmed = token.trim();
  const utcDt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(trimmed);
  if (utcDt) {
    return Date.UTC(
      Number(utcDt[1]),
      Number(utcDt[2]) - 1,
      Number(utcDt[3]),
      Number(utcDt[4]),
      Number(utcDt[5]),
      Number(utcDt[6]),
    );
  }
  const localDt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(trimmed);
  if (localDt) {
    return zonedWallDateTimeToMs(
      Number(localDt[1]),
      Number(localDt[2]),
      Number(localDt[3]),
      Number(localDt[4]),
      Number(localDt[5]),
      Number(localDt[6]),
      tzid || fallbackTimeZone || "UTC",
    );
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    return zonedDayStartMs(
      `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`,
      tzid || fallbackTimeZone || "UTC",
    );
  }
  return null;
}

function formatWallDateTimeInTimeZone(ms: number, timeZone: string): string {
  const parts = extractStartWallParts({ dateTime: new Date(ms).toISOString() }, timeZone);
  if (!parts) {
    return formatUtcRruleUntil(new Date(ms));
  }
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  const hh = String(parts.hour).padStart(2, "0");
  const mm = String(parts.minute).padStart(2, "0");
  const ss = String(parts.second).padStart(2, "0");
  return `${y}${m}${d}T${hh}${mm}${ss}`;
}

interface TailDateTokenTransform {
  readonly seriesTimeZone: string;
  readonly effectiveDayDelta: number;
  readonly newWall: ParsedWallDateTime;
}

function shiftTailRecurrenceDateListLine(
  propName: string,
  originalPrefix: string,
  tzid: string | null,
  afterTokens: readonly { raw: string; ms: number }[],
  transform: TailDateTokenTransform | null,
): string | null {
  if (afterTokens.length === 0) {
    return null;
  }
  if (!transform) {
    return `${originalPrefix}:${afterTokens.map((t) => t.raw).join(",")}`;
  }

  const { seriesTimeZone, effectiveDayDelta, newWall } = transform;

  if (newWall.isAllDay) {
    const shiftedDates = afterTokens.map((tok) => {
      const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(tok.raw);
      const baseYmd = dateOnly
        ? `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`
        : (() => {
            const wall = extractStartWallParts(
              { dateTime: new Date(tok.ms).toISOString() },
              seriesTimeZone,
            )!;
            return `${String(wall.year).padStart(4, "0")}-${String(wall.month).padStart(2, "0")}-${String(wall.day).padStart(2, "0")}`;
          })();
      return formatDateRruleUntil(addDaysToYmd(baseYmd, effectiveDayDelta));
    });
    return `${propName};VALUE=DATE:${shiftedDates.join(",")}`;
  }

  const allUtcZ = !tzid && afterTokens.every((t) => t.raw.toUpperCase().endsWith("Z"));
  const allFloatingLocal =
    !tzid &&
    !/VALUE=DATE/i.test(originalPrefix) &&
    afterTokens.every((t) => /^\d{8}T\d{6}$/.test(t.raw));

  const targetPrefix = tzid
    ? `${propName};TZID=${tzid}`
    : allUtcZ
      ? propName
      : allFloatingLocal
        ? originalPrefix
        : seriesTimeZone === "UTC"
          ? propName
          : `${propName};TZID=${seriesTimeZone}`;

  const shiftedTokens = afterTokens.map((tok) => {
    const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(tok.raw);
    const tokWall = dateOnly
      ? {
          year: Number(dateOnly[1]),
          month: Number(dateOnly[2]),
          day: Number(dateOnly[3]),
        }
      : extractStartWallParts({ dateTime: new Date(tok.ms).toISOString() }, seriesTimeZone)!;
    const shiftedDate = new Date(
      Date.UTC(tokWall.year, tokWall.month - 1, tokWall.day + effectiveDayDelta),
    );
    const sy = shiftedDate.getUTCFullYear();
    const sm = shiftedDate.getUTCMonth() + 1;
    const sd = shiftedDate.getUTCDate();

    if (allFloatingLocal) {
      return `${String(sy).padStart(4, "0")}${String(sm).padStart(2, "0")}${String(sd).padStart(2, "0")}T${String(newWall.hour).padStart(2, "0")}${String(newWall.minute).padStart(2, "0")}${String(newWall.second).padStart(2, "0")}`;
    }

    const shiftedMs = zonedWallDateTimeToMs(
      sy,
      sm,
      sd,
      newWall.hour,
      newWall.minute,
      newWall.second,
      seriesTimeZone,
    );
    if (tzid) {
      return formatWallDateTimeInTimeZone(shiftedMs, tzid);
    }
    if (allUtcZ || seriesTimeZone === "UTC") {
      return formatUtcRruleUntil(new Date(shiftedMs));
    }
    return formatWallDateTimeInTimeZone(shiftedMs, seriesTimeZone);
  });

  return `${targetPrefix}:${shiftedTokens.join(",")}`;
}

function partitionRecurrenceDateListLine(
  line: string,
  boundaryMs: number,
  fallbackTimeZone: string,
  tailTransform: TailDateTokenTransform | null,
): { beforeLine: string | null; afterLine: string | null } {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) {
    return { beforeLine: null, afterLine: null };
  }
  const prefix = line.slice(0, colonIdx);
  const propName = prefix.split(";")[0].trim().toUpperCase();
  const valuesPart = line.slice(colonIdx + 1);
  const tzMatch = /(?:^|;)TZID=([^;:]+)/i.exec(prefix);
  const tzid = tzMatch ? tzMatch[1].trim() : null;

  const beforeTokens: string[] = [];
  const afterTokens: Array<{ raw: string; ms: number }> = [];

  for (const token of valuesPart.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const ms = parseRecurrenceTokenMs(trimmed, tzid, fallbackTimeZone);
    if (ms === null) continue;
    if (ms < boundaryMs) {
      beforeTokens.push(trimmed);
    } else {
      afterTokens.push({ raw: trimmed, ms });
    }
  }

  return {
    beforeLine: beforeTokens.length > 0 ? `${prefix}:${beforeTokens.join(",")}` : null,
    afterLine: shiftTailRecurrenceDateListLine(
      propName,
      prefix,
      tzid,
      afterTokens,
      tailTransform,
    ),
  };
}

export interface SplitRecurrenceResult {
  masterRecurrence: string[];
  splitRecurrence: string[];
}

export class UnsupportedRecurrenceDayShiftError extends Error {
  constructor(
    message = "This recurring schedule pins multiple or ordinal days and cannot shift dates via 'This and following'; move 'This event' only.",
  ) {
    super(message);
    this.name = "UnsupportedRecurrenceDayShiftError";
  }
}

function parseRruleParamMap(rruleLine: string): Map<string, string> {
  const map = new Map<string, string>();
  const body = rruleLine.slice(6);
  for (const part of body.split(";")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    const val = part.slice(eqIdx + 1).trim().toUpperCase();
    if (key) {
      map.set(key, val);
    }
  }
  return map;
}

function resolveShiftedRruleSetUpdates(
  rruleLine: string,
  origWall: ParsedWallDateTime,
  newWall: ParsedWallDateTime,
): { updates: Record<string, string>; allowsRawDayDelta: boolean } {
  const sameCalendarDate =
    origWall.year === newWall.year &&
    origWall.month === newWall.month &&
    origWall.day === newWall.day;
  if (sameCalendarDate) {
    return { updates: {}, allowsRawDayDelta: false };
  }

  const params = parseRruleParamMap(rruleLine);
  const freq = params.get("FREQ") ?? "";
  const byDay = params.get("BYDAY");
  const byMonthDay = params.get("BYMONTHDAY");
  const byMonth = params.get("BYMONTH");
  const hasComplexPin =
    params.has("BYYEARDAY") ||
    params.has("BYWEEKNO") ||
    params.has("BYSETPOS");

  if (
    !hasComplexPin &&
    byDay === undefined &&
    byMonthDay === undefined &&
    byMonth === undefined
  ) {
    return { updates: {}, allowsRawDayDelta: true };
  }

  if (
    !hasComplexPin &&
    freq === "WEEKLY" &&
    byDay !== undefined &&
    byMonthDay === undefined &&
    byMonth === undefined &&
    /^(?:SU|MO|TU|WE|TH|FR|SA)$/.test(byDay)
  ) {
    const newDow = dayOfWeekUtc(newWall.year, newWall.month, newWall.day);
    return {
      updates: { BYDAY: newDow },
      allowsRawDayDelta: true,
    };
  }

  if (
    !hasComplexPin &&
    freq === "MONTHLY" &&
    byDay === undefined &&
    byMonth === undefined &&
    byMonthDay !== undefined &&
    /^\d{1,2}$/.test(byMonthDay) &&
    Number(byMonthDay) === origWall.day
  ) {
    return {
      updates: { BYMONTHDAY: String(newWall.day) },
      allowsRawDayDelta: false,
    };
  }

  if (
    !hasComplexPin &&
    freq === "YEARLY" &&
    byDay === undefined &&
    (byMonth === undefined ||
      (/^\d{1,2}$/.test(byMonth) && Number(byMonth) === origWall.month)) &&
    (byMonthDay === undefined ||
      (/^\d{1,2}$/.test(byMonthDay) && Number(byMonthDay) === origWall.day))
  ) {
    const updates: Record<string, string> = {};
    if (byMonth !== undefined) updates.BYMONTH = String(newWall.month);
    if (byMonthDay !== undefined) updates.BYMONTHDAY = String(newWall.day);
    return {
      updates,
      allowsRawDayDelta: false,
    };
  }

  throw new UnsupportedRecurrenceDayShiftError();
}

/**
 * Rewrites recurrence rules (RRULE + EXDATE/RDATE) when shifting a recurring series'
 * start date/time in place (e.g. moving the first occurrence with `scope: "following"`).
 */
export function shiftRecurrenceRulesForNewStart(params: {
  recurrence: string[];
  originalStart: GoogleDateField;
  newStart?: GoogleDateField;
  calendarTimeZone?: string;
}): string[] {
  if (!params.newStart) {
    return [...params.recurrence];
  }
  const tz =
    params.newStart.timeZone ||
    params.originalStart.timeZone ||
    params.calendarTimeZone ||
    "UTC";
  const origWall = extractStartWallParts(params.originalStart, tz);
  const newWall = extractStartWallParts(params.newStart, tz);
  if (!origWall || !newWall) {
    return [...params.recurrence];
  }

  const rawDayDelta = Math.round(
    (Date.UTC(newWall.year, newWall.month - 1, newWall.day) -
      Date.UTC(origWall.year, origWall.month - 1, origWall.day)) /
      86_400_000,
  );
  const rruleLine = params.recurrence.find((l) =>
    l.toUpperCase().startsWith("RRULE:"),
  );
  const rruleShift = rruleLine
    ? resolveShiftedRruleSetUpdates(rruleLine, origWall, newWall)
    : { updates: {}, allowsRawDayDelta: true };
  const effectiveDayDelta = rruleShift.allowsRawDayDelta ? rawDayDelta : 0;
  const changed =
    origWall.isAllDay !== newWall.isAllDay ||
    effectiveDayDelta !== 0 ||
    origWall.hour !== newWall.hour ||
    origWall.minute !== newWall.minute ||
    origWall.second !== newWall.second;
  const tailTransform: TailDateTokenTransform | null = changed
    ? { seriesTimeZone: tz, effectiveDayDelta, newWall }
    : null;

  const out: string[] = [];
  for (const line of params.recurrence) {
    const upper = line.toUpperCase();
    if (upper.startsWith("EXDATE") || upper.startsWith("RDATE")) {
      const { afterLine } = partitionRecurrenceDateListLine(
        line,
        Number.MIN_SAFE_INTEGER,
        tz,
        tailTransform,
      );
      if (afterLine) out.push(afterLine);
      continue;
    }
    if (upper.startsWith("RRULE:")) {
      const shifted = resolveShiftedRruleSetUpdates(line, origWall, newWall);
      out.push(
        Object.keys(shifted.updates).length > 0
          ? updateRruleParams(line, { set: shifted.updates })
          : line,
      );
      continue;
    }
    out.push(line);
  }
  return out;
}

/**
 * Splits an RFC 5545 recurrence rule array at `originalStart`, truncating the master series
 * immediately before `originalStart`, partitioning EXDATE/RDATE entries across the boundary
 * (and shifting future EXDATE/RDATE tokens + single-day BYDAY/BYMONTHDAY clauses when `newStart`
 * moves the tail series' DTSTART), and adjusting any COUNT on the newly created tail series.
 */
export function buildSplitRecurrenceRules(params: {
  masterRecurrence: string[];
  originalStart: GoogleDateField;
  newStart?: GoogleDateField;
  priorOccurrenceCount?: number;
  calendarTimeZone?: string;
}): SplitRecurrenceResult {
  const tz =
    params.newStart?.timeZone ||
    params.originalStart.timeZone ||
    params.calendarTimeZone ||
    "UTC";
  const isAllDay = Boolean(params.originalStart.date && !params.originalStart.dateTime);
  const untilToken = isAllDay
    ? formatDateRruleUntil(addDaysToYmd(params.originalStart.date!.slice(0, 10), -1))
    : formatUtcRruleUntil(new Date(new Date(params.originalStart.dateTime!).getTime() - 1000));
  const boundaryMs = getGoogleDateComparableMs(params.originalStart, tz);

  let tailTransform: TailDateTokenTransform | null = null;
  let origWall: ParsedWallDateTime | null = null;
  let newWall: ParsedWallDateTime | null = null;
  if (params.newStart) {
    origWall = extractStartWallParts(params.originalStart, tz);
    newWall = extractStartWallParts(params.newStart, tz);
    if (origWall && newWall) {
      const rruleLine = params.masterRecurrence.find((l) =>
        l.toUpperCase().startsWith("RRULE:"),
      );
      const rruleShift = rruleLine
        ? resolveShiftedRruleSetUpdates(rruleLine, origWall, newWall)
        : { updates: {}, allowsRawDayDelta: true };
      const rawDayDelta = Math.round(
        (Date.UTC(newWall.year, newWall.month - 1, newWall.day) -
          Date.UTC(origWall.year, origWall.month - 1, origWall.day)) /
          86_400_000,
      );
      const effectiveDayDelta = rruleShift.allowsRawDayDelta ? rawDayDelta : 0;
      const changed =
        origWall.isAllDay !== newWall.isAllDay ||
        effectiveDayDelta !== 0 ||
        origWall.hour !== newWall.hour ||
        origWall.minute !== newWall.minute ||
        origWall.second !== newWall.second;
      if (changed) {
        tailTransform = {
          seriesTimeZone: tz,
          effectiveDayDelta,
          newWall,
        };
      }
    }
  }

  const masterRecurrence: string[] = [];
  const splitRecurrence: string[] = [];

  for (const line of params.masterRecurrence) {
    const upper = line.toUpperCase();
    if (upper.startsWith("EXDATE") || upper.startsWith("RDATE")) {
      const { beforeLine, afterLine } = partitionRecurrenceDateListLine(
        line,
        boundaryMs,
        tz,
        tailTransform,
      );
      if (beforeLine) masterRecurrence.push(beforeLine);
      if (afterLine) splitRecurrence.push(afterLine);
      continue;
    }

    if (!upper.startsWith("RRULE:")) {
      continue;
    }

    // RFC 5545 forbids specifying both UNTIL and COUNT on one RRULE.
    masterRecurrence.push(
      updateRruleParams(line, {
        removeKeys: ["COUNT", "UNTIL"],
        set: { UNTIL: untilToken },
      }),
    );

    const rruleSet: Record<string, string> =
      origWall && newWall
        ? { ...resolveShiftedRruleSetUpdates(line, origWall, newWall).updates }
        : {};

    const existingCount = parseRruleCount([line]);
    if (existingCount !== null && params.priorOccurrenceCount !== undefined) {
      if (params.priorOccurrenceCount >= existingCount) {
        throw new UnsupportedRecurrenceDayShiftError(
          "Cannot split finite COUNT series after its scheduled RRULE count is already exhausted.",
        );
      }
      const remaining = Math.max(1, existingCount - params.priorOccurrenceCount);
      rruleSet.COUNT = String(remaining);
      splitRecurrence.push(
        updateRruleParams(line, {
          removeKeys: ["COUNT"],
          set: rruleSet,
        }),
      );
    } else if (Object.keys(rruleSet).length > 0) {
      splitRecurrence.push(
        updateRruleParams(line, {
          set: rruleSet,
        }),
      );
    } else {
      splitRecurrence.push(line);
    }
  }

  return { masterRecurrence, splitRecurrence };
}

const WEEKDAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
type WeekdayCode = (typeof WEEKDAY_CODES)[number];

interface ParsedWallDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  isAllDay: boolean;
}

function daysInMonthUtc(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

function dayOfWeekUtc(year: number, month1To12: number, day: number): WeekdayCode {
  const dow = new Date(Date.UTC(year, month1To12 - 1, day)).getUTCDay();
  return WEEKDAY_CODES[dow];
}

function extractStartWallParts(
  start: GoogleDateField,
  timeZone: string,
): ParsedWallDateTime | null {
  if (start.date && !start.dateTime) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start.date.trim().slice(0, 10));
    if (!m) return null;
    return {
      year: Number(m[1]),
      month: Number(m[2]),
      day: Number(m[3]),
      hour: 0,
      minute: 0,
      second: 0,
      isAllDay: true,
    };
  }
  if (!start.dateTime) return null;
  const ms = Date.parse(start.dateTime);
  if (!Number.isFinite(ms)) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  let dayPeriod: string | undefined;
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type === "dayPeriod") {
      dayPeriod = part.value;
    } else if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  let hourVal = map.hour === 24 ? 0 : (map.hour ?? 0);
  if (dayPeriod) {
    const lower = dayPeriod.trim().toLowerCase();
    if (lower.startsWith("p") && hourVal >= 1 && hourVal <= 11) hourVal += 12;
    else if (lower.startsWith("a") && hourVal === 12) hourVal = 0;
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: hourVal,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
    isAllDay: false,
  };
}

function wallPartsToComparableMs(parts: ParsedWallDateTime, timeZone: string): number {
  if (parts.isAllDay) {
    const ymd = `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
    return zonedDayStartMs(ymd, timeZone || "UTC");
  }
  return zonedWallDateTimeToMs(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    timeZone || "UTC",
  );
}

function parseByDayToken(raw: string): { ordinal: number | null; weekday: WeekdayCode } | null {
  const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(raw.trim());
  if (!m) return null;
  const ordinal = m[1] !== undefined ? Number.parseInt(m[1], 10) : null;
  if (ordinal === 0) return null;
  return {
    ordinal,
    weekday: m[2].toUpperCase() as WeekdayCode,
  };
}

function matchesByMonthDayInMonth(
  day: number,
  maxDay: number,
  byMonthDay: readonly number[],
): boolean {
  for (const token of byMonthDay) {
    const resolved = token > 0 ? token : maxDay + 1 + token;
    if (resolved === day) {
      return true;
    }
  }
  return false;
}

function resolveMonthlyDays(
  year: number,
  month: number,
  defaultDay: number,
  byMonthDay: number[] | null,
  byDay: Array<{ ordinal: number | null; weekday: WeekdayCode }> | null,
): number[] {
  const maxDay = daysInMonthUtc(year, month);
  const hasByMonthDay = Boolean(byMonthDay && byMonthDay.length > 0);
  const hasByDay = Boolean(byDay && byDay.length > 0);

  const byMonthDayMatches: number[] = [];
  if (hasByMonthDay) {
    for (const token of byMonthDay!) {
      const resolved = token > 0 ? token : maxDay + 1 + token;
      if (resolved >= 1 && resolved <= maxDay) {
        byMonthDayMatches.push(resolved);
      }
    }
  }

  const byDayMatches: number[] = [];
  if (hasByDay) {
    for (const spec of byDay!) {
      const matchingDays: number[] = [];
      for (let d = 1; d <= maxDay; d += 1) {
        if (dayOfWeekUtc(year, month, d) === spec.weekday) {
          matchingDays.push(d);
        }
      }
      if (spec.ordinal === null) {
        byDayMatches.push(...matchingDays);
      } else if (spec.ordinal > 0 && spec.ordinal <= matchingDays.length) {
        byDayMatches.push(matchingDays[spec.ordinal - 1]);
      } else if (spec.ordinal < 0 && Math.abs(spec.ordinal) <= matchingDays.length) {
        byDayMatches.push(matchingDays[matchingDays.length + spec.ordinal]);
      }
    }
  }

  let candidates: number[];
  if (hasByMonthDay && hasByDay) {
    const byDaySet = new Set(byDayMatches);
    candidates = byMonthDayMatches.filter((d) => byDaySet.has(d));
  } else if (hasByMonthDay) {
    candidates = byMonthDayMatches;
  } else if (hasByDay) {
    candidates = byDayMatches;
  } else {
    candidates = defaultDay <= maxDay ? [defaultDay] : [];
  }

  return Array.from(new Set(candidates)).sort((a, b) => a - b);
}

function resolveYearlyByDayWithoutByMonth(
  year: number,
  byMonthDay: number[] | null,
  byDay: ReadonlyArray<{ ordinal: number | null; weekday: WeekdayCode }>,
): Array<{ month: number; day: number }> {
  const allDaysOfYear: Array<{ month: number; day: number; weekday: WeekdayCode }> = [];
  for (let m = 1; m <= 12; m += 1) {
    const maxDay = daysInMonthUtc(year, m);
    for (let d = 1; d <= maxDay; d += 1) {
      allDaysOfYear.push({ month: m, day: d, weekday: dayOfWeekUtc(year, m, d) });
    }
  }

  const matchedKeys = new Set<number>();
  for (const spec of byDay) {
    const matching = allDaysOfYear.filter((entry) => entry.weekday === spec.weekday);
    if (spec.ordinal === null) {
      for (const entry of matching) {
        matchedKeys.add(entry.month * 100 + entry.day);
      }
    } else if (spec.ordinal > 0 && spec.ordinal <= matching.length) {
      const picked = matching[spec.ordinal - 1];
      matchedKeys.add(picked.month * 100 + picked.day);
    } else if (spec.ordinal < 0 && Math.abs(spec.ordinal) <= matching.length) {
      const picked = matching[matching.length + spec.ordinal];
      matchedKeys.add(picked.month * 100 + picked.day);
    }
  }

  return Array.from(matchedKeys)
    .sort((a, b) => a - b)
    .map((key) => ({ month: Math.floor(key / 100), day: key % 100 }))
    .filter(({ month, day }) => {
      if (!byMonthDay || byMonthDay.length === 0) {
        return true;
      }
      return matchesByMonthDayInMonth(day, daysInMonthUtc(year, month), byMonthDay);
    });
}

/**
 * Counts how many scheduled RFC 5545 `RRULE` occurrence slots fall strictly before `boundaryMs`
 * (including slots excluded by `EXDATE` or rescheduled as moved exceptions, per RFC 5545 Section 3.8.5.3).
 * Returns `null` if the recurrence array contains unsupported rule clauses that cannot be split safely.
 */
export function countScheduledRruleSlotsBefore(params: {
  masterStart: GoogleDateField;
  masterRecurrence: readonly string[];
  boundaryMs: number;
  calendarTimeZone?: string;
}): number | null {
  const tz = params.masterStart.timeZone || params.calendarTimeZone || "UTC";
  const startWall = extractStartWallParts(params.masterStart, tz);
  if (!startWall) return null;

  const rruleLines = params.masterRecurrence.filter((l) => l.toUpperCase().startsWith("RRULE:"));
  if (rruleLines.length !== 1) return null;

  for (const line of params.masterRecurrence) {
    const upper = line.toUpperCase();
    if (!upper.startsWith("RRULE:") && !upper.startsWith("EXDATE") && !upper.startsWith("RDATE")) {
      return null;
    }
  }

  const ruleMap = new Map<string, string>();
  for (const part of rruleLines[0].slice(6).split(";")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) return null;
    ruleMap.set(part.slice(0, eqIdx).trim().toUpperCase(), part.slice(eqIdx + 1).trim());
  }

  const unsupportedKeys = [
    "BYSECOND",
    "BYMINUTE",
    "BYHOUR",
    "BYYEARDAY",
    "BYWEEKNO",
    "BYSETPOS",
  ];
  for (const k of unsupportedKeys) {
    if (ruleMap.has(k)) return null;
  }

  const freq = (ruleMap.get("FREQ") ?? "").toUpperCase();
  const interval = Number.parseInt(ruleMap.get("INTERVAL") ?? "1", 10);
  if (!Number.isInteger(interval) || interval < 1) return null;

  const maxCount = ruleMap.has("COUNT")
    ? Number.parseInt(ruleMap.get("COUNT")!, 10)
    : 100_000;
  if (!Number.isInteger(maxCount) || maxCount < 1) return null;

  const untilMs = ruleMap.has("UNTIL")
    ? parseRecurrenceTokenMs(ruleMap.get("UNTIL")!, null, tz)
    : null;
  if (ruleMap.has("UNTIL") && untilMs === null) return null;

  const byMonth = ruleMap.has("BYMONTH")
    ? ruleMap
        .get("BYMONTH")!
        .split(",")
        .map((v) => Number.parseInt(v, 10))
    : null;
  if (byMonth && byMonth.some((m) => !Number.isInteger(m) || m < 1 || m > 12)) return null;

  const byMonthDay = ruleMap.has("BYMONTHDAY")
    ? ruleMap
        .get("BYMONTHDAY")!
        .split(",")
        .map((v) => Number.parseInt(v, 10))
    : null;
  if (
    byMonthDay &&
    byMonthDay.some((d) => !Number.isInteger(d) || d === 0 || d < -31 || d > 31)
  ) {
    return null;
  }

  const byDay = ruleMap.has("BYDAY")
    ? ruleMap.get("BYDAY")!.split(",").map(parseByDayToken)
    : null;
  if (byDay && byDay.some((item) => item === null)) return null;
  const cleanByDay = byDay as Array<{ ordinal: number | null; weekday: WeekdayCode }> | null;
  if (
    byMonthDay &&
    byMonthDay.length > 0 &&
    cleanByDay &&
    cleanByDay.some((item) => item.ordinal !== null)
  ) {
    return null;
  }

  const masterStartMs = wallPartsToComparableMs(startWall, tz);
  if (params.boundaryMs <= masterStartMs) {
    return 0;
  }

  // Per RFC 5545 Section 3.8.5.3, COUNT bounds the RRULE expansion itself (before EXDATE/RDATE set union/difference).
  let generatedTotal = 0;
  let priorBeforeBoundary = 0;

  const acceptCandidate = (y: number, m: number, d: number): "continue" | "stop" => {
    if (byMonth && !byMonth.includes(m)) {
      return "continue";
    }
    const candMs = wallPartsToComparableMs(
      {
        year: y,
        month: m,
        day: d,
        hour: startWall.hour,
        minute: startWall.minute,
        second: startWall.second,
        isAllDay: startWall.isAllDay,
      },
      tz,
    );
    if (!startWall.isAllDay) {
      const roundTrip = extractStartWallParts(
        { dateTime: new Date(candMs).toISOString() },
        tz,
      );
      if (
        !roundTrip ||
        roundTrip.year !== y ||
        roundTrip.month !== m ||
        roundTrip.day !== d ||
        roundTrip.hour !== startWall.hour ||
        roundTrip.minute !== startWall.minute ||
        roundTrip.second !== startWall.second
      ) {
        // Nonexistent local wall time during a spring-forward DST gap.
        return "continue";
      }
    }
    if (candMs < masterStartMs) {
      return "continue";
    }
    if (untilMs !== null && candMs > untilMs) {
      return "stop";
    }
    generatedTotal += 1;
    if (candMs < params.boundaryMs) {
      priorBeforeBoundary += 1;
    }
    if (generatedTotal >= maxCount || candMs >= params.boundaryMs) {
      return "stop";
    }
    return "continue";
  };

  const MAX_ITERATIONS = 50_000;

  if (freq === "DAILY") {
    if (cleanByDay && cleanByDay.some((b) => b.ordinal !== null)) return null;
    const allowedWeekdays = cleanByDay ? new Set(cleanByDay.map((b) => b.weekday)) : null;
    for (let step = 0; step < MAX_ITERATIONS; step += 1) {
      const d = new Date(
        Date.UTC(startWall.year, startWall.month - 1, startWall.day + step * interval),
      );
      const y = d.getUTCFullYear();
      const m = d.getUTCMonth() + 1;
      const day = d.getUTCDate();
      if (byMonthDay && !matchesByMonthDayInMonth(day, daysInMonthUtc(y, m), byMonthDay)) {
        continue;
      }
      if (allowedWeekdays && !allowedWeekdays.has(dayOfWeekUtc(y, m, day))) continue;
      if (acceptCandidate(y, m, day) === "stop") break;
    }
    return priorBeforeBoundary;
  }

  if (freq === "WEEKLY") {
    if (byMonthDay || (cleanByDay && cleanByDay.some((b) => b.ordinal !== null))) return null;
    const wkst = ((ruleMap.get("WKST") ?? "MO").toUpperCase() as WeekdayCode);
    const wkstIdx = WEEKDAY_CODES.indexOf(wkst);
    if (wkstIdx === -1) return null;

    const startDow = dayOfWeekUtc(startWall.year, startWall.month, startWall.day);
    const startDowIdx = WEEKDAY_CODES.indexOf(startDow);
    const daysSinceWeekStart = (startDowIdx - wkstIdx + 7) % 7;
    const week0StartUtc = new Date(
      Date.UTC(startWall.year, startWall.month - 1, startWall.day - daysSinceWeekStart),
    );

    const targetWeekdays = cleanByDay
      ? cleanByDay.map((b) => b.weekday)
      : [startDow];
    const offsetsInWeek = Array.from(
      new Set(targetWeekdays.map((wd) => (WEEKDAY_CODES.indexOf(wd) - wkstIdx + 7) % 7)),
    ).sort((a, b) => a - b);

    for (let weekStep = 0; weekStep < MAX_ITERATIONS; weekStep += 1) {
      let stopped = false;
      for (const offset of offsetsInWeek) {
        const d = new Date(
          Date.UTC(
            week0StartUtc.getUTCFullYear(),
            week0StartUtc.getUTCMonth(),
            week0StartUtc.getUTCDate() + weekStep * interval * 7 + offset,
          ),
        );
        if (
          acceptCandidate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()) === "stop"
        ) {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
    return priorBeforeBoundary;
  }

  if (freq === "MONTHLY") {
    const baseTotalMonths = startWall.year * 12 + (startWall.month - 1);
    for (let monthStep = 0; monthStep < MAX_ITERATIONS; monthStep += 1) {
      const total = baseTotalMonths + monthStep * interval;
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      if (byMonth && !byMonth.includes(m)) continue;
      const days = resolveMonthlyDays(y, m, startWall.day, byMonthDay, cleanByDay);
      let stopped = false;
      for (const day of days) {
        if (acceptCandidate(y, m, day) === "stop") {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
    return priorBeforeBoundary;
  }

  if (freq === "YEARLY") {
    if ((!byMonth || byMonth.length === 0) && cleanByDay && cleanByDay.length > 0) {
      for (let yearStep = 0; yearStep < MAX_ITERATIONS; yearStep += 1) {
        const y = startWall.year + yearStep * interval;
        const yearMatches = resolveYearlyByDayWithoutByMonth(y, byMonthDay, cleanByDay);
        let stopped = false;
        for (const { month, day } of yearMatches) {
          if (acceptCandidate(y, month, day) === "stop") {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
      }
      return priorBeforeBoundary;
    }

    const months =
      byMonth && byMonth.length > 0 ? [...byMonth].sort((a, b) => a - b) : [startWall.month];
    for (let yearStep = 0; yearStep < MAX_ITERATIONS; yearStep += 1) {
      const y = startWall.year + yearStep * interval;
      let stopped = false;
      for (const m of months) {
        const days = resolveMonthlyDays(y, m, startWall.day, byMonthDay, cleanByDay);
        for (const day of days) {
          if (acceptCandidate(y, m, day) === "stop") {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
      }
      if (stopped) break;
    }
    return priorBeforeBoundary;
  }

  return null;
}
