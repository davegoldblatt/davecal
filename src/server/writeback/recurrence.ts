import { zonedDateMidnightToUtcIso } from "../google/timezone";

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
    hourCycle: "h23",
  });
  const targetLocalUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetLocalUtc;
  for (let i = 0; i < 2; i += 1) {
    const map: Record<string, number> = {};
    for (const part of fmt.formatToParts(new Date(guess))) {
      if (part.type !== "literal") map[part.type] = Number(part.value);
    }
    const h = map.hour === 24 ? 0 : (map.hour ?? 0);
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
    return Date.parse(zonedDateMidnightToUtcIso(field.date.slice(0, 10), field.timeZone || fallbackTimeZone));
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
    return Date.parse(
      zonedDateMidnightToUtcIso(
        `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`,
        timeZone || "UTC",
      ),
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
    return Date.parse(
      zonedDateMidnightToUtcIso(
        `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`,
        tzid || fallbackTimeZone || "UTC",
      ),
    );
  }
  return null;
}

function partitionRecurrenceDateListLine(
  line: string,
  boundaryMs: number,
  fallbackTimeZone: string,
): { beforeLine: string | null; afterLine: string | null } {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) {
    return { beforeLine: null, afterLine: null };
  }
  const prefix = line.slice(0, colonIdx);
  const valuesPart = line.slice(colonIdx + 1);
  const tzMatch = /(?:^|;)TZID=([^;:]+)/i.exec(prefix);
  const tzid = tzMatch ? tzMatch[1].trim() : null;

  const beforeTokens: string[] = [];
  const afterTokens: string[] = [];

  for (const token of valuesPart.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const ms = parseRecurrenceTokenMs(trimmed, tzid, fallbackTimeZone);
    if (ms === null) continue;
    if (ms < boundaryMs) {
      beforeTokens.push(trimmed);
    } else {
      afterTokens.push(trimmed);
    }
  }

  return {
    beforeLine: beforeTokens.length > 0 ? `${prefix}:${beforeTokens.join(",")}` : null,
    afterLine: afterTokens.length > 0 ? `${prefix}:${afterTokens.join(",")}` : null,
  };
}

export interface SplitRecurrenceResult {
  masterRecurrence: string[];
  splitRecurrence: string[];
}

/**
 * Splits an RFC 5545 recurrence rule array at `originalStart`, truncating the master series
 * immediately before `originalStart`, partitioning EXDATE/RDATE entries across the boundary,
 * and adjusting any COUNT on the newly created tail series.
 */
export function buildSplitRecurrenceRules(params: {
  masterRecurrence: string[];
  originalStart: GoogleDateField;
  priorOccurrenceCount?: number;
  calendarTimeZone?: string;
}): SplitRecurrenceResult {
  const tz = params.calendarTimeZone || params.originalStart.timeZone || "UTC";
  const isAllDay = Boolean(params.originalStart.date && !params.originalStart.dateTime);
  const untilToken = isAllDay
    ? formatDateRruleUntil(addDaysToYmd(params.originalStart.date!.slice(0, 10), -1))
    : formatUtcRruleUntil(new Date(new Date(params.originalStart.dateTime!).getTime() - 1000));
  const boundaryMs = getGoogleDateComparableMs(params.originalStart, tz);

  const masterRecurrence: string[] = [];
  const splitRecurrence: string[] = [];

  for (const line of params.masterRecurrence) {
    const upper = line.toUpperCase();
    if (upper.startsWith("EXDATE") || upper.startsWith("RDATE")) {
      const { beforeLine, afterLine } = partitionRecurrenceDateListLine(line, boundaryMs, tz);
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

    const existingCount = parseRruleCount([line]);
    if (existingCount !== null && params.priorOccurrenceCount !== undefined) {
      const remaining = Math.max(1, existingCount - params.priorOccurrenceCount);
      splitRecurrence.push(
        updateRruleParams(line, {
          removeKeys: ["COUNT"],
          set: { COUNT: String(remaining) },
        }),
      );
    } else {
      splitRecurrence.push(line);
    }
  }

  return { masterRecurrence, splitRecurrence };
}
