import type { MergedCalendarEvent } from "../../types/calendar";
import {
  type CalendarDayColumn,
  type DateHorizonRange,
  addDaysToDateKey,
  compareDateKeys,
  diffDateKeys,
  extractLeadingDateKey,
  formatDateKeyInTimeZone,
  isoToWallClockMinutes,
  zonedDayStartMs,
} from "./dateGrid";

export const DEFAULT_HOUR_HEIGHT_PX = 56;
export const MIN_VISUAL_MINUTES = 15;
export const ALL_DAY_COLLAPSE_THRESHOLD = 3;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface TimedEventLayoutOptions {
  hourHeightPx?: number;
  minVisualMinutes?: number;
  timeZone?: string;
}

export interface TimedEventLayoutItem {
  sliceKey: string;
  event: MergedCalendarEvent;
  dateKey: string;
  dayIndex: number;
  startMinutes: number;
  endMinutes: number;
  visualStartMinutes: number;
  visualEndMinutes: number;
  column: number;
  columnCount: number;
  colSpan: number;
  clusterId: number;
  leftPct: number;
  widthPct: number;
  topPx: number;
  heightPx: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface AllDayBannerItem {
  bannerKey: string;
  event: MergedCalendarEvent;
  startCol: number;
  spanCols: number;
  trackIndex: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface AllDayBannerLayoutResult {
  items: AllDayBannerItem[];
  trackCount: number;
}

export interface MonthCellBucket {
  dateKey: string;
  timedEvents: MergedCalendarEvent[];
  allEvents: MergedCalendarEvent[];
}

export interface MonthWeekRowLayout {
  weekIndex: number;
  days: CalendarDayColumn[];
  banners: AllDayBannerItem[];
  bannerTrackCount: number;
  cellsByDateKey: Record<string, MonthCellBucket>;
}

interface RawTimedSlice {
  sliceKey: string;
  event: MergedCalendarEvent;
  dateKey: string;
  dayIndex: number;
  startMinutes: number;
  endMinutes: number;
  visualStartMinutes: number;
  visualEndMinutes: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
}

function parseEventBoundsMs(event: MergedCalendarEvent): { startMs: number; endMs: number } | null {
  const startMs = Date.parse(event.startIso);
  const endMs = Date.parse(event.endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }
  return {
    startMs,
    endMs: Math.max(startMs, endMs),
  };
}

/**
 * Determines whether an event belongs in the all-day / multi-day banner strip rather than hourly columns.
 * Uses exact 24-hour elapsed time so 23h/25h DST days do not misclassify single-day timed events.
 */
export function isBannerEvent(event: MergedCalendarEvent): boolean {
  if (event.isAllDay) return true;
  const bounds = parseEventBoundsMs(event);
  if (!bounds) return false;
  return bounds.endMs - bounds.startMs >= TWENTY_FOUR_HOURS_MS;
}

/**
 * Resolves inclusive-start, exclusive-end date key boundaries [startKey, endKey) for a banner event.
 */
function resolveBannerDateSpan(
  event: MergedCalendarEvent,
  timeZone: string
): { startKey: string; endKeyExclusive: string } | null {
  if (event.isAllDay) {
    const startKey = extractLeadingDateKey(event.startIso);
    if (!startKey) return null;
    const rawEndKey = extractLeadingDateKey(event.endIso);
    const endKeyExclusive =
      rawEndKey && compareDateKeys(rawEndKey, startKey) > 0
        ? rawEndKey
        : addDaysToDateKey(startKey, 1);
    return { startKey, endKeyExclusive };
  }

  const bounds = parseEventBoundsMs(event);
  if (!bounds) return null;
  const startKey = formatDateKeyInTimeZone(bounds.startMs, timeZone);
  // Subtract 1ms before resolving end date so a midnight end belongs exclusively to the previous day.
  const inclusiveEndMs = Math.max(bounds.startMs, bounds.endMs - 1);
  const inclusiveEndKey = formatDateKeyInTimeZone(inclusiveEndMs, timeZone);
  return {
    startKey,
    endKeyExclusive: addDaysToDateKey(inclusiveEndKey, 1),
  };
}

function computeTimedDaySlice(
  event: MergedCalendarEvent,
  day: CalendarDayColumn,
  dayIndex: number,
  timeZone: string,
  minVisualMinutes: number
): RawTimedSlice | null {
  if (isBannerEvent(event)) {
    return null;
  }

  const bounds = parseEventBoundsMs(event);
  if (!bounds) return null;

  const effectiveEndMs = Math.max(bounds.endMs, bounds.startMs + 1);
  // Start-inclusive, end-exclusive clipping: ending right at dayStartMs yields no slice on this day.
  if (effectiveEndMs <= day.dayStartMs || bounds.startMs >= day.nextDayStartMs) {
    return null;
  }

  const continuesBefore = bounds.startMs < day.dayStartMs;
  const continuesAfter = bounds.endMs > day.nextDayStartMs;
  const sliceStartMs = continuesBefore ? day.dayStartMs : bounds.startMs;
  const sliceEndMs = continuesAfter || bounds.endMs === day.nextDayStartMs ? day.nextDayStartMs : bounds.endMs;

  const startMinutes = continuesBefore ? 0 : isoToWallClockMinutes(sliceStartMs, timeZone);
  const elapsedMinutes = Math.max(0, (sliceEndMs - sliceStartMs) / 60_000);

  let endMinutes: number;
  if (continuesAfter || bounds.endMs === day.nextDayStartMs) {
    endMinutes = 1440;
  } else {
    const rawEnd = isoToWallClockMinutes(sliceEndMs, timeZone);
    // Across a fall-back repeated hour (e.g. 1:45 AM PDT -> 1:15 AM PST), wall clock reverses;
    // preserve positive elapsed duration rather than rendering negative height.
    if (rawEnd <= startMinutes) {
      endMinutes = Math.min(1440, startMinutes + Math.max(1, elapsedMinutes));
    } else {
      endMinutes = Math.min(1440, rawEnd);
    }
  }

  // Compute the actual visible interval before packing so upward-shifted late-night cards
  // (e.g. 23:55-23:59 expanded to 15m -> 23:45-24:00) collide cleanly with earlier neighbors.
  const rawDuration = Math.max(0, endMinutes - startMinutes);
  const clampedMinVisual = Math.min(1440, Math.max(1, minVisualMinutes));
  const visualDuration = Math.max(rawDuration, clampedMinVisual);
  const visualEndMinutes = Math.min(1440, startMinutes + visualDuration);
  const visualStartMinutes = Math.max(0, visualEndMinutes - visualDuration);

  return {
    sliceKey: `${event.mergeKey}::${event.primaryEventId}::${day.dateKey}`,
    event,
    dateKey: day.dateKey,
    dayIndex,
    startMinutes,
    endMinutes,
    visualStartMinutes,
    visualEndMinutes,
    continuesBefore,
    continuesAfter,
  };
}

/**
 * Packs timed events for one day column into non-colliding connected-cluster fractional columns.
 * Final visible intervals (including minimum hit height and 24:00 clamping) are computed prior to
 * cluster detection and column assignment so late-night short events never overlap preceding events.
 */
export function computeTimedEventLayout(
  events: readonly MergedCalendarEvent[],
  day: CalendarDayColumn,
  dayIndex = 0,
  options: TimedEventLayoutOptions = {}
): TimedEventLayoutItem[] {
  const hourHeightPx = options.hourHeightPx ?? DEFAULT_HOUR_HEIGHT_PX;
  const minVisualMinutes = options.minVisualMinutes ?? MIN_VISUAL_MINUTES;
  const timeZone = options.timeZone ?? "UTC";

  const slices: RawTimedSlice[] = [];
  for (const event of events) {
    const slice = computeTimedDaySlice(event, day, dayIndex, timeZone, minVisualMinutes);
    if (slice) {
      slices.push(slice);
    }
  }

  if (slices.length === 0) {
    return [];
  }

  slices.sort((a, b) => {
    if (a.visualStartMinutes !== b.visualStartMinutes) {
      return a.visualStartMinutes - b.visualStartMinutes;
    }
    if (a.visualEndMinutes !== b.visualEndMinutes) {
      return b.visualEndMinutes - a.visualEndMinutes;
    }
    if (a.startMinutes !== b.startMinutes) {
      return a.startMinutes - b.startMinutes;
    }
    if (a.event.mergeKey !== b.event.mergeKey) {
      return a.event.mergeKey < b.event.mergeKey ? -1 : 1;
    }
    return a.event.primaryEventId < b.event.primaryEventId ? -1 : a.event.primaryEventId > b.event.primaryEventId ? 1 : 0;
  });

  // Partition into connected components using final visible intervals.
  const clusters: RawTimedSlice[][] = [];
  let currentCluster: RawTimedSlice[] = [];
  let clusterMaxEnd = -Infinity;

  for (const slice of slices) {
    if (currentCluster.length === 0 || slice.visualStartMinutes < clusterMaxEnd - 1e-6) {
      currentCluster.push(slice);
      clusterMaxEnd = Math.max(clusterMaxEnd, slice.visualEndMinutes);
    } else {
      clusters.push(currentCluster);
      currentCluster = [slice];
      clusterMaxEnd = slice.visualEndMinutes;
    }
  }
  if (currentCluster.length > 0) {
    clusters.push(currentCluster);
  }

  const laidOut: TimedEventLayoutItem[] = [];

  for (let clusterId = 0; clusterId < clusters.length; clusterId++) {
    const cluster = clusters[clusterId];
    const colEndMinutes: number[] = [];
    const assigned = cluster.map((slice) => {
      let col = -1;
      for (let c = 0; c < colEndMinutes.length; c++) {
        if (colEndMinutes[c] <= slice.visualStartMinutes + 1e-6) {
          col = c;
          break;
        }
      }
      if (col === -1) {
        col = colEndMinutes.length;
        colEndMinutes.push(slice.visualEndMinutes);
      } else {
        colEndMinutes[col] = slice.visualEndMinutes;
      }
      return { slice, column: col };
    });

    const columnCount = colEndMinutes.length;

    for (let i = 0; i < assigned.length; i++) {
      const current = assigned[i];
      let colSpan = 1;

      for (let nextCol = current.column + 1; nextCol < columnCount; nextCol++) {
        let blocked = false;
        for (let j = 0; j < assigned.length; j++) {
          if (i === j) continue;
          const other = assigned[j];
          if (other.column !== nextCol) continue;
          const overlaps =
            other.slice.visualStartMinutes < current.slice.visualEndMinutes - 1e-6 &&
            other.slice.visualEndMinutes > current.slice.visualStartMinutes + 1e-6;
          if (overlaps) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
        colSpan++;
      }

      const leftPct = (current.column / columnCount) * 100;
      const widthPct = (colSpan / columnCount) * 100;
      const topPx = (current.slice.visualStartMinutes / 60) * hourHeightPx;
      const heightPx =
        ((current.slice.visualEndMinutes - current.slice.visualStartMinutes) / 60) * hourHeightPx;

      laidOut.push({
        sliceKey: current.slice.sliceKey,
        event: current.slice.event,
        dateKey: current.slice.dateKey,
        dayIndex: current.slice.dayIndex,
        startMinutes: current.slice.startMinutes,
        endMinutes: current.slice.endMinutes,
        visualStartMinutes: current.slice.visualStartMinutes,
        visualEndMinutes: current.slice.visualEndMinutes,
        column: current.column,
        columnCount,
        colSpan,
        clusterId,
        leftPct,
        widthPct,
        topPx,
        heightPx,
        continuesBefore: current.slice.continuesBefore,
        continuesAfter: current.slice.continuesAfter,
      });
    }
  }

  return laidOut;
}

/**
 * Packs all-day and multi-day (>=24h elapsed) banners across a contiguous row of days into non-overlapping tracks.
 */
export function computeAllDayBannerLayout(
  events: readonly MergedCalendarEvent[],
  rowDays: readonly CalendarDayColumn[],
  timeZone: string
): AllDayBannerLayoutResult {
  if (rowDays.length === 0) {
    return { items: [], trackCount: 0 };
  }

  const rowStartKey = rowDays[0].dateKey;
  const rowEndKeyExclusive = addDaysToDateKey(rowDays[rowDays.length - 1].dateKey, 1);

  interface RawBanner {
    event: MergedCalendarEvent;
    startCol: number;
    endColExclusive: number;
    continuesBefore: boolean;
    continuesAfter: boolean;
  }

  const rawBanners: RawBanner[] = [];

  for (const event of events) {
    if (!isBannerEvent(event)) continue;
    const span = resolveBannerDateSpan(event, timeZone);
    if (!span) continue;

    if (
      compareDateKeys(span.endKeyExclusive, rowStartKey) <= 0 ||
      compareDateKeys(span.startKey, rowEndKeyExclusive) >= 0
    ) {
      continue;
    }

    const continuesBefore = compareDateKeys(span.startKey, rowStartKey) < 0;
    const continuesAfter = compareDateKeys(span.endKeyExclusive, rowEndKeyExclusive) > 0;
    const clippedStartKey = continuesBefore ? rowStartKey : span.startKey;
    const clippedEndKey = continuesAfter ? rowEndKeyExclusive : span.endKeyExclusive;

    const startCol = Math.max(0, diffDateKeys(rowStartKey, clippedStartKey));
    const endColExclusive = Math.min(rowDays.length, diffDateKeys(rowStartKey, clippedEndKey));
    if (endColExclusive <= startCol) continue;

    rawBanners.push({
      event,
      startCol,
      endColExclusive,
      continuesBefore,
      continuesAfter,
    });
  }

  rawBanners.sort((a, b) => {
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    const spanA = a.endColExclusive - a.startCol;
    const spanB = b.endColExclusive - b.startCol;
    if (spanA !== spanB) return spanB - spanA;
    if (a.event.title !== b.event.title) return a.event.title < b.event.title ? -1 : 1;
    return a.event.mergeKey < b.event.mergeKey ? -1 : a.event.mergeKey > b.event.mergeKey ? 1 : 0;
  });

  // Track end column indices (exclusive) per horizontal track.
  const trackOccupiedUntilCol: number[] = [];
  const items: AllDayBannerItem[] = [];

  for (const banner of rawBanners) {
    let trackIndex = -1;
    for (let t = 0; t < trackOccupiedUntilCol.length; t++) {
      if (trackOccupiedUntilCol[t] <= banner.startCol) {
        trackIndex = t;
        break;
      }
    }
    if (trackIndex === -1) {
      trackIndex = trackOccupiedUntilCol.length;
      trackOccupiedUntilCol.push(banner.endColExclusive);
    } else {
      trackOccupiedUntilCol[trackIndex] = banner.endColExclusive;
    }

    items.push({
      bannerKey: `${banner.event.mergeKey}::${banner.event.primaryEventId}::${rowStartKey}`,
      event: banner.event,
      startCol: banner.startCol,
      spanCols: banner.endColExclusive - banner.startCol,
      trackIndex,
      continuesBefore: banner.continuesBefore,
      continuesAfter: banner.continuesAfter,
    });
  }

  return {
    items,
    trackCount: trackOccupiedUntilCol.length,
  };
}

/**
 * Filters merged events strictly to those overlapping a rendered `DateHorizonRange`
 * using the exact banner/timed boundary rules shared by `TimeGrid`, `MonthGrid`, and
 * `getChronologicalEventOrder` (23h/25h DST days, >=24h multi-day banners, and 0-duration midnight events).
 */
export function filterMergedEventsForRange(
  events: readonly MergedCalendarEvent[],
  range: DateHorizonRange | null
): MergedCalendarEvent[] {
  if (!range || range.days.length === 0) {
    return [];
  }
  const rangeStartKey = range.days[0].dateKey;
  const rangeEndKeyExclusive = addDaysToDateKey(
    range.days[range.days.length - 1].dateKey,
    1
  );
  const windowStartMs = range.days[0].dayStartMs;
  const windowEndMs = range.days[range.days.length - 1].nextDayStartMs;
  // Coarse guard for >=24h timed banners before invoking Intl.DateTimeFormat date-key extraction.
  const coarseBannerStartMs = windowStartMs - TWENTY_FOUR_HOURS_MS * 2;
  const coarseBannerEndMs = windowEndMs + TWENTY_FOUR_HOURS_MS * 2;

  const visible: MergedCalendarEvent[] = [];
  for (const event of events) {
    if (event.isAllDay) {
      const span = resolveBannerDateSpan(event, range.timeZone);
      if (!span) continue;
      if (
        compareDateKeys(span.endKeyExclusive, rangeStartKey) > 0 &&
        compareDateKeys(span.startKey, rangeEndKeyExclusive) < 0
      ) {
        visible.push(event);
      }
      continue;
    }

    const bounds = parseEventBoundsMs(event);
    if (!bounds) continue;

    if (bounds.endMs - bounds.startMs >= TWENTY_FOUR_HOURS_MS) {
      if (bounds.endMs < coarseBannerStartMs || bounds.startMs > coarseBannerEndMs) {
        continue;
      }
      const span = resolveBannerDateSpan(event, range.timeZone);
      if (!span) continue;
      if (
        compareDateKeys(span.endKeyExclusive, rangeStartKey) > 0 &&
        compareDateKeys(span.startKey, rangeEndKeyExclusive) < 0
      ) {
        visible.push(event);
      }
      continue;
    }

    const effectiveEndMs = Math.max(bounds.endMs, bounds.startMs + 1);
    if (effectiveEndMs > windowStartMs && bounds.startMs < windowEndMs) {
      visible.push(event);
    }
  }
  return visible;
}

/**
 * Computes week-row banner spans and per-day timed event lists for Month view.
 */
export function computeMonthGridLayout(
  events: readonly MergedCalendarEvent[],
  weeks: readonly (readonly CalendarDayColumn[])[],
  timeZone: string
): MonthWeekRowLayout[] {
  if (weeks.length === 0) {
    return [];
  }

  let firstDay: CalendarDayColumn | null = null;
  let lastDay: CalendarDayColumn | null = null;
  for (const weekDays of weeks) {
    if (weekDays.length === 0) continue;
    if (!firstDay) {
      firstDay = weekDays[0];
    }
    lastDay = weekDays[weekDays.length - 1];
  }

  const monthBanners: MergedCalendarEvent[] = [];
  const monthTimed: Array<{
    event: MergedCalendarEvent;
    startMs: number;
    effectiveEndMs: number;
  }> = [];

  if (firstDay && lastDay) {
    const monthStartKey = firstDay.dateKey;
    const monthEndKeyExclusive = addDaysToDateKey(lastDay.dateKey, 1);
    const monthStartMs = firstDay.dayStartMs;
    const monthEndMs = lastDay.nextDayStartMs;
    const coarseBannerStartMs = monthStartMs - TWENTY_FOUR_HOURS_MS * 2;
    const coarseBannerEndMs = monthEndMs + TWENTY_FOUR_HOURS_MS * 2;

    for (const event of events) {
      if (event.isAllDay) {
        const span = resolveBannerDateSpan(event, timeZone);
        if (!span) continue;
        if (
          compareDateKeys(span.endKeyExclusive, monthStartKey) > 0 &&
          compareDateKeys(span.startKey, monthEndKeyExclusive) < 0
        ) {
          monthBanners.push(event);
        }
        continue;
      }

      const bounds = parseEventBoundsMs(event);
      if (!bounds) continue;

      if (bounds.endMs - bounds.startMs >= TWENTY_FOUR_HOURS_MS) {
        if (bounds.endMs < coarseBannerStartMs || bounds.startMs > coarseBannerEndMs) {
          continue;
        }
        const span = resolveBannerDateSpan(event, timeZone);
        if (!span) continue;
        if (
          compareDateKeys(span.endKeyExclusive, monthStartKey) > 0 &&
          compareDateKeys(span.startKey, monthEndKeyExclusive) < 0
        ) {
          monthBanners.push(event);
        }
        continue;
      }

      const effectiveEndMs = Math.max(bounds.endMs, bounds.startMs + 1);
      if (effectiveEndMs > monthStartMs && bounds.startMs < monthEndMs) {
        monthTimed.push({
          event,
          startMs: bounds.startMs,
          effectiveEndMs,
        });
      }
    }
  }

  return weeks.map((weekDays, weekIndex) => {
    const bannerResult = computeAllDayBannerLayout(monthBanners, weekDays, timeZone);
    const cellsByDateKey: Record<string, MonthCellBucket> = {};

    for (let dayColIdx = 0; dayColIdx < weekDays.length; dayColIdx += 1) {
      const day = weekDays[dayColIdx];
      const matchingTimed: Array<{ event: MergedCalendarEvent; startMs: number }> = [];
      for (const item of monthTimed) {
        if (item.effectiveEndMs <= day.dayStartMs || item.startMs >= day.nextDayStartMs) {
          continue;
        }
        matchingTimed.push(item);
      }

      matchingTimed.sort((a, b) => {
        if (a.startMs !== b.startMs) return a.startMs - b.startMs;
        return a.event.mergeKey < b.event.mergeKey
          ? -1
          : a.event.mergeKey > b.event.mergeKey
            ? 1
            : 0;
      });

      const timedEvents = matchingTimed.map((item) => item.event);
      const dayBanners = bannerResult.items
        .filter((b) => dayColIdx >= b.startCol && dayColIdx < b.startCol + b.spanCols)
        .map((b) => b.event);

      cellsByDateKey[day.dateKey] = {
        dateKey: day.dateKey,
        timedEvents,
        allEvents: [...dayBanners, ...timedEvents],
      };
    }

    return {
      weekIndex,
      days: [...weekDays],
      banners: bannerResult.items,
      bannerTrackCount: bannerResult.trackCount,
      cellsByDateKey,
    };
  });
}

/**
 * Returns unique visible events in deterministic chronological focus order (one entry per mergeKey).
 */
export function getChronologicalEventOrder(
  events: readonly MergedCalendarEvent[],
  range: DateHorizonRange
): MergedCalendarEvent[] {
  const rowEndKeyExclusive = addDaysToDateKey(range.rangeEndKey, 1);
  const visible: MergedCalendarEvent[] = [];
  const seenKeys = new Set<string>();

  for (const event of events) {
    if (seenKeys.has(event.mergeKey)) continue;

    if (isBannerEvent(event)) {
      const span = resolveBannerDateSpan(event, range.timeZone);
      if (!span) continue;
      if (
        compareDateKeys(span.endKeyExclusive, range.rangeStartKey) > 0 &&
        compareDateKeys(span.startKey, rowEndKeyExclusive) < 0
      ) {
        seenKeys.add(event.mergeKey);
        visible.push(event);
      }
      continue;
    }

    const bounds = parseEventBoundsMs(event);
    if (!bounds) continue;
    const effectiveEndMs = Math.max(bounds.endMs, bounds.startMs + 1);
    if (effectiveEndMs > range.rangeStartMs && bounds.startMs < range.rangeEndMs) {
      seenKeys.add(event.mergeKey);
      visible.push(event);
    }
  }

  const sortStartMs = (event: MergedCalendarEvent): number => {
    if (isBannerEvent(event)) {
      const span = resolveBannerDateSpan(event, range.timeZone);
      if (span) {
        return Math.max(zonedDayStartMs(span.startKey, range.timeZone), range.rangeStartMs);
      }
    }
    const parsed = Date.parse(event.startIso);
    return Number.isFinite(parsed) ? Math.max(parsed, range.rangeStartMs) : range.rangeStartMs;
  };

  visible.sort((a, b) => {
    const aStart = sortStartMs(a);
    const bStart = sortStartMs(b);
    if (aStart !== bStart) {
      return aStart - bStart;
    }

    const aBanner = isBannerEvent(a);
    const bBanner = isBannerEvent(b);
    if (aBanner !== bBanner) return aBanner ? -1 : 1;

    const aEnd = Date.parse(a.endIso);
    const bEnd = Date.parse(b.endIso);
    if (Number.isFinite(aEnd) && Number.isFinite(bEnd) && aEnd !== bEnd) {
      return aEnd - bEnd;
    }
    return a.mergeKey < b.mergeKey ? -1 : a.mergeKey > b.mergeKey ? 1 : 0;
  });

  return visible;
}
