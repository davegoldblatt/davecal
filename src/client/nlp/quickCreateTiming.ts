import {
  addDaysToDateKey,
  addMinutesToIso,
  compareDateKeys,
  diffDateKeys,
  extractLeadingDateKey,
  formatDateKeyFromParts,
  formatDateKeyInTimeZone,
  getTimeZoneShortName,
  getZonedParts,
  zonedDateTimeToMs,
  zonedDayStartMs,
} from "@/client/layout/dateGrid";
import type { TimeSlotRange } from "@/types/calendar";
import type { ParsedQuickEventDraft } from "./parseQuickEvent";

export interface QuickCreateManualStartOverride {
  dateKey: string;
  minuteOfDay: number;
  disambiguate: "earlier" | "later";
  baseTimeInstructionKey: string;
  baseDateInstructionKey: string;
}

export interface QuarterHourTimeOption {
  key: string;
  epochMs: number;
  dateKey: string;
  minuteOfDay: number;
  disambiguate: "earlier" | "later";
  label: string;
  isAmbiguous: boolean;
}

export type ParseQuickCreateTimeInputResult =
  | {
      ok: true;
      minuteOfDay: number;
      disambiguate: "earlier" | "later";
      epochMs: number;
    }
  | {
      ok: false;
      error: string;
    };

const DEFAULT_ALL_DAY_CONVERSION_MINUTE = 9 * 60; // 9:00 AM

