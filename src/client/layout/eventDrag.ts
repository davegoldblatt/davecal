import type { MergedCalendarEvent } from "../../types/calendar";
import {
  addDaysToDateKey,
  compareDateKeys,
  diffDateKeys,
  extractLeadingDateKey,
  getZonedParts,
  zonedDateTimeToMs,
} from "./dateGrid";
import { isBannerEvent } from "./eventLayout";
import { formatCompactTime } from "./safeLinks";
import { isWritableParticipationRole } from "../workspace/participations";

export const DRAG_ACTIVATION_THRESHOLD_PX = 5;
export const FALLBACK_ZERO_DURATION_MS = 15 * 60_000;
const DEFAULT_GHOST_MERGE_KEY = "__quick_create_ghost__";

export interface EventDragBaseline {
  eventId: string;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
}

export type EventDragStartCheckResult<
  TBaseline extends EventDragBaseline = EventDragBaseline,
> =
  | { ok: true; baseline: TBaseline }
  | { ok: false; silent?: boolean; message?: string };

export interface EventDragDropPayload<
  TBaseline extends EventDragBaseline = EventDragBaseline,
> {
  event: MergedCalendarEvent;
  baseline: TBaseline;
  nextStartIso: string;
  nextEndIso: string;
}

/**
 * Returns true once pointer movement from `(startX, startY)` reaches or exceeds `thresholdPx`.
 */
export function hasExceededDragThreshold(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  thresholdPx: number = DRAG_ACTIVATION_THRESHOLD_PX,
): boolean {
  return Math.hypot(currentX - startX, currentY - startY) >= thresholdPx;
}

/**
 * Fast render-time hint for applying `cursor-grab` styling to an `EventCard`.
 * Authoritative account/calendar/in-flight checks run when a drag crosses the movement threshold.
 */
export function canDragMergedEventCard(
  event: MergedCalendarEvent,
  ghostMergeKey: string = DEFAULT_GHOST_MERGE_KEY,
): boolean {
  if (event.mergeKey === ghostMergeKey) {
    return false;
  }
  return event.participations.some(
    (p) => isWritableParticipationRole(p.accessRole) && !p.eventId.startsWith("optimistic-"),
  );
}

/**
 * Checks whether a chosen raw record's timing agrees with the rendered card's TimeGrid drag surface
 * (timed 24-hour column vs sticky all-day/multi-day banner strip).
 */
export function doesTimingMatchTimeGridSurface(
  timing: Pick<MergedCalendarEvent, "startIso" | "endIso" | "isAllDay">,
  expectedSurface: "timed" | "banner",
): boolean {
  const recordIsBanner = isBannerEvent(timing as MergedCalendarEvent);
  return expectedSurface === "banner" ? recordIsBanner : !recordIsBanner;
}

export interface TimedEventGrabContext {
  event: MergedCalendarEvent;
  origStartMs: number;
  origEndMs: number;
  durationMs: number;
  startDateKey: string;
  startMinuteOfDay: number;
  disambiguate: "earlier" | "later";
  grabDateKey: string;
  grabPointerMinute: number;
  grabDayDelta: number;
  grabOffsetMinutes: number;
}

export interface ComputeTimedEventGrabInput {
  /** Event whose `startIso` / `endIso` / `isAllDay` reflect the chosen writable target record. */
  event: MergedCalendarEvent;
  grabDateKey: string;
  grabPointerMinute: number;
  timeZone: string;
}

/**
 * Captures the pointer's exact grab offset relative to the chosen record's true start time,
 * ignoring `MIN_VISUAL_MINUTES` card expansion and tracking cross-midnight continuation slices.
 */
