import {
  buildRangesFromDrag,
  type ClipboardCopyStatus,
  copySlotsText,
  createInitialSlotsState,
  extractBusyIntervals,
  formatSlots,
  getDerivedClipboardStatus,
  getDragPreviewRawRanges,
  mergeSlotRanges,
  resolveSlotsEscapeAction,
  type SlotsAction,
  type SlotsSelectionState,
  slotsReducer,
  snapGridMinutes,
  subtractSlotRange,
  subtractSlotRanges,
  type TrimSlotsOptions,
  trimSlotsAgainstBusyIntervals,
} from "@/client/slots/formatSlots";
import {
  getTimeZoneOffsetMs,
  getTimezoneAbbreviation,
  getZonedDayBoundsMs,
  getZonedParts,
  normalizeTimeZones,
  zonedWallTimeToExactUtcMs,
} from "@/client/slots/timezones";
import type { MergedCalendarEvent, TimeSlotRange } from "@/types/calendar";

export {
  buildRangesFromDrag,
  type ClipboardCopyStatus,
  copySlotsText,
  createInitialSlotsState,
  extractBusyIntervals,
  formatSlots,
  getDerivedClipboardStatus,
  getDragPreviewRawRanges,
  mergeSlotRanges,
  resolveSlotsEscapeAction,
  type SlotsAction,
  type SlotsSelectionState,
  slotsReducer,
  snapGridMinutes,
  subtractSlotRange,
  subtractSlotRanges,
  type TrimSlotsOptions,
  trimSlotsAgainstBusyIntervals,
};

export const MOBILE_SLOT_STEP_MINUTES = 15;
export const MOBILE_TAP_POCKET_DURATION_MINUTES = 30;
export const MAX_MOBILE_TAP_START_MINUTE = 1440 - MOBILE_SLOT_STEP_MINUTES; // 1425 (23:45)

export function clampMobileSlotTapStartMinute(
  rawMinute: number,
  stepMinutes = MOBILE_SLOT_STEP_MINUTES,
): number {
  const safeStep = Math.max(1, stepMinutes);
  const maxStart = Math.max(0, 1440 - safeStep);
  const floored = Math.floor(Math.max(0, rawMinute) / safeStep) * safeStep;
  return Math.max(0, Math.min(maxStart, floored));
}

/**
 * Resolves a quick tap on a day column in Slots mode into an exact 30-elapsed-minute pocket
 * capped at the local day's midnight boundary:
 * - Rejects nonexistent Spring-Forward gap times (`ok: false, reason: "nonexistent-dst-time"`)
 *   instead of silently jumping 2:15am -> 3:00-3:30am.
 * - Adds 30 elapsed minutes (`30 * 60_000`) from the exact chosen Fall-Back instant so tapping
 *   1:45am PDT produces 30 elapsed minutes rather than 90.
 * - Clamps late-night taps to `1425` (`23:45–24:00`) so `23:55` never produces an empty range.
 */
export function buildThirtyMinuteTapSlotRange(params: {
  dateKey: string;
  rawMinute: number;
  timeZone: string;
  fallBackOccurrence: "earlier" | "later";
  stepMinutes?: number;
  durationMinutes?: number;
}):
  | { ok: true; range: TimeSlotRange; startMinute: number }
  | { ok: false; reason: "nonexistent-dst-time" | "empty-range" } {
  const stepMinutes = params.stepMinutes ?? MOBILE_SLOT_STEP_MINUTES;
  const durationMs =
    Math.max(stepMinutes, params.durationMinutes ?? MOBILE_TAP_POCKET_DURATION_MINUTES) *
    60_000;
  const startMinute = clampMobileSlotTapStartMinute(params.rawMinute, stepMinutes);

  const exactStartMs = zonedWallTimeToExactUtcMs(
    params.dateKey,
    startMinute,
    params.timeZone,
    params.fallBackOccurrence,
  );
  if (exactStartMs === null) {
    return { ok: false, reason: "nonexistent-dst-time" };
  }

  const { dayEndMs } = getZonedDayBoundsMs(params.dateKey, params.timeZone);
  const endMs = Math.min(dayEndMs, exactStartMs + durationMs);
  if (endMs <= exactStartMs) {
    return { ok: false, reason: "empty-range" };
  }

  return {
    ok: true,
    startMinute,
    range: {
      startIso: new Date(exactStartMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
    },
  };
}

export function detectFallBackDayInHorizon(
  days: readonly string[],
  primaryTimeZone: string,
): boolean {
  return days.some((d) => {
    try {
      return getZonedDayBoundsMs(d, primaryTimeZone).dayDurationMinutes > 1440;
    } catch {
      return false;
    }
  });
}

export interface SlotsSyncCoverageCheck {
  readonly verified: boolean;
  readonly reason: string | null;
}

/**
 * Verifies that every selected availability range lies inside a known, verified sync window
 * (both Standalone and Cloud modes). Unknown bounds (`null` or `end <= start`) fail closed
 * so unverified dates are never copied or shared as free availability.
 */
export function evaluateSlotsSyncCoverage(params: {
  rangesToCheck: readonly TimeSlotRange[];
  syncedWindowStartMs: number | null;
  syncedWindowEndMs: number | null;
}): SlotsSyncCoverageCheck {
  if (params.rangesToCheck.length === 0) {
    return { verified: true, reason: null };
  }
  const { syncedWindowStartMs, syncedWindowEndMs } = params;
  if (
    syncedWindowStartMs === null ||
    syncedWindowEndMs === null ||
    !Number.isFinite(syncedWindowStartMs) ||
    !Number.isFinite(syncedWindowEndMs) ||
    syncedWindowEndMs <= syncedWindowStartMs
  ) {
    return {
      verified: false,
      reason: "Calendar sync coverage is unverified — sync before copying availability.",
    };
  }

  for (const slot of params.rangesToCheck) {
    const startMs = Date.parse(slot.startIso);
    const endMs = Date.parse(slot.endIso);
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      startMs < syncedWindowStartMs ||
      endMs > syncedWindowEndMs
    ) {
      return {
        verified: false,
        reason:
          "Selected availability extends outside the synced calendar range (−90d to +400d).",
      };
    }
  }

  return { verified: true, reason: null };
}

