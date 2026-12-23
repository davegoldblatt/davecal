import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  type CalendarDayColumn,
  isoToWallClockMinutes,
  zonedDateTimeToMs,
} from "./dateGrid";
import { DEFAULT_WORKING_HOURS, type WorkingHoursConfig } from "../slots/timezones";
import { trimSlotsAgainstBusyIntervals } from "../slots/formatSlots";
import { QUICK_CREATE_GHOST_MERGE_KEY } from "../theme/variants";

export interface DayMinuteInterval {
  startMs: number;
  endMs: number;
  /** Position in [0, 1440] wall-clock minutes for vertical TimeGrid placement */
  topMinutes: number;
  /** Visual duration in wall-clock minutes for vertical TimeGrid height */
  durationMinutes: number;
  /** True elapsed duration in minutes */
  elapsedMinutes: number;
}

export interface DayConflictInterval extends DayMinuteInterval {
  concurrency: number;
  eventMergeKeys: string[];
}

export interface DaySpectrumSegment {
  /** Normalized [0, 1] offset across the actual elapsed day [dayStartMs, nextDayStartMs) (23h/24h/25h DST accurate) */
  startRatio: number;
  endRatio: number;
  /** Wall-clock [0, 1440] positions for vertical TimeGrid alignment (V9 Riley cadence rail on DST days) */
  wallTopMinutes: number;
  wallBottomMinutes: number;
  kind: "free" | "busy" | "conflict";
  primaryAccountId: string | null;
  primaryColorHex: string | null;
  concurrency: number;
}

export interface DayScheduleSemantics {
  dateKey: string;
  dayDurationMs: number;
  workingTotalMinutes: number;
  workingFreeMinutes: number;
  workingOccupiedMinutes: number;
  /** Working-hour occupancy ratio (used by V9 Month proportion bars) */
  workingOccupiedRatio: number;
  hasConflict: boolean;
  /** Raw working-hour free intervals (>= 1 min) */
  rawWorkingFree: DayMinuteInterval[];
  /** Uninterrupted working-hour openings >= 60 elapsed minutes */
  freeOpenings60m: DayMinuteInterval[];
  /** Uninterrupted working-hour openings >= 90 elapsed minutes */
  freeOpenings90m: DayMinuteInterval[];
  /** Genuine simultaneous busy appointments (concurrency >= 2) */
  conflicts: DayConflictInterval[];
  /** Complete chronological day segments carrying both elapsed ratios (24h spectrum) and wall-clock minutes (V9 vertical rail) */
  fullDaySegments: DaySpectrumSegment[];
  /** Diurnal bucket indicators for timed events on this day (dawn/noon/dusk/night) */
  diurnalBuckets: Array<"dawn" | "noon" | "dusk" | "night">;
}

interface EligibleBusySlice {
  mergeKey: string;
  primaryAccountId: string;
  primaryColorHex: string;
  startMs: number;
  endMs: number;
}

/**
 * Matches `extractBusyIntervals` (`Slots` availability engine) default eligibility rules:
 * - Confirmed, tentative, and muted timed events (including >=24h timed banners) ARE busy.
 * - Declined-by-all, cancelled, all-day, and ephemeral Quick Create ghost drafts are NOT busy.
 */
export function isEligibleBusyTimedEvent(event: MergedCalendarEvent): boolean {
  if (event.mergeKey === QUICK_CREATE_GHOST_MERGE_KEY) return false;
  if (event.isAllDay) return false;
  if (event.status === "cancelled") return false;
  if (event.isDeclinedAll) return false;
  return true;
}

function resolveWallClockIntervalBounds(
  clippedStart: number,
  clippedEnd: number,
  day: CalendarDayColumn,
  timeZone: string
): { topMinutes: number; bottomMinutes: number; elapsedMinutes: number } {
  const topMinutes =
    clippedStart <= day.dayStartMs ? 0 : isoToWallClockMinutes(clippedStart, timeZone);
  const elapsedMinutes = (clippedEnd - clippedStart) / 60_000;
  let bottomMinutes: number;
  if (clippedEnd >= day.nextDayStartMs) {
    bottomMinutes = 1440;
  } else {
    const rawEnd = isoToWallClockMinutes(clippedEnd, timeZone);
    bottomMinutes =
      rawEnd <= topMinutes
        ? Math.min(1440, topMinutes + Math.max(1, elapsedMinutes))
        : Math.min(1440, rawEnd);
  }
  return { topMinutes, bottomMinutes, elapsedMinutes };
}