export function computeTimedEventGrabContext(
  input: ComputeTimedEventGrabInput,
): TimedEventGrabContext | null {
  const origStartMs = Date.parse(input.event.startIso);
  const origEndMs = Date.parse(input.event.endIso);
  if (!Number.isFinite(origStartMs) || !Number.isFinite(origEndMs)) {
    return null;
  }

  const durationMs =
    origEndMs > origStartMs ? origEndMs - origStartMs : FALLBACK_ZERO_DURATION_MS;
  const startParts = getZonedParts(origStartMs, input.timeZone);
  const earlierCandidateMs = zonedDateTimeToMs(
    startParts.dateKey,
    startParts.minuteOfDay,
    input.timeZone,
    "earlier",
  );
  const disambiguate: "earlier" | "later" =
    Math.abs(origStartMs - earlierCandidateMs) > 1000 ? "later" : "earlier";

  const grabDayDelta = diffDateKeys(startParts.dateKey, input.grabDateKey);
  const grabOffsetMinutes =
    grabDayDelta * 1440 + input.grabPointerMinute - startParts.minuteOfDay;

  return {
    event: input.event,
    origStartMs,
    origEndMs,
    durationMs,
    startDateKey: startParts.dateKey,
    startMinuteOfDay: startParts.minuteOfDay,
    disambiguate,
    grabDateKey: input.grabDateKey,
    grabPointerMinute: input.grabPointerMinute,
    grabDayDelta,
    grabOffsetMinutes,
  };
}

export interface TimedEventDropResolution {
  nextStartIso: string;
  nextEndIso: string;
  changed: boolean;
  previewEvent: MergedCalendarEvent;
  timeRangeLabel: string;
  targetDateKey: string;
}

export interface VisibleTimelineMinuteRange {
  minVisibleMinute: number;
  maxVisibleMinute: number;
}

export interface ResolveTimedEventDropInput {
  grab: TimedEventGrabContext;
  hoverDateKey: string;
  hoverPointerMinute: number;
  slotStepMinutes: number;
  timeZone: string;
  visibleMinuteRange?: VisibleTimelineMinuteRange;
}

/**
 * Resolves a timed TimeGrid drag coordinate into snapped UTC `startIso` and `endIso` timestamps:
 * - Preserves exact elapsed `durationMs` across Spring-Forward and Fall-Back DST transitions.
 * - Keeps unaligned and zero-duration events completely unchanged when returned to their starting slot.
 * - Clamps start-day grabs (`grabDayDelta === 0`) to `[00:00, 23:45]` on `hoverDateKey` while
 *   allowing post-midnight continuation grabs (`grabDayDelta > 0`) to carry negative minutes
 *   backward across calendar dates cleanly.
 * - Applies `visibleMinuteRange` AFTER subtracting `grabOffsetMinutes` and snapping so large grab
 *   offsets never push the resolved destination behind the sticky header or below the viewport.
 */
