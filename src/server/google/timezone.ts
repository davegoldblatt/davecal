function parseDateParts(dateStr: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function addDaysToDateString(dateStr: string, days: number): string {
  const parts = parseDateParts(dateStr);
  if (!parts) return dateStr;
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return d.toISOString().slice(0, 10);
}

function getTimeZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }
}

function readLocalPartsAsUtcMs(utcMs: number, formatter: Intl.DateTimeFormat): number {
  const parts = formatter.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  const hour = map.hour === 24 ? 0 : (map.hour ?? 0);
  return Date.UTC(
    map.year ?? 1970,
    (map.month ?? 1) - 1,
    map.day ?? 1,
    hour,
    map.minute ?? 0,
    map.second ?? 0,
  );
}

/**
 * Converts a YYYY-MM-DD calendar date at 00:00:00 in `timeZone` into an exact UTC ISO instant,
 * resolving DST shifts cleanly via two-step local-part offset refinement.
 */
export function zonedDateMidnightToUtcIso(dateStr: string, timeZone: string): string {
  const parts = parseDateParts(dateStr);
  if (!parts) {
    return new Date(dateStr).toISOString();
  }
  const formatter = getTimeZoneFormatter(timeZone || "UTC");
  const targetLocalUtc = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0);

  let guess = targetLocalUtc;
  for (let i = 0; i < 2; i += 1) {
    const observedLocal = readLocalPartsAsUtcMs(guess, formatter);
    const diff = observedLocal - targetLocalUtc;
    guess -= diff;
  }
  return new Date(guess).toISOString();
}

export interface NormalizedEventTiming {
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  windowStartAt: string | null;
  windowEndAt: string | null;
  timeZone: string | null;
}

export function normalizeGoogleEventTiming(
  start: { date?: string; dateTime?: string; timeZone?: string } | undefined,
  end: { date?: string; dateTime?: string; timeZone?: string } | undefined,
  calendarTimeZone: string,
): NormalizedEventTiming {
  if (start?.date) {
    const startDate = start.date.slice(0, 10);
    const endDate = end?.date ? end.date.slice(0, 10) : addDaysToDateString(startDate, 1);
    const tz = start.timeZone ?? calendarTimeZone ?? "UTC";
    return {
      startIso: startDate,
      endIso: endDate,
      isAllDay: true,
      windowStartAt: zonedDateMidnightToUtcIso(startDate, tz),
      windowEndAt: zonedDateMidnightToUtcIso(endDate, tz),
      timeZone: tz,
    };
  }

  if (start?.dateTime) {
    const startUtc = new Date(start.dateTime).toISOString();
    const endUtc = end?.dateTime ? new Date(end.dateTime).toISOString() : startUtc;
    return {
      startIso: startUtc,
      endIso: endUtc,
      isAllDay: false,
      windowStartAt: startUtc,
      windowEndAt: endUtc,
      timeZone: start.timeZone ?? calendarTimeZone ?? null,
    };
  }

  return {
    startIso: new Date(0).toISOString(),
    endIso: new Date(0).toISOString(),
    isAllDay: false,
    windowStartAt: null,
    windowEndAt: null,
    timeZone: calendarTimeZone || null,
  };
}