function toDayMinuteInterval(
  startMs: number,
  endMs: number,
  day: CalendarDayColumn,
  timeZone: string
): DayMinuteInterval | null {
  const clippedStart = Math.max(day.dayStartMs, startMs);
  const clippedEnd = Math.min(day.nextDayStartMs, endMs);
  if (clippedEnd <= clippedStart) return null;

  const { topMinutes, bottomMinutes, elapsedMinutes } = resolveWallClockIntervalBounds(
    clippedStart,
    clippedEnd,
    day,
    timeZone
  );

  return {
    startMs: clippedStart,
    endMs: clippedEnd,
    topMinutes,
    durationMinutes: Math.max(1, bottomMinutes - topMinutes),
    elapsedMinutes,
  };
}

function mergeSlices(slices: readonly EligibleBusySlice[]): Array<{ startMs: number; endMs: number }> {
  if (slices.length === 0) return [];
  const sorted = [...slices].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: Array<{ startMs: number; endMs: number }> = [
    { startMs: sorted[0].startMs, endMs: sorted[0].endMs },
  ];
  for (let i = 1; i < sorted.length; i += 1) {
    const last = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, cur.endMs);
    } else {
      merged.push({ startMs: cur.startMs, endMs: cur.endMs });
    }
  }
  return merged;
}

function classifyDiurnalBucket(hour: number): "dawn" | "noon" | "dusk" | "night" {
  if (hour >= 6 && hour < 11) return "dawn";
  if (hour >= 11 && hour < 16) return "noon";
  if (hour >= 16 && hour < 20) return "dusk";
  return "night";
}

/**
 * Computes true per-day availability, conflict intervals, working-hour proportions,
 * wall-clock vertical rail coordinates, and full-day elapsed spectrum segments from raw merged timestamps.
 */