export function resolveTimedEventDrop(
  input: ResolveTimedEventDropInput,
): TimedEventDropResolution {
  const step = Math.max(1, Math.trunc(input.slotStepMinutes) || 15);
  const { grab, hoverDateKey, hoverPointerMinute, timeZone, visibleMinuteRange } = input;
  const durationMinutes = grab.durationMs / 60_000;

  const sameGrabColumn = hoverDateKey === grab.grabDateKey;
  const pointerDeltaSteps = Math.round((hoverPointerMinute - grab.grabPointerMinute) / step);

  if (sameGrabColumn && pointerDeltaSteps === 0) {
    const origSliceStartOnGrabDay =
      grab.grabDayDelta > 0 ? 0 : grab.startMinuteOfDay;
    const origSliceEndOnGrabDay =
      grab.grabDayDelta > 0
        ? Math.max(step, grab.startMinuteOfDay + durationMinutes - grab.grabDayDelta * 1440)
        : Math.min(1440, grab.startMinuteOfDay + Math.max(step, durationMinutes));
    const isOriginalStillVisible =
      !visibleMinuteRange ||
      (origSliceEndOnGrabDay > visibleMinuteRange.minVisibleMinute + 1e-6 &&
        origSliceStartOnGrabDay < visibleMinuteRange.maxVisibleMinute - 1e-6);

    if (isOriginalStillVisible) {
      const displayEndMs =
        grab.origEndMs > grab.origStartMs ? grab.origEndMs : grab.origStartMs;
      return {
        nextStartIso: grab.event.startIso,
        nextEndIso: grab.event.endIso,
        changed: false,
        previewEvent: grab.event,
        timeRangeLabel: `${formatCompactTime(grab.origStartMs, timeZone)} – ${formatCompactTime(
          displayEndMs,
          timeZone,
        )}`,
        targetDateKey: grab.startDateKey,
      };
    }
  }

  const rawStartMinute = hoverPointerMinute - grab.grabOffsetMinutes;
  const snappedMinute = Math.round(rawStartMinute / step) * step;

  const minAllowedMinute = grab.grabDayDelta > 0 ? -grab.grabDayDelta * 1440 : 0;
  const maxAllowedMinute = 1440 - step;
  let effectiveMinute = Math.max(
    minAllowedMinute,
    Math.min(maxAllowedMinute, snappedMinute),
  );

  if (visibleMinuteRange) {
    const clampedMinVisible = Math.max(
      0,
      Math.min(1440 - step, visibleMinuteRange.minVisibleMinute),
    );
    const clampedMaxVisible = Math.max(
      clampedMinVisible,
      Math.min(1440, visibleMinuteRange.maxVisibleMinute),
    );
    const minVisibleStart = Math.min(
      1440 - step,
      Math.ceil((clampedMinVisible - 1e-6) / step) * step,
    );
    const maxVisibleStart = Math.max(
      minVisibleStart,
      Math.min(
        1440 - step,
        Math.floor((clampedMaxVisible - step + 1e-6) / step) * step,
      ),
    );

    const carriesOntoTopOfHoveredDay =
      effectiveMinute < 0 &&
      minVisibleStart === 0 &&
      effectiveMinute + durationMinutes > 0;

    if (!carriesOntoTopOfHoveredDay) {
      effectiveMinute = Math.max(
        minVisibleStart,
        Math.min(maxVisibleStart, effectiveMinute),
      );
    }
  }

  const nextStartMs = zonedDateTimeToMs(
    hoverDateKey,
    effectiveMinute,
    timeZone,
    grab.disambiguate,
  );
  if (nextStartMs === grab.origStartMs) {
    const displayEndMs =
      grab.origEndMs > grab.origStartMs ? grab.origEndMs : grab.origStartMs;
    return {
      nextStartIso: grab.event.startIso,
      nextEndIso: grab.event.endIso,
      changed: false,
      previewEvent: grab.event,
      timeRangeLabel: `${formatCompactTime(grab.origStartMs, timeZone)} – ${formatCompactTime(
        displayEndMs,
        timeZone,
      )}`,
      targetDateKey: grab.startDateKey,
    };
  }
  const nextEndMs = nextStartMs + grab.durationMs;
  const nextStartIso = new Date(nextStartMs).toISOString();
  const nextEndIso = new Date(nextEndMs).toISOString();
  const changed =
    nextStartIso !== grab.event.startIso || nextEndIso !== grab.event.endIso;
  const previewEvent: MergedCalendarEvent = changed
    ? { ...grab.event, startIso: nextStartIso, endIso: nextEndIso }
    : grab.event;
  const resolvedStartParts = getZonedParts(nextStartMs, timeZone);

  return {
    nextStartIso,
    nextEndIso,
    changed,
    previewEvent,
    timeRangeLabel: `${formatCompactTime(nextStartMs, timeZone)} – ${formatCompactTime(
      nextEndMs,
      timeZone,
    )}`,
    targetDateKey: resolvedStartParts.dateKey,
  };
}

export interface DayShiftEventDropResolution {
  nextStartIso: string;
  nextEndIso: string;
  changed: boolean;
  deltaDays: number;
  previewEvent: MergedCalendarEvent;
  targetStartDateKey: string;
  targetEndDateKeyExclusive: string;
  previewLabel: string;
}

export interface ResolveDayShiftEventDropInput {
  /** Event whose `startIso` / `endIso` / `isAllDay` reflect the chosen writable target record. */
  event: MergedCalendarEvent;
  grabDateKey: string;
  hoverDateKey: string;
  timeZone: string;
}

function resolveTimedSpanDateKeys(
  startMs: number,
  endMs: number,
  timeZone: string,
): { startKey: string; endKeyExclusive: string } {
  const startKey = getZonedParts(startMs, timeZone).dateKey;
  const inclusiveEndMs = Math.max(startMs, endMs - 1);
  const inclusiveEndKey = getZonedParts(inclusiveEndMs, timeZone).dateKey;
  return {
    startKey,
    endKeyExclusive: addDaysToDateKey(inclusiveEndKey, 1),
  };
}