export function formatClock12Hour(hour24: number, minute: number): string {
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${period}`;
}

/**
 * Checks whether `(dateKey, minuteOfDay)` occurs twice in `timeZone` (e.g. Fall-Back DST 1:00–1:59 AM).
 */
export function isAmbiguousWallMinute(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string,
): boolean {
  const earlierMs = zonedDateTimeToMs(dateKey, minuteOfDay, timeZone, "earlier");
  const laterMs = zonedDateTimeToMs(dateKey, minuteOfDay, timeZone, "later");
  return earlierMs !== laterMs;
}

/**
 * Formats an instant's wall time in `timeZone`, appending the short timezone abbreviation
 * (e.g. `1:30 AM PDT` vs `1:30 AM PST`) whenever the wall time is ambiguous due to Fall-Back DST.
 */
export function formatZonedTimeLabel(epochMs: number, timeZone: string): string {
  const parts = getZonedParts(epochMs, timeZone);
  const minuteOfDay = parts.hour * 60 + parts.minute;
  const base = formatClock12Hour(parts.hour, parts.minute);
  if (isAmbiguousWallMinute(parts.dateKey, minuteOfDay, timeZone)) {
    return `${base} ${getTimeZoneShortName(timeZone, epochMs)}`;
  }
  return base;
}

export function resolveDraftStartDateKey(
  draft: Pick<ParsedQuickEventDraft, "isAllDay" | "allDayStartDate" | "startIso">,
  timeZone: string,
): string {
  if (draft.isAllDay && draft.allDayStartDate) {
    return draft.allDayStartDate;
  }
  return formatDateKeyInTimeZone(Date.parse(draft.startIso), timeZone);
}

function normalizeCalendarYmd(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  return formatDateKeyFromParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Resolves the target start calendar date for `draft` using a manually selected clock time
 * (`minuteOfDay`, `disambiguate`) rather than any overridden clock time in `draft.rawInput`.
 */
export function resolveDraftStartDateKeyForManualTime(params: {
  draft: ParsedQuickEventDraft;
  minuteOfDay: number;
  disambiguate: "earlier" | "later";
  timeZone: string;
  now?: Date;
}): string {
  const { draft, minuteOfDay, disambiguate, timeZone, now } = params;
  const spec = draft.parsedDateSpec;
  if (!spec || !now) {
    return resolveDraftStartDateKey(draft, timeZone);
  }

  const todayParts = getZonedParts(now.getTime(), timeZone);
  if (spec.kind === "weekday") {
    const baseYear = spec.year ?? todayParts.year;
    const baseDateKey = normalizeCalendarYmd(baseYear, spec.month, spec.day);
    const candidateMs = zonedDateTimeToMs(baseDateKey, minuteOfDay, timeZone, disambiguate);
    if (
      compareDateKeys(baseDateKey, todayParts.dateKey) < 0 ||
      (baseDateKey === todayParts.dateKey && candidateMs <= now.getTime())
    ) {
      return addDaysToDateKey(baseDateKey, 7);
    }
    return baseDateKey;
  }

  if (spec.year !== null) {
    return normalizeCalendarYmd(spec.year, spec.month, spec.day);
  }

  const baseDateKey = normalizeCalendarYmd(todayParts.year, spec.month, spec.day);
  const candidateMs = zonedDateTimeToMs(baseDateKey, minuteOfDay, timeZone, disambiguate);
  if (candidateMs <= now.getTime()) {
    return normalizeCalendarYmd(todayParts.year + 1, spec.month, spec.day);
  }
  return baseDateKey;
}

/**
 * Initializes a manual start-time override from the current draft (converting All-Day drafts
 * onto their direct calendar date at 9:00 AM without UTC-midnight timezone shifting).
 */
export function createManualStartOverrideFromDraft(
  draft: ParsedQuickEventDraft,
  timeZone: string,
): QuickCreateManualStartOverride {
  if (draft.isAllDay) {
    const dateKey = resolveDraftStartDateKey(draft, timeZone);
    const probeMs = zonedDateTimeToMs(
      dateKey,
      DEFAULT_ALL_DAY_CONVERSION_MINUTE,
      timeZone,
      "earlier",
    );
    const actual = getZonedParts(probeMs, timeZone);
    const minuteOfDay =
      actual.dateKey === dateKey
        ? actual.hour * 60 + actual.minute
        : DEFAULT_ALL_DAY_CONVERSION_MINUTE;
    return {
      dateKey,
      minuteOfDay,
      disambiguate: "earlier",
      baseTimeInstructionKey: draft.timeInstructionKey,
      baseDateInstructionKey: draft.dateInstructionKey,
    };
  }

  const startMs = Date.parse(draft.startIso);
  const parts = getZonedParts(startMs, timeZone);
  const minuteOfDay = parts.hour * 60 + parts.minute;
  const earlierMs = zonedDateTimeToMs(parts.dateKey, minuteOfDay, timeZone, "earlier");
  const laterMs = zonedDateTimeToMs(parts.dateKey, minuteOfDay, timeZone, "later");
  const disambiguate: "earlier" | "later" =
    laterMs !== earlierMs && Math.abs(startMs - laterMs) < Math.abs(startMs - earlierMs)
      ? "later"
      : "earlier";

  return {
    dateKey: parts.dateKey,
    minuteOfDay,
    disambiguate,
    baseTimeInstructionKey: draft.timeInstructionKey,
    baseDateInstructionKey: draft.dateInstructionKey,
  };
}

/**
 * Reconciles an active manual start-time override when `inputText` changes:
 * - Returns `null` when a new or altered time/all-day instruction appears (permanently discarding the override).
 * - Updates `dateKey` + `baseDateInstructionKey` when the user types/edits a date without changing time.
 * - Preserves the exact object reference when neither time nor date instruction changed.
 */
function stripTzFromTimeInstructionKey(key: string): string {
  return key.replace(/^(\d+\|chrono:[^:]+:[^:]+:[^:]+):[^:]+:(.+)$/, "$1:*:$2");
}

export function reconcileManualStartOverride(
  override: QuickCreateManualStartOverride | null,
  nextDraft: ParsedQuickEventDraft,
  timeZone: string,
  now?: Date,
): QuickCreateManualStartOverride | null {
  if (!override) {
    return null;
  }
  if (nextDraft.timeInstructionKey !== override.baseTimeInstructionKey) {
    // If only the timezone-offset suffix changed on the existing time token (e.g. typing `est` mid-word
    // while inserting ` estimate` or ` esther@example.com` after `2pm`, even before ` 45m` or ` at Zoom`),
    // suspend rather than permanently destroy `override` so completing the word restores the chosen time.
    const isTzOnlyShift =
      stripTzFromTimeInstructionKey(nextDraft.timeInstructionKey) ===
      stripTzFromTimeInstructionKey(override.baseTimeInstructionKey);
    if (
      !isTzOnlyShift &&
      (nextDraft.isWinningTimeDefinite || nextDraft.timeInstructionKey === "0|none")
    ) {
      return null;
    }
    return override;
  }
  if (nextDraft.dateInstructionKey !== override.baseDateInstructionKey) {
    const nextDateKey = resolveDraftStartDateKeyForManualTime({
      draft: nextDraft,
      minuteOfDay: override.minuteOfDay,
      disambiguate: override.disambiguate,
      timeZone,
      now,
    });
    return {
      ...override,
      dateKey: nextDateKey,
      baseDateInstructionKey: nextDraft.dateInstructionKey,
    };
  }
  return override;
}

/**
 * Applies a manual start-time override onto `parsedDraft`, validating Spring-Forward DST existence
 * on the target date and preserving elapsed durations and multi-day date spans.
 */
export function applyManualStartOverrideToDraft(
  parsedDraft: ParsedQuickEventDraft,
  override: QuickCreateManualStartOverride | null,
  timeZone: string,
): ParsedQuickEventDraft {
  if (!override) {
    return parsedDraft;
  }

  const reqHour = Math.floor(override.minuteOfDay / 60);
  const reqMinute = override.minuteOfDay % 60;
  const startMs = zonedDateTimeToMs(
    override.dateKey,
    override.minuteOfDay,
    timeZone,
    override.disambiguate,
  );
  const actualStart = getZonedParts(startMs, timeZone);
  const wallExists =
    actualStart.dateKey === override.dateKey &&
    actualStart.hour === reqHour &&
    actualStart.minute === reqMinute;

  const invalidTimeError = wallExists
    ? null
    : `${formatClock12Hour(reqHour, reqMinute)} does not exist on ${override.dateKey} due to Daylight Saving Time.`;

  const startIso = new Date(startMs).toISOString();

  // Derive multi-day span live from parsedDraft whenever no explicit duration was supplied.
  const rawMultiDaySpanDays = !parsedDraft.hasExplicitDuration
    ? parsedDraft.parsedDateSpec && parsedDraft.parsedDateSpec.spanDays > 0
      ? parsedDraft.parsedDateSpec.spanDays
      : parsedDraft.isAllDay &&
          parsedDraft.allDayStartDate &&
          parsedDraft.allDayEndDateExclusive
        ? Math.max(
            0,
            diffDateKeys(parsedDraft.allDayStartDate, parsedDraft.allDayEndDateExclusive) - 1,
          )
        : 0
    : 0;

  const baseTimedMinutes =
    parsedDraft.isAllDay || (parsedDraft.parsedDateSpec?.spanDays ?? 0) > 0
      ? parsedDraft.resolvedTimedDurationMinutes
      : parsedDraft.durationMinutes;

  let endIso: string;
  let durationMinutes: number;

  if (rawMultiDaySpanDays > 0) {
    // Preserve selected multi-day final calendar date without spilling onto an extra day at late-night starts.
    const finalDateKey = addDaysToDateKey(actualStart.dateKey, rawMultiDaySpanDays);
    const actualStartMin = actualStart.hour * 60 + actualStart.minute;
    const endMinuteOnFinalDay = Math.min(1439, actualStartMin + baseTimedMinutes);
    let endMs = zonedDateTimeToMs(finalDateKey, endMinuteOnFinalDay, timeZone, "earlier");
    if (endMs <= startMs) {
      endMs = startMs + baseTimedMinutes * 60_000;
    }
    endIso = new Date(endMs).toISOString();
    durationMinutes = Math.max(1, Math.round((endMs - startMs) / 60_000));
  } else {
    durationMinutes = Math.max(1, baseTimedMinutes);
    endIso = addMinutesToIso(startIso, durationMinutes);
  }

  return {
    ...parsedDraft,
    startIso,
    endIso,
    isAllDay: false,
    allDayStartDate: null,
    allDayEndDateExclusive: null,
    durationMinutes,
    invalidTimeError,
  };
}

/**
 * Steps a manual start-time override (or initializes one from `parsedDraft`) by -15m or +15m:
 * - Off-grid times snap to the nearest 15-minute mark in the requested direction (2:07 PM -> 2:15 PM / 2:00 PM).
 * - Crosses midnight (updating `dateKey`), Spring-Forward (1:45 AM -> 3:00 AM), and Fall-Back (1:45 AM PDT -> 1:00 AM PST).
 */
export function stepQuickCreateStartTime(params: {
  parsedDraft: ParsedQuickEventDraft;
  currentOverride: QuickCreateManualStartOverride | null;
  direction: 1 | -1;
  timeZone: string;
}): QuickCreateManualStartOverride {
  const { parsedDraft, currentOverride, direction, timeZone } = params;
  const seed = currentOverride ?? createManualStartOverrideFromDraft(parsedDraft, timeZone);

  const currentStartMs = zonedDateTimeToMs(
    seed.dateKey,
    seed.minuteOfDay,
    timeZone,
    seed.disambiguate,
  );
  const parts = getZonedParts(currentStartMs, timeZone);
  const flooredMs = Math.floor(currentStartMs / 60_000) * 60_000;
  const rem = ((parts.minute % 15) + 15) % 15;

  let nextStartMs: number;
  if (parts.second === 0 && rem === 0) {
    nextStartMs = flooredMs + direction * 15 * 60_000;
  } else if (direction === 1) {
    nextStartMs = flooredMs + (15 - rem) * 60_000;
  } else {
    nextStartMs = flooredMs - rem * 60_000;
  }

  const nextParts = getZonedParts(nextStartMs, timeZone);
  const nextMinuteOfDay = nextParts.hour * 60 + nextParts.minute;
  const earlierAtTarget = zonedDateTimeToMs(
    nextParts.dateKey,
    nextMinuteOfDay,
    timeZone,
    "earlier",
  );
  const disambiguate: "earlier" | "later" =
    earlierAtTarget !== nextStartMs ? "later" : "earlier";

  return {
    dateKey: nextParts.dateKey,
    minuteOfDay: nextMinuteOfDay,
    disambiguate,
    baseTimeInstructionKey: parsedDraft.timeInstructionKey,
    baseDateInstructionKey: parsedDraft.dateInstructionKey,
  };
}

/**
 * Generates all valid 15-minute start-time options for `dateKey` in `timeZone`.
 * Skips nonexistent Spring-Forward choices and labels repeated Fall-Back choices with timezone abbreviations.
 */
export function buildDayQuarterHourOptions(
  dateKey: string,
  timeZone: string,
): QuarterHourTimeOption[] {
  if (extractLeadingDateKey(dateKey) !== dateKey.trim()) {
    return [];
  }
  const cleanDateKey = dateKey.trim();
  const dayStart = zonedDayStartMs(cleanDateKey, timeZone);
  const nextDayStart = zonedDayStartMs(addDaysToDateKey(cleanDateKey, 1), timeZone);

  const rawEntries: Array<{
    epochMs: number;
    hour: number;
    minute: number;
    minuteOfDay: number;
  }> = [];
  const countsByMinute = new Map<number, number>();

  for (let ms = dayStart; ms < nextDayStart; ms += 15 * 60_000) {
    const parts = getZonedParts(ms, timeZone);
    if (parts.dateKey !== cleanDateKey) {
      continue;
    }
    const minuteOfDay = parts.hour * 60 + parts.minute;
    countsByMinute.set(minuteOfDay, (countsByMinute.get(minuteOfDay) ?? 0) + 1);
    rawEntries.push({
      epochMs: ms,
      hour: parts.hour,
      minute: parts.minute,
      minuteOfDay,
    });
  }

  const seenByMinute = new Map<number, number>();
  return rawEntries.map((entry) => {
    const occurrenceIdx = seenByMinute.get(entry.minuteOfDay) ?? 0;
    seenByMinute.set(entry.minuteOfDay, occurrenceIdx + 1);
    const isAmbiguous = (countsByMinute.get(entry.minuteOfDay) ?? 0) > 1;
    const disambiguate: "earlier" | "later" = occurrenceIdx > 0 ? "later" : "earlier";
    const baseLabel = formatClock12Hour(entry.hour, entry.minute);
    const label = isAmbiguous
      ? `${baseLabel} ${getTimeZoneShortName(timeZone, entry.epochMs)}`
      : baseLabel;

    return {
      key: `${cleanDateKey}:${entry.minuteOfDay}:${disambiguate}`,
      epochMs: entry.epochMs,
      dateKey: cleanDateKey,
      minuteOfDay: entry.minuteOfDay,
      disambiguate,
      label,
      isAmbiguous,
    };
  });
}

/**
 * Parses and validates a directly typed start-time string (e.g. `3:15 PM`, `3:15pm`, `15:15`, `9a`, `1:30 AM PST`)
 * on `dateKey` in `timeZone`, rejecting incomplete, out-of-range, mismatched-zone, or nonexistent DST gap times.
 */
export function parseQuickCreateTimeInput(
  rawText: string,
  dateKey: string,
  timeZone: string,
  preferredDisambiguate: "earlier" | "later" = "earlier",
): ParseQuickCreateTimeInputResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a valid start time (for example, 3:15 PM)." };
  }

  // Match `h`, `h:mm`, `hh:mm`, or compact 3/4-digit `315pm` / `1515` with optional AM/PM and optional tz abbrev.
  const match =
    /^(\d{1,2})(?::(\d{2}))?\s*(?:(a\.?m\.?|p\.?m\.?|a|p)(?=\s|$))?(?:\s+([A-Za-z][A-Za-z0-9+-]{1,6}))?$/i.exec(
      trimmed,
    ) ??
    /^(\d{1,2})(\d{2})\s*(?:(a\.?m\.?|p\.?m\.?|a|p)(?=\s|$))?(?:\s+([A-Za-z][A-Za-z0-9+-]{1,6}))?$/i.exec(
      trimmed,
    );

  if (!match) {
    return { ok: false, error: `Invalid start time "${trimmed}". Use formats like 3:15 PM or 15:15.` };
  }

  const rawHour = Number.parseInt(match[1], 10);
  const rawMinute = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const rawMeridiem = match[3]?.toLowerCase().replace(/\./g, "") ?? null;
  const rawTzAbbrev = match[4]?.trim() ?? null;

  if (!Number.isFinite(rawHour) || !Number.isFinite(rawMinute) || rawMinute < 0 || rawMinute > 59) {
    return { ok: false, error: `Invalid start time "${trimmed}".` };
  }

  let hour24: number;
  if (rawMeridiem) {
    if (rawHour < 1 || rawHour > 12) {
      return { ok: false, error: `Hour must be between 1 and 12 when using AM/PM.` };
    }
    const isPm = rawMeridiem.startsWith("p");
    hour24 = rawHour === 12 ? (isPm ? 12 : 0) : isPm ? rawHour + 12 : rawHour;
  } else {
    if (rawHour < 0 || rawHour > 23) {
      return { ok: false, error: `Hour must be between 0 and 23.` };
    }
    hour24 = rawHour;
  }

  const minuteOfDay = hour24 * 60 + rawMinute;
  const earlierMs = zonedDateTimeToMs(dateKey, minuteOfDay, timeZone, "earlier");
  const laterMs = zonedDateTimeToMs(dateKey, minuteOfDay, timeZone, "later");
  const earlierParts = getZonedParts(earlierMs, timeZone);

  if (
    earlierParts.dateKey !== dateKey ||
    earlierParts.hour !== hour24 ||
    earlierParts.minute !== rawMinute
  ) {
    return {
      ok: false,
      error: `${formatClock12Hour(hour24, rawMinute)} does not exist on ${dateKey} due to Daylight Saving Time.`,
    };
  }

  let disambiguate: "earlier" | "later" = preferredDisambiguate;
  if (rawTzAbbrev) {
    const earlierAbbrev = getTimeZoneShortName(timeZone, earlierMs);
    const laterAbbrev = getTimeZoneShortName(timeZone, laterMs);
    const upperRequested = rawTzAbbrev.toUpperCase();
    if (upperRequested === earlierAbbrev.toUpperCase()) {
      disambiguate = "earlier";
    } else if (upperRequested === laterAbbrev.toUpperCase()) {
      disambiguate = "later";
    } else {
      const validAbbrevs =
        earlierAbbrev === laterAbbrev ? earlierAbbrev : `${earlierAbbrev} or ${laterAbbrev}`;
      return {
        ok: false,
        error: `Timezone "${rawTzAbbrev}" does not match ${dateKey} (${validAbbrevs}).`,
      };
    }
  }

  const epochMs = disambiguate === "later" ? laterMs : earlierMs;
  return {
    ok: true,
    minuteOfDay,
    disambiguate,
    epochMs,
  };
}

/**
 * Formats a `ParsedQuickEventDraft` time range for display in QuickCreateBar:
 * - All-day events show `Tue, Dec 22 · All day` or `Sun, Dec 20 – Tue, Dec 22 · All day`.
 * - Timed events on the same calendar day show `Tue, Dec 22 · 3:00 PM – 3:30 PM`.
 * - Timed events crossing midnight or spanning multiple days include the end date.
 * - Repeated Fall-Back DST hours include short timezone abbreviations (`PDT` / `PST`).
 */
export function formatPreviewTimeRange(draft: ParsedQuickEventDraft): string {
  if (draft.isAllDay && draft.allDayStartDate && draft.allDayEndDateExclusive) {
    const [sy, sm, sd] = draft.allDayStartDate.split("-").map(Number);
    const startDisplay = new Date(Date.UTC(sy, sm - 1, sd));
    const endExclusive = new Date(`${draft.allDayEndDateExclusive}T00:00:00.000Z`);
    const endInclusive = new Date(endExclusive.getTime() - 86400000);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    if (startDisplay.getTime() === endInclusive.getTime()) {
      return `${fmt.format(startDisplay)} · All day`;
    }
    return `${fmt.format(startDisplay)} – ${fmt.format(endInclusive)} · All day`;
  }

  const startMs = Date.parse(draft.startIso);
  const endMs = Date.parse(draft.endIso);
  const start = new Date(startMs);
  const end = new Date(endMs);
  const dayFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: draft.timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const startDateKey = formatDateKeyInTimeZone(startMs, draft.timeZone);
  const endDateKey = formatDateKeyInTimeZone(endMs, draft.timeZone);
  const startClock = formatZonedTimeLabel(startMs, draft.timeZone);
  const endClock = formatZonedTimeLabel(endMs, draft.timeZone);

  if (startDateKey === endDateKey) {
    return `${dayFmt.format(start)} · ${startClock} – ${endClock}`;
  }
  return `${dayFmt.format(start)} · ${startClock} – ${dayFmt.format(end)} · ${endClock}`;
}

export interface QuickCreateAllDaySlotOverride {
  startDateKey: string;
  endDateKeyExclusive: string;
  baseTimeInstructionKey: string;
  baseDateInstructionKey: string;
}

export interface QuickCreateTimingState {
  committedOverride: QuickCreateManualStartOverride | null;
  allDaySlotOverride?: QuickCreateAllDaySlotOverride | null;
  timeEditorOpen: boolean;
  pendingTimeText: string | null;
}

export const INITIAL_QUICK_CREATE_TIMING_STATE: QuickCreateTimingState = {
  committedOverride: null,
  allDaySlotOverride: null,
  timeEditorOpen: false,
  pendingTimeText: null,
};

export interface EvaluatedQuickCreateTiming {
  effectiveOverride: QuickCreateManualStartOverride | null;
  effectiveDraft: ParsedQuickEventDraft;
  pendingTimeError: string | null;
  activeTimeError: string | null;
  activeStartDateKey: string;
  displayedTimeInputValue: string;
  startDatePrefixLabel: string;
  endRangeSuffixLabel: string;
}

export function evaluateQuickCreateTiming(params: {
  rawParsedDraft: ParsedQuickEventDraft;
  state: QuickCreateTimingState;
  timeZone: string;
}): EvaluatedQuickCreateTiming {
  const { rawParsedDraft, state, timeZone } = params;
  // Suspend an active manual override while an incomplete/ambiguous trailing number (e.g. `tomorrow 15`
  // or `at 1`) temporarily changes `timeInstructionKey`; it resumes cleanly if the user completes `15m`
  // or `at 1 Market St`, while submitting right on `Sync tomorrow 15` honors `15:00`.
  const activeCommittedOverride =
    state.committedOverride &&
    state.committedOverride.baseTimeInstructionKey === rawParsedDraft.timeInstructionKey
      ? state.committedOverride
      : null;

  const activeAllDayOverride =
    !activeCommittedOverride &&
    state.allDaySlotOverride &&
    state.allDaySlotOverride.baseTimeInstructionKey === rawParsedDraft.timeInstructionKey &&
    state.allDaySlotOverride.baseDateInstructionKey === rawParsedDraft.dateInstructionKey
      ? state.allDaySlotOverride
      : null;

  const baseDraftWithAllDayOverride: ParsedQuickEventDraft = activeAllDayOverride
    ? {
        ...rawParsedDraft,
        isAllDay: true,
        startIso: `${activeAllDayOverride.startDateKey}T00:00:00.000Z`,
        endIso: `${activeAllDayOverride.endDateKeyExclusive}T00:00:00.000Z`,
        allDayStartDate: activeAllDayOverride.startDateKey,
        allDayEndDateExclusive: activeAllDayOverride.endDateKeyExclusive,
        durationMinutes:
          Math.max(
            1,
            diffDateKeys(
              activeAllDayOverride.startDateKey,
              activeAllDayOverride.endDateKeyExclusive,
            ),
          ) * 1440,
        invalidTimeError: null,
      }
    : rawParsedDraft;

  // While the time editor is open on an All-Day draft without a committed edit yet, preview 9:00 AM
  // in the editor without mutating `committedOverride` so Escape cleanly restores All-Day.
  const seedOverride =
    activeCommittedOverride ??
    (state.timeEditorOpen && baseDraftWithAllDayOverride.isAllDay
      ? createManualStartOverrideFromDraft(baseDraftWithAllDayOverride, timeZone)
      : null);

  const committedDraft = applyManualStartOverrideToDraft(
    baseDraftWithAllDayOverride,
    seedOverride,
    timeZone,
  );
  const baseStartDateKey = resolveDraftStartDateKey(committedDraft, timeZone);
  const preferredDisambiguate = seedOverride?.disambiguate ?? "earlier";

  let effectiveOverride = seedOverride;
  let pendingTimeError: string | null = null;

  if (state.pendingTimeText !== null) {
    const parsed = parseQuickCreateTimeInput(
      state.pendingTimeText,
      baseStartDateKey,
      timeZone,
      preferredDisambiguate,
    );
    if (parsed.ok) {
      effectiveOverride = {
        dateKey: baseStartDateKey,
        minuteOfDay: parsed.minuteOfDay,
        disambiguate: parsed.disambiguate,
        baseTimeInstructionKey: rawParsedDraft.timeInstructionKey,
        baseDateInstructionKey: rawParsedDraft.dateInstructionKey,
      };
    } else {
      pendingTimeError = parsed.error;
    }
  }

  const effectiveDraft = applyManualStartOverrideToDraft(
    baseDraftWithAllDayOverride,
    effectiveOverride,
    timeZone,
  );
  const activeTimeError = pendingTimeError ?? effectiveDraft.invalidTimeError;
  const activeStartDateKey = resolveDraftStartDateKey(effectiveDraft, timeZone);

  const startMs = Date.parse(effectiveDraft.startIso);
  const endMs = Date.parse(effectiveDraft.endIso);
  const dayFmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const startDateLabel = effectiveDraft.isAllDay && effectiveDraft.allDayStartDate
    ? (() => {
        const [sy, sm, sd] = effectiveDraft.allDayStartDate.split("-").map(Number);
        return new Intl.DateTimeFormat("en-US", {
          timeZone: "UTC",
          weekday: "short",
          month: "short",
          day: "numeric",
        }).format(new Date(Date.UTC(sy, sm - 1, sd)));
      })()
    : dayFmt.format(new Date(startMs));

  const endDateKey = formatDateKeyInTimeZone(endMs, timeZone);
  const endClock = formatZonedTimeLabel(endMs, timeZone);
  const endRangeSuffixLabel = effectiveDraft.isAllDay
    ? "· All day"
    : endDateKey === activeStartDateKey
      ? `– ${endClock}`
      : `– ${dayFmt.format(new Date(endMs))} · ${endClock}`;

  const displayedTimeInputValue =
    state.pendingTimeText !== null
      ? state.pendingTimeText
      : formatZonedTimeLabel(startMs, timeZone);

  return {
    effectiveOverride,
    effectiveDraft,
    pendingTimeError,
    activeTimeError,
    activeStartDateKey,
    displayedTimeInputValue,
    startDatePrefixLabel: `${startDateLabel} ·`,
    endRangeSuffixLabel,
  };
}

export function reconcileQuickCreateTimingOnInput(
  state: QuickCreateTimingState,
  nextRawDraft: ParsedQuickEventDraft,
  timeZone: string,
  now?: Date,
): QuickCreateTimingState {
  const nextCommitted = reconcileManualStartOverride(
    state.committedOverride,
    nextRawDraft,
    timeZone,
    now,
  );
  const prevAllDay = state.allDaySlotOverride ?? null;
  let nextAllDay = prevAllDay;
  if (prevAllDay) {
    const timeChanged =
      nextRawDraft.timeInstructionKey !== prevAllDay.baseTimeInstructionKey &&
      (nextRawDraft.isWinningTimeDefinite || nextRawDraft.timeInstructionKey === "0|none");
    const dateChanged = nextRawDraft.dateInstructionKey !== prevAllDay.baseDateInstructionKey;
    if (timeChanged || dateChanged) {
      nextAllDay = null;
    }
  }
  const wasCleared =
    (state.committedOverride !== null && nextCommitted === null) ||
    (prevAllDay !== null && nextAllDay === null);
  if (nextCommitted === state.committedOverride && nextAllDay === prevAllDay && !wasCleared) {
    return state;
  }
  return {
    ...state,
    committedOverride: nextCommitted,
    allDaySlotOverride: nextAllDay,
    ...(wasCleared ? { pendingTimeText: null } : {}),
  };
}

/**
 * Treat a subsequent grid slot tap/sweep while Quick Create is open as the latest explicit
 * timing choice (moving even drafts with prior typed `at 3pm` or `in 15m` clauses), while
 * allowing any later typed time or date edit to take precedence again.
 */
export function createSlotReselectionTimingState(params: {
  slotRange: TimeSlotRange | null;
  isAllDay: boolean;
  rawParsedDraft: ParsedQuickEventDraft;
  timeZone: string;
}): QuickCreateTimingState {
  const { slotRange, isAllDay, rawParsedDraft, timeZone } = params;
  if (!slotRange) {
    return INITIAL_QUICK_CREATE_TIMING_STATE;
  }
  if (isAllDay) {
    const startKey =
      extractLeadingDateKey(slotRange.startIso) ??
      formatDateKeyInTimeZone(Date.parse(slotRange.startIso), timeZone);
    const rawEndKey =
      extractLeadingDateKey(slotRange.endIso) ?? addDaysToDateKey(startKey, 1);
    const endKey = compareDateKeys(rawEndKey, startKey) > 0 ? rawEndKey : addDaysToDateKey(startKey, 1);
    return {
      committedOverride: null,
      allDaySlotOverride: {
        startDateKey: startKey,
        endDateKeyExclusive: endKey,
        baseTimeInstructionKey: rawParsedDraft.timeInstructionKey,
        baseDateInstructionKey: rawParsedDraft.dateInstructionKey,
      },
      timeEditorOpen: false,
      pendingTimeText: null,
    };
  }

  const startMs = Date.parse(slotRange.startIso);
  if (!Number.isFinite(startMs)) {
    return INITIAL_QUICK_CREATE_TIMING_STATE;
  }
  const parts = getZonedParts(startMs, timeZone);
  const minuteOfDay = parts.hour * 60 + parts.minute;
  const earlierMs = zonedDateTimeToMs(parts.dateKey, minuteOfDay, timeZone, "earlier");
  const laterMs = zonedDateTimeToMs(parts.dateKey, minuteOfDay, timeZone, "later");
  const disambiguate: "earlier" | "later" =
    laterMs !== earlierMs && Math.abs(startMs - laterMs) < Math.abs(startMs - earlierMs)
      ? "later"
      : "earlier";

  return {
    committedOverride: {
      dateKey: parts.dateKey,
      minuteOfDay,
      disambiguate,
      baseTimeInstructionKey: rawParsedDraft.timeInstructionKey,
      baseDateInstructionKey: rawParsedDraft.dateInstructionKey,
    },
    allDaySlotOverride: null,
    timeEditorOpen: false,
    pendingTimeText: null,
  };
}

export function openQuickCreateTimeEditor(
  state: QuickCreateTimingState,
  _rawParsedDraft?: ParsedQuickEventDraft,
  _timeZone?: string,
): QuickCreateTimingState {
  return {
    committedOverride: state.committedOverride,
    allDaySlotOverride: state.allDaySlotOverride ?? null,
    timeEditorOpen: true,
    pendingTimeText: null,
  };
}

export function stepQuickCreateTimingState(params: {
  state: QuickCreateTimingState;
  rawParsedDraft: ParsedQuickEventDraft;
  direction: 1 | -1;
  timeZone: string;
}): QuickCreateTimingState {
  const { state, rawParsedDraft, direction, timeZone } = params;
  const evaluated = evaluateQuickCreateTiming({ rawParsedDraft, state, timeZone });
  const seedOverride =
    evaluated.pendingTimeError === null
      ? evaluated.effectiveOverride
      : state.committedOverride;
  const nextCommitted = stepQuickCreateStartTime({
    parsedDraft: evaluated.effectiveDraft,
    currentOverride: seedOverride,
    direction,
    timeZone,
  });
  return {
    ...state,
    committedOverride: {
      ...nextCommitted,
      baseTimeInstructionKey: rawParsedDraft.timeInstructionKey,
      baseDateInstructionKey: rawParsedDraft.dateInstructionKey,
    },
    allDaySlotOverride: null,
    pendingTimeText: null,
  };
}

export function selectQuickCreateTimeOption(params: {
  rawParsedDraft: ParsedQuickEventDraft;
  option: Pick<QuarterHourTimeOption, "dateKey" | "minuteOfDay" | "disambiguate">;
}): QuickCreateTimingState {
  const { rawParsedDraft, option } = params;
  return {
    committedOverride: {
      dateKey: option.dateKey,
      minuteOfDay: option.minuteOfDay,
      disambiguate: option.disambiguate,
      baseTimeInstructionKey: rawParsedDraft.timeInstructionKey,
      baseDateInstructionKey: rawParsedDraft.dateInstructionKey,
    },
    allDaySlotOverride: null,
    timeEditorOpen: false,
    pendingTimeText: null,
  };
}

export function commitPendingQuickCreateTime(params: {
  state: QuickCreateTimingState;
  rawParsedDraft: ParsedQuickEventDraft;
  timeZone: string;
  closeEditor?: boolean;
  /** When false (e.g. passive blur/outside-click without typing), avoids converting an untouched All-Day draft. */
  confirmOpenDefault?: boolean;
}): { ok: boolean; nextState: QuickCreateTimingState; error: string | null } {
  const {
    state,
    rawParsedDraft,
    timeZone,
    closeEditor = false,
    confirmOpenDefault = true,
  } = params;
  const evaluated = evaluateQuickCreateTiming({ rawParsedDraft, state, timeZone });
  if (evaluated.pendingTimeError !== null || evaluated.activeTimeError !== null) {
    return {
      ok: false,
      nextState: state,
      error: evaluated.pendingTimeError ?? evaluated.activeTimeError,
    };
  }
  const nextCommitted =
    !confirmOpenDefault && state.committedOverride === null && state.pendingTimeText === null
      ? null
      : evaluated.effectiveOverride;
  return {
    ok: true,
    nextState: {
      committedOverride: nextCommitted,
      allDaySlotOverride: nextCommitted ? null : (state.allDaySlotOverride ?? null),
      timeEditorOpen: closeEditor ? false : state.timeEditorOpen,
      pendingTimeText: null,
    },
    error: null,
  };
}

/**
 * Pressing Escape while the time editor is open discards any unconfirmed/incomplete typed text
 * and restores the previously committed start time (`committedOverride`), closing only the editor.
 */
export function escapeQuickCreateTimeEditor(
  state: QuickCreateTimingState,
): QuickCreateTimingState {
  return {
    committedOverride: state.committedOverride,
    allDaySlotOverride: state.allDaySlotOverride ?? null,
    timeEditorOpen: false,
    pendingTimeText: null,
  };
}