export interface MobileDaySlotSlice {
  readonly range: TimeSlotRange;
  readonly topPx: number;
  readonly heightPx: number;
  readonly label: string;
}

function formatSliceClock(epochMs: number, timeZone: string): string {
  const parts = getZonedParts(epochMs, timeZone);
  const period = parts.hour >= 12 ? "p" : "a";
  const h12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  return `${h12}:${String(parts.minute).padStart(2, "0")}${period}`;
}

export function computeMobileDaySlotSlices(
  slots: readonly TimeSlotRange[],
  dateKey: string,
  timeZone: string,
  hourHeightPx: number,
): MobileDaySlotSlice[] {
  const { dayStartMs, dayEndMs } = getZonedDayBoundsMs(dateKey, timeZone);
  const slices: MobileDaySlotSlice[] = [];

  for (const slot of slots) {
    const startMs = Date.parse(slot.startIso);
    const endMs = Date.parse(slot.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

    const clippedStart = Math.max(startMs, dayStartMs);
    const clippedEnd = Math.min(endMs, dayEndMs);
    if (clippedEnd <= clippedStart) continue;

    const startParts = getZonedParts(clippedStart, timeZone);
    const startMin = startParts.hour * 60 + startParts.minute;
    const elapsedMin = Math.round((clippedEnd - clippedStart) / 60_000);
    const endMin =
      clippedEnd >= dayEndMs
        ? 1440
        : (() => {
            const p = getZonedParts(clippedEnd, timeZone);
            return p.hour * 60 + p.minute;
          })();
    const startOffset = getTimeZoneOffsetMs(clippedStart, timeZone);
    const endOffset = getTimeZoneOffsetMs(clippedEnd, timeZone);
    const rawSpanMin =
      endMin > startMin && startOffset === endOffset ? endMin - startMin : elapsedMin;
    const visualDurationMin = Math.max(15, Math.min(1440 - startMin, rawSpanMin));
    const label =
      startOffset !== endOffset
        ? `${formatSliceClock(clippedStart, timeZone)} ${getTimezoneAbbreviation(
            timeZone,
            clippedStart,
            "instant",
          )} – ${formatSliceClock(clippedEnd, timeZone)} ${getTimezoneAbbreviation(
            timeZone,
            clippedEnd,
            "instant",
          )}`
        : `${formatSliceClock(clippedStart, timeZone)} – ${formatSliceClock(
            clippedEnd,
            timeZone,
          )}`;

    slices.push({
      range: slot,
      topPx: (startMin / 60) * hourHeightPx,
      heightPx: Math.max(16, (visualDurationMin / 60) * hourHeightPx),
      label,
    });
  }

  return slices;
}

export function formatSlotChipLabel(slot: TimeSlotRange, primaryTimeZone: string): string {
  return formatSlots([slot], { timeZones: normalizeTimeZones([primaryTimeZone], primaryTimeZone) });
}

export function computeEffectiveAndPreviewSlots(params: {
  state: SlotsSelectionState;
  allMergedEvents: readonly MergedCalendarEvent[];
  days: readonly string[];
  primaryTimeZone: string;
  displayTimeZones: readonly string[];
  snapMinutes?: number;
  trimOptions?: TrimSlotsOptions;
  bulletPrefix?: string;
}): {
  effectiveSlots: TimeSlotRange[];
  previewSlots: TimeSlotRange[];
  formattedText: string;
  clipboardStatus: ClipboardCopyStatus;
} {
  const snapMinutes = params.snapMinutes ?? MOBILE_SLOT_STEP_MINUTES;
  const trimOptions: TrimSlotsOptions = {
    minSlotMinutes: 15,
    includeAllDayBusy: false,
    includeTentativeBusy: true,
    includeMutedBusy: true,
    ...params.trimOptions,
  };

  if (!params.state.isActive) {
    return {
      effectiveSlots: [],
      previewSlots: [],
      formattedText: "",
      clipboardStatus: "idle",
    };
  }

  const busyIntervals = extractBusyIntervals(params.allMergedEvents, trimOptions);
  const effectiveSlots = trimSlotsAgainstBusyIntervals(
    params.state.committedRanges,
    busyIntervals,
    trimOptions,
  );

  let previewSlots: TimeSlotRange[] = [];
  if (params.state.activeDrag) {
    const rawPreview = getDragPreviewRawRanges(
      params.state.activeDrag,
      params.days,
      params.primaryTimeZone,
      snapMinutes,
    );
    if (rawPreview.length > 0) {
      const combinedTrimmed = trimSlotsAgainstBusyIntervals(
        [...params.state.committedRanges, ...rawPreview],
        busyIntervals,
        trimOptions,
      );
      previewSlots = subtractSlotRanges(combinedTrimmed, effectiveSlots);
    }
  }

  const normalizedZones = normalizeTimeZones(
    params.displayTimeZones,
    params.primaryTimeZone,
  );
  const formattedText = formatSlots(effectiveSlots, {
    timeZones: normalizedZones,
    bulletPrefix: params.bulletPrefix ?? "",
  });
  const clipboardStatus = getDerivedClipboardStatus(params.state, formattedText);

  return {
    effectiveSlots,
    previewSlots,
    formattedText,
    clipboardStatus,
  };
}