/**
 * Resolves a whole-day horizontal/cell shift for TimeGrid all-day & multi-day banners
 * and MonthGrid banners & timed month-chips:
 * - True all-day events shift calendar date keys equally in pure date math.
 * - Timed events (`month-chip` and `>=24h` banners) shift start calendar date by `deltaDays`
 *   preserving local wall-clock time in `timeZone`, and preserve exact elapsed `durationMs`
 *   so `>=24h` banners never drop below 24 elapsed hours across 23h Spring-Forward transitions.
 */
export function resolveDayShiftEventDrop(
  input: ResolveDayShiftEventDropInput,
): DayShiftEventDropResolution | null {
  const { event, grabDateKey, hoverDateKey, timeZone } = input;
  const deltaDays = diffDateKeys(grabDateKey, hoverDateKey);

  if (event.isAllDay) {
    const startKey = extractLeadingDateKey(event.startIso);
    if (!startKey) return null;
    const rawEndKey = extractLeadingDateKey(event.endIso);
    const endKeyExclusive =
      rawEndKey && compareDateKeys(rawEndKey, startKey) > 0
        ? rawEndKey
        : addDaysToDateKey(startKey, 1);

    if (deltaDays === 0) {
      return {
        nextStartIso: event.startIso,
        nextEndIso: event.endIso,
        changed: false,
        deltaDays: 0,
        previewEvent: event,
        targetStartDateKey: startKey,
        targetEndDateKeyExclusive: endKeyExclusive,
        previewLabel: startKey,
      };
    }

    const nextStartKey = addDaysToDateKey(startKey, deltaDays);
    const nextEndKeyExclusive = addDaysToDateKey(endKeyExclusive, deltaDays);
    const changed =
      nextStartKey !== event.startIso || nextEndKeyExclusive !== event.endIso;
    const previewEvent: MergedCalendarEvent = changed
      ? { ...event, startIso: nextStartKey, endIso: nextEndKeyExclusive }
      : event;
    const inclusiveEndKey = addDaysToDateKey(nextEndKeyExclusive, -1);
    const previewLabel =
      inclusiveEndKey > nextStartKey
        ? `${nextStartKey} → ${inclusiveEndKey}`
        : nextStartKey;

    return {
      nextStartIso: nextStartKey,
      nextEndIso: nextEndKeyExclusive,
      changed,
      deltaDays,
      previewEvent,
      targetStartDateKey: nextStartKey,
      targetEndDateKeyExclusive: nextEndKeyExclusive,
      previewLabel,
    };
  }

  const origStartMs = Date.parse(event.startIso);
  const origEndMs = Date.parse(event.endIso);
  if (!Number.isFinite(origStartMs) || !Number.isFinite(origEndMs)) {
    return null;
  }
  const durationMs =
    origEndMs > origStartMs ? origEndMs - origStartMs : FALLBACK_ZERO_DURATION_MS;

  if (deltaDays === 0) {
    const span = resolveTimedSpanDateKeys(origStartMs, Math.max(origStartMs, origEndMs), timeZone);
    return {
      nextStartIso: event.startIso,
      nextEndIso: event.endIso,
      changed: false,
      deltaDays: 0,
      previewEvent: event,
      targetStartDateKey: span.startKey,
      targetEndDateKeyExclusive: span.endKeyExclusive,
      previewLabel: `${span.startKey} · ${formatCompactTime(origStartMs, timeZone)}`,
    };
  }

  const origParts = getZonedParts(origStartMs, timeZone);
  const earlierCandidateMs = zonedDateTimeToMs(
    origParts.dateKey,
    origParts.minuteOfDay,
    timeZone,
    "earlier",
  );
  const disambiguate: "earlier" | "later" =
    Math.abs(origStartMs - earlierCandidateMs) > 1000 ? "later" : "earlier";

  const targetDateKey = addDaysToDateKey(origParts.dateKey, deltaDays);
  const nextStartMs = zonedDateTimeToMs(
    targetDateKey,
    origParts.minuteOfDay,
    timeZone,
    disambiguate,
  );
  if (nextStartMs === origStartMs) {
    const span = resolveTimedSpanDateKeys(origStartMs, Math.max(origStartMs, origEndMs), timeZone);
    return {
      nextStartIso: event.startIso,
      nextEndIso: event.endIso,
      changed: false,
      deltaDays: 0,
      previewEvent: event,
      targetStartDateKey: span.startKey,
      targetEndDateKeyExclusive: span.endKeyExclusive,
      previewLabel: `${span.startKey} · ${formatCompactTime(origStartMs, timeZone)}`,
    };
  }
  const nextEndMs = nextStartMs + durationMs;
  const nextStartIso = new Date(nextStartMs).toISOString();
  const nextEndIso = new Date(nextEndMs).toISOString();
  const changed = nextStartIso !== event.startIso || nextEndIso !== event.endIso;
  const previewEvent: MergedCalendarEvent = changed
    ? { ...event, startIso: nextStartIso, endIso: nextEndIso }
    : event;
  const span = resolveTimedSpanDateKeys(nextStartMs, nextEndMs, timeZone);

  return {
    nextStartIso,
    nextEndIso,
    changed,
    deltaDays,
    previewEvent,
    targetStartDateKey: span.startKey,
    targetEndDateKeyExclusive: span.endKeyExclusive,
    previewLabel: `${span.startKey} · ${formatCompactTime(nextStartMs, timeZone)}`,
  };
}