export function computeDayScheduleSemantics(
  events: readonly MergedCalendarEvent[],
  day: CalendarDayColumn,
  timeZone: string,
  workingHours: WorkingHoursConfig = DEFAULT_WORKING_HOURS
): DayScheduleSemantics {
  const dayDurationMs = Math.max(60_000, day.nextDayStartMs - day.dayStartMs);

  const slices: EligibleBusySlice[] = [];
  const diurnalSet = new Set<"dawn" | "noon" | "dusk" | "night">();

  for (const event of events) {
    if (!isEligibleBusyTimedEvent(event)) continue;

    const startMs = Date.parse(event.startIso);
    const endMs = Date.parse(event.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const clippedStart = Math.max(day.dayStartMs, startMs);
    const clippedEnd = Math.min(day.nextDayStartMs, endMs);
    if (clippedEnd <= clippedStart) continue;

    const wallMin = isoToWallClockMinutes(clippedStart, timeZone);
    diurnalSet.add(classifyDiurnalBucket(Math.floor(wallMin / 60)));

    slices.push({
      mergeKey: event.mergeKey,
      primaryAccountId: event.primaryAccountId,
      primaryColorHex: event.primaryColorHex,
      startMs: clippedStart,
      endMs: clippedEnd,
    });
  }

  // Resolve [09:00, 18:00) working bounds independently in the displayed timezone.
  const rawWorkStartMs = zonedDateTimeToMs(day.dateKey, workingHours.startHour * 60, timeZone);
  const rawWorkEndMs = zonedDateTimeToMs(day.dateKey, workingHours.endHour * 60, timeZone);
  const workStartMs = Math.max(day.dayStartMs, Math.min(day.nextDayStartMs, rawWorkStartMs));
  const workEndMs = Math.max(workStartMs, Math.min(day.nextDayStartMs, rawWorkEndMs));
  const workingTotalMinutes = Math.max(0, (workEndMs - workStartMs) / 60_000);

  const mergedBusy = mergeSlices(slices);
  const workWindow: TimeSlotRange[] =
    workEndMs > workStartMs
      ? [{ startIso: new Date(workStartMs).toISOString(), endIso: new Date(workEndMs).toISOString() }]
      : [];

  const rawTrimmed = trimSlotsAgainstBusyIntervals(workWindow, mergedBusy, { minSlotMinutes: 1 });
  const rawWorkingFree: DayMinuteInterval[] = [];
  let workingFreeMinutes = 0;
  for (const slot of rawTrimmed) {
    const s = Date.parse(slot.startIso);
    const e = Date.parse(slot.endIso);
    const interval = toDayMinuteInterval(s, e, day, timeZone);
    if (interval) {
      rawWorkingFree.push(interval);
      workingFreeMinutes += interval.elapsedMinutes;
    }
  }
  workingFreeMinutes = Math.min(workingTotalMinutes, workingFreeMinutes);
  const workingOccupiedMinutes = Math.max(0, workingTotalMinutes - workingFreeMinutes);
  const workingOccupiedRatio =
    workingTotalMinutes > 0
      ? Math.max(0, Math.min(1, workingOccupiedMinutes / workingTotalMinutes))
      : 0;

  const freeOpenings60m = rawWorkingFree.filter((w) => w.elapsedMinutes >= 60 - 1e-6);
  const freeOpenings90m = rawWorkingFree.filter((w) => w.elapsedMinutes >= 90 - 1e-6);

  const boundariesSet = new Set<number>([day.dayStartMs, day.nextDayStartMs]);
  for (const sl of slices) {
    boundariesSet.add(sl.startMs);
    boundariesSet.add(sl.endMs);
  }
  const boundaries = Array.from(boundariesSet).sort((a, b) => a - b);

  const conflicts: DayConflictInterval[] = [];
  const fullDaySegments: DaySpectrumSegment[] = [];

  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const segStart = boundaries[i];
    const segEnd = boundaries[i + 1];
    if (segEnd <= segStart) continue;

    const active = slices.filter((sl) => sl.startMs < segEnd && sl.endMs > segStart);
    const concurrency = active.length;
    const startRatio = Math.max(0, Math.min(1, (segStart - day.dayStartMs) / dayDurationMs));
    const endRatio = Math.max(startRatio, Math.min(1, (segEnd - day.dayStartMs) / dayDurationMs));
    const wallBounds = resolveWallClockIntervalBounds(segStart, segEnd, day, timeZone);

    if (concurrency >= 2) {
      const keys = active.map((a) => a.mergeKey).sort();
      const prevConflict = conflicts[conflicts.length - 1];
      if (
        prevConflict &&
        prevConflict.endMs === segStart &&
        prevConflict.concurrency === concurrency &&
        prevConflict.eventMergeKeys.join("|") === keys.join("|")
      ) {
        const mergedInterval = toDayMinuteInterval(prevConflict.startMs, segEnd, day, timeZone);
        if (mergedInterval) {
          conflicts[conflicts.length - 1] = {
            ...mergedInterval,
            concurrency,
            eventMergeKeys: keys,
          };
        }
      } else {
        const interval = toDayMinuteInterval(segStart, segEnd, day, timeZone);
        if (interval) {
          conflicts.push({
            ...interval,
            concurrency,
            eventMergeKeys: keys,
          });
        }
      }
    }

    const kind: DaySpectrumSegment["kind"] =
      concurrency >= 2 ? "conflict" : concurrency === 1 ? "busy" : "free";
    const primaryAccountId = active[0]?.primaryAccountId ?? null;
    const primaryColorHex = active[0]?.primaryColorHex ?? null;
    const prevSeg = fullDaySegments[fullDaySegments.length - 1];
    if (
      prevSeg &&
      Math.abs(prevSeg.endRatio - startRatio) < 1e-9 &&
      prevSeg.wallBottomMinutes === wallBounds.topMinutes &&
      prevSeg.kind === kind &&
      prevSeg.primaryAccountId === primaryAccountId &&
      prevSeg.primaryColorHex === primaryColorHex &&
      prevSeg.concurrency === concurrency
    ) {
      prevSeg.endRatio = endRatio;
      prevSeg.wallBottomMinutes = Math.max(prevSeg.wallTopMinutes, wallBounds.bottomMinutes);
    } else {
      fullDaySegments.push({
        startRatio,
        endRatio,
        wallTopMinutes: wallBounds.topMinutes,
        wallBottomMinutes: wallBounds.bottomMinutes,
        kind,
        primaryAccountId,
        primaryColorHex,
        concurrency,
      });
    }
  }

  const orderedBuckets: Array<"dawn" | "noon" | "dusk" | "night"> = [];
  for (const b of ["dawn", "noon", "dusk", "night"] as const) {
    if (diurnalSet.has(b)) orderedBuckets.push(b);
  }

  return {
    dateKey: day.dateKey,
    dayDurationMs,
    workingTotalMinutes,
    workingFreeMinutes,
    workingOccupiedMinutes,
    workingOccupiedRatio,
    hasConflict: conflicts.length > 0,
    rawWorkingFree,
    freeOpenings60m,
    freeOpenings90m,
    conflicts,
    fullDaySegments,
    diurnalBuckets: orderedBuckets,
  };
}