/**
 * Clamps a pointer `clientY` to the unobscured timeline viewport below the sticky header
 * and above the bottom scroll edge, preventing blind drops onto hours hidden under the header.
 */
export function clampPointerYToVisibleTimeline(params: {
  clientY: number;
  scrollRectTop: number;
  scrollRectBottom: number;
  stickyHeaderHeightPx: number;
}): number {
  const visibleTop = params.scrollRectTop + Math.max(0, params.stickyHeaderHeightPx);
  const visibleBottom = Math.max(visibleTop, params.scrollRectBottom - 1);
  return Math.max(visibleTop, Math.min(visibleBottom, params.clientY));
}

export interface TrailingClickShield {
  /** Arm click/dblclick suppression for `pointerId` from threshold activation until post-release. */
  armForPointer: (pointerId: number) => void;
  /** Notify that `pointerId` finished (`pointerup` / `pointercancel`), starting the post-release guard window. */
  markPointerReleased: (pointerId: number) => void;
  /** Remove all listeners immediately on unmount. */
  dispose: () => void;
  /** Test helper returning whether clicks are currently blocked. */
  isBlockingClicks: () => boolean;
}

export interface TrailingClickShieldListenerOptions {
  capture?: boolean;
  once?: boolean;
  passive?: boolean;
}

interface TrailingClickShieldEventLike {
  readonly type: string;
  readonly detail?: unknown;
  readonly pointerType?: unknown;
  readonly pointerId?: number;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

export interface TrailingClickShieldTarget<TTimer = number> {
  addEventListener: (
    type: string,
    listener: (ev: any) => void,
    options?: boolean | TrailingClickShieldListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: (ev: any) => void,
    options?: boolean | TrailingClickShieldListenerOptions,
  ) => void;
  setTimeout: (fn: () => void, ms: number) => TTimer;
  clearTimeout: (id: TTimer) => void;
}

function resolveDefaultClickShieldHost<TTimer>(): TrailingClickShieldTarget<TTimer> | null {
  const candidate = (globalThis as unknown as { window?: unknown }).window as
    | Partial<TrailingClickShieldTarget<TTimer>>
    | undefined;
  if (
    candidate &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function" &&
    typeof candidate.setTimeout === "function" &&
    typeof candidate.clearTimeout === "function"
  ) {
    return candidate as TrailingClickShieldTarget<TTimer>;
  }
  return null;
}

/**
 * Pointer-lifecycle capture-phase `click` and `dblclick` shield:
 * - Stays armed for the entire duration a dragged/rejected/cancelled pointer remains held down
 *   (even if held for multiple seconds after rejection or `Escape`).
 * - Starts the post-release expiration window (`postReleaseWindowMs`) ONLY after the matching
 *   `pointerup` / `pointercancel` arrives, blocking both `click` and `dblclick`.
 * - Clears immediately on the next genuine `pointerdown` so fast follow-up clicks work seamlessly.
 */
export function createTrailingClickShield<TTimer = number>(
  target?: TrailingClickShieldTarget<TTimer> | null,
  postReleaseWindowMs = 450,
): TrailingClickShield {
  const host: TrailingClickShieldTarget<TTimer> | null =
    target !== undefined ? target : resolveDefaultClickShieldHost<TTimer>();

  let activePointerId: number | null = null;
  let postReleaseBlocking = false;
  let timerId: TTimer | null = null;
  let listenersAttached = false;

  const clearTimer = () => {
    if (timerId !== null && host) {
      host.clearTimeout(timerId);
      timerId = null;
    }
  };

  const resetAll = () => {
    clearTimer();
    activePointerId = null;
    postReleaseBlocking = false;
    detachListeners();
  };

  const startPostReleaseWindow = () => {
    activePointerId = null;
    postReleaseBlocking = true;
    clearTimer();
    if (host) {
      timerId = host.setTimeout(() => {
        timerId = null;
        postReleaseBlocking = false;
        detachListeners();
      }, postReleaseWindowMs);
    }
  };

  const isKeyboardSynthesizedClick = (ev: TrailingClickShieldEventLike): boolean => {
    if (ev.type !== "click") return false;
    if (typeof ev.detail !== "number" || ev.detail !== 0) {
      return false;
    }
    return !ev.pointerType;
  };

  const onCaptureClickOrDblClick = (ev: TrailingClickShieldEventLike) => {
    if (activePointerId !== null || postReleaseBlocking) {
      // Never block legitimate keyboard Enter/Space button activations after pointer release or window blur.
      if (isKeyboardSynthesizedClick(ev)) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") {
        ev.stopImmediatePropagation();
      }
    }
  };

  const onCapturePointerUpOrCancel = (ev: TrailingClickShieldEventLike) => {
    const pid = ev.pointerId;
    if (activePointerId !== null && (pid === undefined || pid === activePointerId)) {
      startPostReleaseWindow();
    }
  };

  const onWindowBlur = () => {
    if (activePointerId !== null) {
      startPostReleaseWindow();
    }
  };

  const onCapturePointerDown = (ev: TrailingClickShieldEventLike) => {
    const pid = ev.pointerId;
    // A fresh press after release (or a new press by the same mouse pointerId after an off-window blur)
    // immediately clears the previous shield so the new tap works normally.
    if (activePointerId === null && postReleaseBlocking) {
      resetAll();
      return;
    }
    if (activePointerId !== null && (pid === undefined || pid === activePointerId)) {
      resetAll();
    }
  };

  function attachListeners() {
    if (!host || listenersAttached) return;
    listenersAttached = true;
    host.addEventListener("click", onCaptureClickOrDblClick, true);
    host.addEventListener("dblclick", onCaptureClickOrDblClick, true);
    host.addEventListener("pointerup", onCapturePointerUpOrCancel, true);
    host.addEventListener("pointercancel", onCapturePointerUpOrCancel, true);
    host.addEventListener("pointerdown", onCapturePointerDown, true);
    host.addEventListener("blur", onWindowBlur);
  }

  function detachListeners() {
    if (!host || !listenersAttached) return;
    listenersAttached = false;
    host.removeEventListener("click", onCaptureClickOrDblClick, true);
    host.removeEventListener("dblclick", onCaptureClickOrDblClick, true);
    host.removeEventListener("pointerup", onCapturePointerUpOrCancel, true);
    host.removeEventListener("pointercancel", onCapturePointerUpOrCancel, true);
    host.removeEventListener("pointerdown", onCapturePointerDown, true);
    host.removeEventListener("blur", onWindowBlur);
  }

  return {
    armForPointer(pointerId: number) {
      clearTimer();
      postReleaseBlocking = false;
      activePointerId = pointerId;
      attachListeners();
    },
    markPointerReleased(pointerId: number) {
      if (activePointerId === pointerId) {
        startPostReleaseWindow();
      }
    },
    dispose() {
      resetAll();
    },
    isBlockingClicks() {
      return activePointerId !== null || postReleaseBlocking;
    },
  };
}
