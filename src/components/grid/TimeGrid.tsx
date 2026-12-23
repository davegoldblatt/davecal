"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  ALL_DAY_COLLAPSE_THRESHOLD,
  type CalendarDayColumn,
  DEFAULT_HOUR_HEIGHT_PX,
  type DateHorizonRange,
  type EventDragBaseline,
  type EventDragDropPayload,
  type EventDragStartCheckResult,
  type TimedEventGrabContext,
  type TrailingClickShield,
  type VisibleTimelineMinuteRange,
  addMinutesToIso,
  canDragMergedEventCard,
  clampPointerYToVisibleTimeline,
  computeAllDayBannerLayout,
  computeDayScheduleSemantics,
  computeTimedEventGrabContext,
  computeTimedEventLayout,
  createTrailingClickShield,
  formatCompactTime,
  getTimeZoneShortName,
  gridSlotToIso,
  hasExceededDragThreshold,
  hexToRgba,
  isoToWallClockMinutes,
  normalizeHexColor,
  resolveDayShiftEventDrop,
  resolveTimedEventDrop,
} from "../../client/layout";
import {
  BASELINE_VARIANT,
  resolveAccountChord,
  type HourBandSpec,
  type VariantSpec,
} from "../../client/theme/variants";
import { EventCard, formatVariantEventTime } from "./EventCard";

export interface TimeGridProps {
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
  rawEventsForSemantics?: readonly MergedCalendarEvent[];
  variantSpec?: VariantSpec;
  accountColorById?: ReadonlyMap<string, string>;
  hourHeightPx?: number;
  secondaryTimeZones?: readonly string[];
  timezoneGutterSlot?: React.ReactNode;
  timezoneGutterHeaderSlot?: React.ReactNode;
  nowIso?: string;
  selectedEventKey?: string | null;
  focusedEventKey?: string | null;
  onSelectEvent?: (event: MergedCalendarEvent, anchorEl: HTMLElement) => void;
  onEventDoubleClick?: (event: MergedCalendarEvent, anchorEl: HTMLElement) => void;
  onEventPointerDown?: (
    event: MergedCalendarEvent,
    e: React.PointerEvent<HTMLButtonElement>
  ) => void;
  canStartEventDrag?: (
    event: MergedCalendarEvent,
    timeGridSurface?: "timed" | "banner"
  ) => EventDragStartCheckResult<EventDragBaseline>;
  onEventDragRejected?: (message: string) => void;
  onEventDragActiveChange?: (active: boolean) => void;
  onEventDrop?: (payload: EventDragDropPayload<EventDragBaseline>) => void;
  registerCancelEventDrag?: (cancelFn: (() => void) | null) => void;
  onSlotClick?: (slot: TimeSlotRange) => void;
  onSlotRangeSelect?: (slot: TimeSlotRange) => void;
  interactionMode?: "default" | "slots" | "disabled";
  slotStepMinutes?: number;
  defaultSlotDurationMinutes?: number;
  allDayExpanded?: boolean;
  onToggleAllDayExpanded?: (expanded: boolean) => void;
  renderDayOverlay?: (day: CalendarDayColumn, hourHeightPx: number) => React.ReactNode;
  scrollToHour?: number;
  scrollCurrentTimeRequest?: ScrollCurrentTimeRequest;
}

export const DEFAULT_FALLBACK_SCROLL_HOUR = 8;
export const CURRENT_TIME_VIEWPORT_ANCHOR_RATIO = 0.38;

export interface ScrollCurrentTimeRequest {
  seq: number;
  mode: "center" | "if-out-of-view";
}

export interface TimeGridScrollMetrics {
  currentTimeTopPx: number;
  hourHeightPx: number;
  totalGridHeightPx: number;
  clientHeightPx: number;
  stickyHeaderHeightPx: number;
  anchorRatio?: number;
}

export interface CurrentTimeVisibilityInput {
  currentTimeTopPx: number;
  scrollTopPx: number;
  hourHeightPx: number;
  totalGridHeightPx: number;
  clientHeightPx: number;
  stickyHeaderHeightPx: number;
  edgePaddingPx?: number;
}

export function resolveCurrentTimeTopPx(
  range: Pick<DateHorizonRange, "days" | "timeZone">,
  nowMs: number,
  hourHeightPx: number
): { todayColIndex: number; currentTimeTopPx: number | null } {
  if (!Number.isFinite(nowMs)) {
    return { todayColIndex: -1, currentTimeTopPx: null };
  }
  const todayColIndex = range.days.findIndex(
    (day) => nowMs >= day.dayStartMs && nowMs < day.nextDayStartMs
  );
  if (todayColIndex === -1) {
    return { todayColIndex: -1, currentTimeTopPx: null };
  }
  const minutes = isoToWallClockMinutes(nowMs, range.timeZone);
  return {
    todayColIndex,
    currentTimeTopPx: (minutes / 60) * hourHeightPx,
  };
}

export function computeCurrentTimeScrollTop(metrics: TimeGridScrollMetrics): number {
  const safeHeaderPx = Math.max(
    0,
    Number.isFinite(metrics.stickyHeaderHeightPx) ? metrics.stickyHeaderHeightPx : 0
  );
  const safeClientHeightPx = Math.max(
    0,
    Number.isFinite(metrics.clientHeightPx) ? metrics.clientHeightPx : 0
  );
  const visibleBodyHeightPx = Math.max(0, safeClientHeightPx - safeHeaderPx);
  if (visibleBodyHeightPx <= 0) {
    return Math.max(
      0,
      Math.min(
        metrics.totalGridHeightPx,
        Math.round(metrics.currentTimeTopPx - 2 * metrics.hourHeightPx)
      )
    );
  }

  const anchorRatio = metrics.anchorRatio ?? CURRENT_TIME_VIEWPORT_ANCHOR_RATIO;
  const maxScrollTop = Math.max(0, metrics.totalGridHeightPx - visibleBodyHeightPx);
  const desiredOffsetBelowHeader = visibleBodyHeightPx * anchorRatio;
  const rawScrollTop = metrics.currentTimeTopPx - desiredOffsetBelowHeader;
  return Math.max(0, Math.min(maxScrollTop, Math.round(rawScrollTop)));
}

export function isCurrentTimeLineInView(input: CurrentTimeVisibilityInput): boolean {
  const safeHeaderPx = Math.max(
    0,
    Number.isFinite(input.stickyHeaderHeightPx) ? input.stickyHeaderHeightPx : 0
  );
  const safeClientHeightPx = Math.max(
    0,
    Number.isFinite(input.clientHeightPx) ? input.clientHeightPx : 0
  );
  const visibleBodyHeightPx = safeClientHeightPx - safeHeaderPx;
  if (visibleBodyHeightPx <= 0) {
    return false;
  }

  const maxScrollTop = Math.max(0, input.totalGridHeightPx - visibleBodyHeightPx);
  const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, input.scrollTopPx));
  const offsetBelowHeader = input.currentTimeTopPx - clampedScrollTop;
  const padding =
    input.edgePaddingPx ??
    Math.min(input.hourHeightPx * 0.75, visibleBodyHeightPx * 0.2);

  const minVisibleOffset = clampedScrollTop <= 1 ? 0 : padding;
  const maxVisibleOffset =
    clampedScrollTop >= maxScrollTop - 1
      ? visibleBodyHeightPx
      : visibleBodyHeightPx - padding;

  return offsetBelowHeader >= minVisibleOffset && offsetBelowHeader <= maxVisibleOffset;
}

function measureStickyHeaderHeightPx(
  scrollEl: HTMLElement,
  columnsEl: HTMLElement | null,
  fallbackHeaderPx: number
): number {
  if (
    columnsEl &&
    typeof scrollEl.getBoundingClientRect === "function" &&
    typeof columnsEl.getBoundingClientRect === "function"
  ) {
    const scrollRect = scrollEl.getBoundingClientRect();
    const columnsRect = columnsEl.getBoundingClientRect();
    if (scrollRect.height > 0 || columnsRect.height > 0) {
      const measured = columnsRect.top - scrollRect.top + scrollEl.scrollTop;
      if (Number.isFinite(measured) && measured >= 0) {
        return measured;
      }
    }
  }
  return Math.max(0, fallbackHeaderPx);
}

interface ActiveSlotDrag {
  pointerId: number;
  dayIndex: number;
  dateKey: string;
  anchorMinute: number;
  currentMinute: number;
  moved: boolean;
}

type PendingTimeGridEventGesture = {
  engaged: false;
  kind: "timed" | "banner";
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  event: MergedCalendarEvent;
  initialDateKey: string;
  initialPointerMinute: number;
  trackIndex: number;
};

type EngagedTimeGridEventGesture =
  | {
      engaged: true;
      kind: "timed";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      lastClientX: number;
      lastClientY: number;
      event: MergedCalendarEvent;
      baseline: EventDragBaseline;
      grab: TimedEventGrabContext;
    }
  | {
      engaged: true;
      kind: "banner";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      lastClientX: number;
      lastClientY: number;
      event: MergedCalendarEvent;
      baseline: EventDragBaseline;
      timingEvent: MergedCalendarEvent;
      grabDateKey: string;
      trackIndex: number;
    };

type ActiveTimeGridEventGesture =
  | PendingTimeGridEventGesture
  | EngagedTimeGridEventGesture;

type TimeGridEventDragPreview =
  | {
      kind: "timed";
      sourceMergeKey: string;
      hoverDateKey: string;
      previewEvent: MergedCalendarEvent;
      timeRangeLabel: string;
    }
  | {
      kind: "banner";
      sourceMergeKey: string;
      trackIndex: number;
      previewEvent: MergedCalendarEvent;
      previewLabel: string;
      targetStartDateKey: string;
      targetEndDateKeyExclusive: string;
    };

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const BANNER_ROW_HEIGHT_PX = 26;
const AUTO_SCROLL_EDGE_PX = 44;
const AUTO_SCROLL_MAX_STEP_PX = 14;
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function formatHourLabel(hour: number, use24Hour = false): string {
  if (hour === 0) return "";
  if (use24Hour) {
    return `${String(hour).padStart(2, "0")}:00`;
  }
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return "12 PM";
  return `${hour - 12} PM`;
}

function formatDurationBadge(minutes: number): string {
  const rounded = Math.round(minutes);
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m open`;
  if (h > 0) return `${h}h open`;
  return `${m}m open`;
}

function findHourBand(
  hourBands: readonly HourBandSpec[] | undefined,
  hour: number
): HourBandSpec | null {
  if (!hourBands) return null;
  for (const hb of hourBands) {
    if (hour >= hb.startHour && hour < hb.endHour) return hb;
  }
  return null;
}

function snapMinute(rawMinute: number, stepMinutes: number): number {
  const clamped = Math.max(0, Math.min(1440 - stepMinutes, rawMinute));
  return Math.floor(clamped / stepMinutes) * stepMinutes;
}

export interface TimeGridGestureInput {
  dateKey: string;
  timeZone: string;
  anchorMinute: number;
  releaseMinute: number;
  moved: boolean;
  slotStepMinutes: number;
  defaultSlotDurationMinutes: number;
}

export function resolveTimeGridGesture(
  input: TimeGridGestureInput
): { kind: "range" | "click"; slot: TimeSlotRange } {
  const isRange = input.moved || input.releaseMinute !== input.anchorMinute;
  if (isRange) {
    const startMin = Math.min(input.anchorMinute, input.releaseMinute);
    const endMinExclusive =
      Math.max(input.anchorMinute, input.releaseMinute) + input.slotStepMinutes;
    const startIso = gridSlotToIso(input.dateKey, startMin, input.timeZone);
    let endIso = gridSlotToIso(input.dateKey, endMinExclusive, input.timeZone);
    if (Date.parse(endIso) <= Date.parse(startIso)) {
      endIso = addMinutesToIso(startIso, input.slotStepMinutes);
    }
    return { kind: "range", slot: { startIso, endIso } };
  }

  const startIso = gridSlotToIso(input.dateKey, input.anchorMinute, input.timeZone);
  const endIso = addMinutesToIso(startIso, input.defaultSlotDurationMinutes);
  return { kind: "click", slot: { startIso, endIso } };
}

/**
 * High-density Vimcal-inspired 24-hour time grid for Day, N-Day (2-7), and Week views.
 * Consumes `--dc-*` CSS custom properties for zero-FOUC first paint and suppresses live
 * wall-clock timestamps during SSR unless `nowIso` is explicitly supplied.
 */
export function TimeGrid({
  range,
  events,
  rawEventsForSemantics,
  variantSpec,
  accountColorById,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  secondaryTimeZones = [],
  timezoneGutterSlot,
  timezoneGutterHeaderSlot,
  nowIso,
  selectedEventKey,
  focusedEventKey,
  onSelectEvent,
  onEventDoubleClick,
  onEventPointerDown,
  canStartEventDrag,
  onEventDragRejected,
  onEventDragActiveChange,
  onEventDrop,
  registerCancelEventDrag,
  onSlotClick,
  onSlotRangeSelect,
  interactionMode = "default",
  slotStepMinutes = 15,
  defaultSlotDurationMinutes = 30,
  allDayExpanded: controlledAllDayExpanded,
  onToggleAllDayExpanded,
  renderDayOverlay,
  scrollToHour,
  scrollCurrentTimeRequest,
}: TimeGridProps) {
  const spec = variantSpec ?? BASELINE_VARIANT;
  const isClassic = spec.renderMode === "classic-translucent";

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const columnsWrapperRef = useRef<HTMLDivElement>(null);
  const allDayStripRef = useRef<HTMLDivElement>(null);
  const hasAutoScrolledToNowRef = useRef<boolean>(false);
  const hasAppliedFallbackScrollRef = useRef<boolean>(false);
  const hadNonZeroViewportRef = useRef<boolean>(false);
  const userHasManuallyScrolledRef = useRef<boolean>(false);
  const wasCurrentTimeInViewRef = useRef<boolean>(false);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);
  const lastHandledRequestSeqRef = useRef<number>(0);

  const eventGestureRef = useRef<ActiveTimeGridEventGesture | null>(null);
  const isDraggingEventRef = useRef<boolean>(false);
  const trailingClickShieldRef = useRef<TrailingClickShield | null>(null);
  const detachWindowDragListenersRef = useRef<(() => void) | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollVelocityRef = useRef<number>(0);
  const savedBodyDragStyleRef = useRef<{ cursor: string; userSelect: string } | null>(
    null
  );
  const refreshEngagedPreviewRef = useRef<() => void>(() => {});
  const cancelEventDragRef = useRef<() => void>(() => {});

  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const [isClientMounted, setIsClientMounted] = useState<boolean>(false);
  const [liveNowMs, setLiveNowMs] = useState<number>(() =>
    nowIso ? Date.parse(nowIso) : Number.NaN
  );
  const [activeDrag, setActiveDrag] = useState<ActiveSlotDrag | null>(null);
  const [eventDragPreview, setEventDragPreview] =
    useState<TimeGridEventDragPreview | null>(null);

  const isEventDragging = eventDragPreview !== null;
  const eventDragEnabled = Boolean(
    interactionMode === "default" && canStartEventDrag && onEventDrop
  );

  const isAllDayExpanded = controlledAllDayExpanded ?? uncontrolledExpanded;
  const totalGridHeightPx = 24 * hourHeightPx;
  const effectiveNowMs = nowIso
    ? Date.parse(nowIso)
    : isClientMounted
      ? liveNowMs
      : Number.NaN;

  useEffect(() => {
    setIsClientMounted(true);
    if (nowIso) return;
    setLiveNowMs(Date.now());
    const timer = setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [nowIso]);

  const applyProgrammaticScroll = (el: HTMLDivElement, targetTop: number) => {
    const roundedTop = Math.max(0, Math.round(targetTop));
    lastProgrammaticScrollTopRef.current = roundedTop;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: roundedTop, behavior: "auto" });
    } else {
      el.scrollTop = roundedTop;
    }
    lastProgrammaticScrollTopRef.current = el.scrollTop;
    wasCurrentTimeInViewRef.current = true;
  };

  useEffect(() => {
    if (scrollToHour === undefined) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const targetTop = Math.max(0, (scrollToHour - 0.5) * hourHeightPx);
    applyProgrammaticScroll(el, targetTop);
  }, [hourHeightPx, scrollToHour]);

  useEffect(() => {
    if (interactionMode !== "default" && activeDrag) {
      setActiveDrag(null);
    }
  }, [interactionMode, activeDrag]);

  useEffect(() => {
    if (!activeDrag) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setActiveDrag(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeDrag]);

  const bannerLayout = useMemo(
    () => computeAllDayBannerLayout(events, range.days, range.timeZone),
    [events, range.days, range.timeZone]
  );

  const timedLayoutsByDay = useMemo(
    () =>
      range.days.map((day, idx) =>
        computeTimedEventLayout(events, day, idx, {
          hourHeightPx,
          timeZone: range.timeZone,
        })
      ),
    [events, hourHeightPx, range.days, range.timeZone]
  );

  const semanticsEvents = rawEventsForSemantics ?? events;
  const needsSemantics =
    spec.availability.freeChamberThresholdMinutes > 0 ||
    spec.availability.showRileyDayRail ||
    spec.availability.showConflictRail ||
    spec.availability.showHeader24hSpectrum;
  const daySemantics = useMemo(() => {
    if (!needsSemantics) return null;
    return range.days.map((day) =>
      computeDayScheduleSemantics(semanticsEvents, day, range.timeZone)
    );
  }, [needsSemantics, range.days, range.timeZone, semanticsEvents]);

  const shouldCollapseBanners =
    bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD && !isAllDayExpanded;
  const visibleTrackLimit = shouldCollapseBanners
    ? ALL_DAY_COLLAPSE_THRESHOLD
    : bannerLayout.trackCount;
  const hiddenBannerCount = shouldCollapseBanners
    ? bannerLayout.items.filter((item) => item.trackIndex >= visibleTrackLimit).length
    : 0;
  const visibleBanners = shouldCollapseBanners
    ? bannerLayout.items.filter((item) => item.trackIndex < visibleTrackLimit)
    : bannerLayout.items;

  const toggleAllDay = () => {
    const next = !isAllDayExpanded;
    if (controlledAllDayExpanded === undefined) {
      setUncontrolledExpanded(next);
    }
    onToggleAllDayExpanded?.(next);
  };

  const { todayColIndex, currentTimeTopPx } = useMemo(
    () => resolveCurrentTimeTopPx(range, effectiveNowMs, hourHeightPx),
    [effectiveNowMs, hourHeightPx, range]
  );

  const bannerStripHeightPx =
    visibleTrackLimit > 0
      ? visibleTrackLimit * BANNER_ROW_HEIGHT_PX +
        8 +
        (bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? 22 : 0)
      : 0;
  const stickyDayRowHeightPx = spec.typography.stickyHeaderHeightPx;
  const fallbackStickyHeaderPx = stickyDayRowHeightPx + bannerStripHeightPx;

  const latestScrollContextRef = useRef({
    currentTimeTopPx,
    hourHeightPx,
    totalGridHeightPx,
    fallbackStickyHeaderPx,
    scrollToHour,
  });
  latestScrollContextRef.current = {
    currentTimeTopPx,
    hourHeightPx,
    totalGridHeightPx,
    fallbackStickyHeaderPx,
    scrollToHour,
  };

  useEffect(() => {
    if (scrollToHour !== undefined) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    if (currentTimeTopPx !== null) {
      const stickyHeaderPx = measureStickyHeaderHeightPx(
        el,
        columnsWrapperRef.current,
        fallbackStickyHeaderPx
      );

      if (!hasAutoScrolledToNowRef.current) {
        hasAutoScrolledToNowRef.current = true;
        hadNonZeroViewportRef.current = el.clientHeight > 0;
        userHasManuallyScrolledRef.current = false;
        applyProgrammaticScroll(
          el,
          computeCurrentTimeScrollTop({
            currentTimeTopPx,
            hourHeightPx,
            totalGridHeightPx,
            clientHeightPx: el.clientHeight,
            stickyHeaderHeightPx: stickyHeaderPx,
          })
        );
        return;
      }

      if (
        activeDrag === null &&
        !isEventDragging &&
        !isDraggingEventRef.current &&
        (!userHasManuallyScrolledRef.current || wasCurrentTimeInViewRef.current)
      ) {
        const inView = isCurrentTimeLineInView({
          currentTimeTopPx,
          scrollTopPx: el.scrollTop,
          hourHeightPx,
          totalGridHeightPx,
          clientHeightPx: el.clientHeight,
          stickyHeaderHeightPx: stickyHeaderPx,
        });
        if (!inView) {
          applyProgrammaticScroll(
            el,
            computeCurrentTimeScrollTop({
              currentTimeTopPx,
              hourHeightPx,
              totalGridHeightPx,
              clientHeightPx: el.clientHeight,
              stickyHeaderHeightPx: stickyHeaderPx,
            })
          );
        }
      }
      return;
    }

    if (
      isClientMounted &&
      !hasAutoScrolledToNowRef.current &&
      !hasAppliedFallbackScrollRef.current
    ) {
      hasAppliedFallbackScrollRef.current = true;
      const fallbackTop = Math.max(0, (DEFAULT_FALLBACK_SCROLL_HOUR - 0.5) * hourHeightPx);
      applyProgrammaticScroll(el, fallbackTop);
      wasCurrentTimeInViewRef.current = false;
    }
  }, [
    activeDrag,
    currentTimeTopPx,
    fallbackStickyHeaderPx,
    hourHeightPx,
    isClientMounted,
    isEventDragging,
    scrollToHour,
    totalGridHeightPx,
  ]);

  useEffect(() => {
    if (scrollToHour !== undefined) return;
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (el.clientHeight <= 0 || isDraggingEventRef.current) return;
      const ctx = latestScrollContextRef.current;
      if (ctx.scrollToHour !== undefined || ctx.currentTimeTopPx === null) return;

      const stickyHeaderPx = measureStickyHeaderHeightPx(
        el,
        columnsWrapperRef.current,
        ctx.fallbackStickyHeaderPx
      );

      if (!hadNonZeroViewportRef.current && !userHasManuallyScrolledRef.current) {
        hadNonZeroViewportRef.current = true;
        applyProgrammaticScroll(
          el,
          computeCurrentTimeScrollTop({
            currentTimeTopPx: ctx.currentTimeTopPx,
            hourHeightPx: ctx.hourHeightPx,
            totalGridHeightPx: ctx.totalGridHeightPx,
            clientHeightPx: el.clientHeight,
            stickyHeaderHeightPx: stickyHeaderPx,
          })
        );
        return;
      }

      if (!userHasManuallyScrolledRef.current || wasCurrentTimeInViewRef.current) {
        const inView = isCurrentTimeLineInView({
          currentTimeTopPx: ctx.currentTimeTopPx,
          scrollTopPx: el.scrollTop,
          hourHeightPx: ctx.hourHeightPx,
          totalGridHeightPx: ctx.totalGridHeightPx,
          clientHeightPx: el.clientHeight,
          stickyHeaderHeightPx: stickyHeaderPx,
        });
        if (!inView) {
          applyProgrammaticScroll(
            el,
            computeCurrentTimeScrollTop({
              currentTimeTopPx: ctx.currentTimeTopPx,
              hourHeightPx: ctx.hourHeightPx,
              totalGridHeightPx: ctx.totalGridHeightPx,
              clientHeightPx: el.clientHeight,
              stickyHeaderHeightPx: stickyHeaderPx,
            })
          );
        }
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollToHour]);

  useEffect(() => {
    if (isEventDragging || isDraggingEventRef.current) return;
    if (!scrollCurrentTimeRequest || scrollToHour !== undefined) return;
    if (scrollCurrentTimeRequest.seq === lastHandledRequestSeqRef.current) return;
    lastHandledRequestSeqRef.current = scrollCurrentTimeRequest.seq;

    const el = scrollContainerRef.current;
    if (!el) return;

    const freshNowMs = nowIso ? Date.parse(nowIso) : Date.now();
    if (!nowIso && Number.isFinite(freshNowMs)) {
      setLiveNowMs(freshNowMs);
    }

    const { currentTimeTopPx: freshTopPx } = resolveCurrentTimeTopPx(
      range,
      freshNowMs,
      hourHeightPx
    );
    if (freshTopPx === null) return;

    const stickyHeaderPx = measureStickyHeaderHeightPx(
      el,
      columnsWrapperRef.current,
      fallbackStickyHeaderPx
    );
    const alreadyInView = isCurrentTimeLineInView({
      currentTimeTopPx: freshTopPx,
      scrollTopPx: el.scrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx: el.clientHeight,
      stickyHeaderHeightPx: stickyHeaderPx,
    });

    if (scrollCurrentTimeRequest.mode === "center" || !alreadyInView) {
      hasAutoScrolledToNowRef.current = true;
      hadNonZeroViewportRef.current = el.clientHeight > 0;
      userHasManuallyScrolledRef.current = false;
      applyProgrammaticScroll(
        el,
        computeCurrentTimeScrollTop({
          currentTimeTopPx: freshTopPx,
          hourHeightPx,
          totalGridHeightPx,
          clientHeightPx: el.clientHeight,
          stickyHeaderHeightPx: stickyHeaderPx,
        })
      );
    }
  }, [
    fallbackStickyHeaderPx,
    hourHeightPx,
    isEventDragging,
    nowIso,
    range,
    scrollCurrentTimeRequest,
    scrollToHour,
    totalGridHeightPx,
  ]);

  const getTrailingClickShield = (): TrailingClickShield => {
    if (!trailingClickShieldRef.current) {
      trailingClickShieldRef.current = createTrailingClickShield();
    }
    return trailingClickShieldRef.current;
  };

  const setGlobalDragCursor = (active: boolean) => {
    if (typeof document === "undefined") return;
    if (active) {
      if (!savedBodyDragStyleRef.current) {
        savedBodyDragStyleRef.current = {
          cursor: document.body.style.cursor,
          userSelect: document.body.style.userSelect,
        };
      }
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
    } else if (savedBodyDragStyleRef.current) {
      document.body.style.cursor = savedBodyDragStyleRef.current.cursor;
      document.body.style.userSelect = savedBodyDragStyleRef.current.userSelect;
      savedBodyDragStyleRef.current = null;
    }
  };

  const stopAutoScrollLoop = () => {
    autoScrollVelocityRef.current = 0;
    if (
      autoScrollRafRef.current !== null &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  };

  const latestDragCallbacksRef = useRef({
    range,
    hourHeightPx,
    totalGridHeightPx,
    fallbackStickyHeaderPx,
    slotStepMinutes,
    currentTimeTopPx,
    canStartEventDrag,
    onEventDragRejected,
    onEventDragActiveChange,
    onEventDrop,
  });
  latestDragCallbacksRef.current = {
    range,
    hourHeightPx,
    totalGridHeightPx,
    fallbackStickyHeaderPx,
    slotStepMinutes,
    currentTimeTopPx,
    canStartEventDrag,
    onEventDragRejected,
    onEventDragActiveChange,
    onEventDrop,
  };

  const resolveTimedPointerPosition = (
    clientX: number,
    clientY: number
  ): {
    dateKey: string;
    pointerMinute: number;
    visibleMinuteRange?: VisibleTimelineMinuteRange;
  } | null => {
    const columnsEl = columnsWrapperRef.current;
    const ctx = latestDragCallbacksRef.current;
    if (!columnsEl || ctx.range.days.length === 0) return null;

    const colsRect = columnsEl.getBoundingClientRect();
    const dayCount = ctx.range.days.length;
    const rawCol = Math.floor(
      ((clientX - colsRect.left) / Math.max(1, colsRect.width)) * dayCount
    );
    const colIndex = Math.max(0, Math.min(dayCount - 1, rawCol));

    let effectiveY = clientY;
    let visibleMinuteRange: VisibleTimelineMinuteRange | undefined;
    const scrollEl = scrollContainerRef.current;
    if (scrollEl) {
      const scrollRect = scrollEl.getBoundingClientRect();
      const stickyPx = measureStickyHeaderHeightPx(
        scrollEl,
        columnsEl,
        ctx.fallbackStickyHeaderPx
      );
      effectiveY = clampPointerYToVisibleTimeline({
        clientY,
        scrollRectTop: scrollRect.top,
        scrollRectBottom: scrollRect.bottom,
        stickyHeaderHeightPx: stickyPx,
      });
      if (scrollRect.height > 0) {
        const visibleTopY = scrollRect.top + Math.max(0, stickyPx);
        const visibleBottomY = Math.max(visibleTopY, scrollRect.bottom);
        const minVisibleOffsetPx = Math.max(
          0,
          Math.min(ctx.totalGridHeightPx, visibleTopY - colsRect.top)
        );
        const maxVisibleOffsetPx = Math.max(
          minVisibleOffsetPx,
          Math.min(ctx.totalGridHeightPx, visibleBottomY - colsRect.top)
        );
        visibleMinuteRange = {
          minVisibleMinute: (minVisibleOffsetPx / Math.max(1, ctx.hourHeightPx)) * 60,
          maxVisibleMinute: (maxVisibleOffsetPx / Math.max(1, ctx.hourHeightPx)) * 60,
        };
      }
    }

    const offsetY = Math.max(
      0,
      Math.min(ctx.totalGridHeightPx - 0.01, effectiveY - colsRect.top)
    );
    const pointerMinute = (offsetY / Math.max(1, ctx.hourHeightPx)) * 60;
    return {
      dateKey: ctx.range.days[colIndex].dateKey,
      pointerMinute,
      visibleMinuteRange,
    };
  };

  const resolveBannerPointerDateKey = (clientX: number): string | null => {
    const ctx = latestDragCallbacksRef.current;
    if (ctx.range.days.length === 0) return null;
    const stripEl = allDayStripRef.current ?? columnsWrapperRef.current;
    if (!stripEl) return ctx.range.days[0].dateKey;
    const rect = stripEl.getBoundingClientRect();
    const dayCount = ctx.range.days.length;
    const rawCol = Math.floor(
      ((clientX - rect.left) / Math.max(1, rect.width)) * dayCount
    );
    const colIndex = Math.max(0, Math.min(dayCount - 1, rawCol));
    return ctx.range.days[colIndex].dateKey;
  };

  refreshEngagedPreviewRef.current = () => {
    const gesture = eventGestureRef.current;
    if (!gesture || !gesture.engaged) return;
    const ctx = latestDragCallbacksRef.current;

    if (gesture.kind === "timed") {
      const pos = resolveTimedPointerPosition(
        gesture.lastClientX,
        gesture.lastClientY
      );
      if (!pos) return;
      const drop = resolveTimedEventDrop({
        grab: gesture.grab,
        hoverDateKey: pos.dateKey,
        hoverPointerMinute: pos.pointerMinute,
        slotStepMinutes: ctx.slotStepMinutes,
        timeZone: ctx.range.timeZone,
        visibleMinuteRange: pos.visibleMinuteRange,
      });
      setEventDragPreview({
        kind: "timed",
        sourceMergeKey: gesture.event.mergeKey,
        hoverDateKey: drop.targetDateKey,
        previewEvent: drop.previewEvent,
        timeRangeLabel: drop.timeRangeLabel,
      });
      return;
    }

    const hoverDateKey = resolveBannerPointerDateKey(gesture.lastClientX);
    if (!hoverDateKey) return;
    const drop = resolveDayShiftEventDrop({
      event: gesture.timingEvent,
      grabDateKey: gesture.grabDateKey,
      hoverDateKey,
      timeZone: ctx.range.timeZone,
    });
    if (!drop) return;
    setEventDragPreview({
      kind: "banner",
      sourceMergeKey: gesture.event.mergeKey,
      trackIndex: gesture.trackIndex,
      previewEvent: drop.previewEvent,
      previewLabel: drop.previewLabel,
      targetStartDateKey: drop.targetStartDateKey,
      targetEndDateKeyExclusive: drop.targetEndDateKeyExclusive,
    });
  };

  const updateTimedAutoScroll = (rawClientY: number) => {
    const scrollEl = scrollContainerRef.current;
    const columnsEl = columnsWrapperRef.current;
    const ctx = latestDragCallbacksRef.current;
    if (!scrollEl || typeof window === "undefined") {
      stopAutoScrollLoop();
      return;
    }

    const scrollRect = scrollEl.getBoundingClientRect();
    const stickyPx = measureStickyHeaderHeightPx(
      scrollEl,
      columnsEl,
      ctx.fallbackStickyHeaderPx
    );
    const visibleTop = scrollRect.top + stickyPx;
    const visibleBottom = scrollRect.bottom;
    const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);

    let velocity = 0;
    if (rawClientY < visibleTop + AUTO_SCROLL_EDGE_PX && scrollEl.scrollTop > 0) {
      const ratio = Math.min(
        1,
        Math.max(0, (visibleTop + AUTO_SCROLL_EDGE_PX - rawClientY) / AUTO_SCROLL_EDGE_PX)
      );
      velocity = -Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
    } else if (
      rawClientY > visibleBottom - AUTO_SCROLL_EDGE_PX &&
      scrollEl.scrollTop < maxScrollTop
    ) {
      const ratio = Math.min(
        1,
        Math.max(
          0,
          (rawClientY - (visibleBottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX
        )
      );
      velocity = Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
    }

    autoScrollVelocityRef.current = velocity;
    if (velocity === 0) {
      stopAutoScrollLoop();
      return;
    }

    if (
      autoScrollRafRef.current === null &&
      typeof window.requestAnimationFrame === "function"
    ) {
      const stepFrame = () => {
        autoScrollRafRef.current = null;
        const active = eventGestureRef.current;
        const container = scrollContainerRef.current;
        const vel = autoScrollVelocityRef.current;
        if (
          !active ||
          !active.engaged ||
          active.kind !== "timed" ||
          !container ||
          vel === 0
        ) {
          stopAutoScrollLoop();
          return;
        }

        const prevTop = container.scrollTop;
        const limitTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const nextTop = Math.max(0, Math.min(limitTop, prevTop + vel));
        if (nextTop !== prevTop) {
          container.scrollTop = nextTop;
          userHasManuallyScrolledRef.current = true;
          const liveCtx = latestDragCallbacksRef.current;
          if (liveCtx.currentTimeTopPx !== null && container.clientHeight > 0) {
            const headerPx = measureStickyHeaderHeightPx(
              container,
              columnsWrapperRef.current,
              liveCtx.fallbackStickyHeaderPx
            );
            wasCurrentTimeInViewRef.current = isCurrentTimeLineInView({
              currentTimeTopPx: liveCtx.currentTimeTopPx,
              scrollTopPx: container.scrollTop,
              hourHeightPx: liveCtx.hourHeightPx,
              totalGridHeightPx: liveCtx.totalGridHeightPx,
              clientHeightPx: container.clientHeight,
              stickyHeaderHeightPx: headerPx,
            });
          }
          refreshEngagedPreviewRef.current();
          if (
            (vel < 0 && container.scrollTop > 0) ||
            (vel > 0 && container.scrollTop < limitTop)
          ) {
            autoScrollRafRef.current = window.requestAnimationFrame(stepFrame);
          }
        }
      };
      autoScrollRafRef.current = window.requestAnimationFrame(stepFrame);
    }
  };

  cancelEventDragRef.current = () => {
    const existing = eventGestureRef.current;
    const wasEngaged = Boolean(existing?.engaged || isDraggingEventRef.current);
    eventGestureRef.current = null;
    isDraggingEventRef.current = false;
    stopAutoScrollLoop();
    detachWindowDragListenersRef.current?.();
    detachWindowDragListenersRef.current = null;
    setGlobalDragCursor(false);
    setEventDragPreview(null);
    if (wasEngaged) {
      latestDragCallbacksRef.current.onEventDragActiveChange?.(false);
    }
  };

  useEffect(() => {
    registerCancelEventDrag?.(() => cancelEventDragRef.current());
    return () => {
      registerCancelEventDrag?.(null);
    };
  }, [registerCancelEventDrag]);

  useIsomorphicLayoutEffect(() => {
    if (interactionMode !== "default") {
      cancelEventDragRef.current();
    }
  }, [interactionMode]);

  useIsomorphicLayoutEffect(() => {
    cancelEventDragRef.current();
  }, [range.mode, range.rangeStartKey, range.rangeEndKey, range.timeZone]);

  useEffect(() => {
    return () => {
      cancelEventDragRef.current();
      trailingClickShieldRef.current?.dispose();
      trailingClickShieldRef.current = null;
    };
  }, []);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const programmaticTop = lastProgrammaticScrollTopRef.current;
    if (programmaticTop !== null && Math.abs(el.scrollTop - programmaticTop) <= 2) {
      lastProgrammaticScrollTopRef.current = null;
    } else {
      userHasManuallyScrolledRef.current = true;
    }

    if (currentTimeTopPx !== null && el.clientHeight > 0) {
      const stickyHeaderPx = measureStickyHeaderHeightPx(
        el,
        columnsWrapperRef.current,
        fallbackStickyHeaderPx
      );
      wasCurrentTimeInViewRef.current = isCurrentTimeLineInView({
        currentTimeTopPx,
        scrollTopPx: el.scrollTop,
        hourHeightPx,
        totalGridHeightPx,
        clientHeightPx: el.clientHeight,
        stickyHeaderHeightPx: stickyHeaderPx,
      });
    }

    if (eventGestureRef.current?.engaged && eventGestureRef.current.kind === "timed") {
      refreshEngagedPreviewRef.current();
    }
  };

  const beginTimeGridEventGesture = (
    kind: "timed" | "banner",
    event: MergedCalendarEvent,
    e: React.PointerEvent<HTMLButtonElement>,
    options: { initialDateKey: string; trackIndex?: number }
  ) => {
    onEventPointerDown?.(event, e);
    if (
      interactionMode !== "default" ||
      e.button !== 0 ||
      !canStartEventDrag ||
      !onEventDrop ||
      eventGestureRef.current !== null ||
      activeDrag !== null ||
      typeof window === "undefined"
    ) {
      return;
    }

    const initialPos =
      kind === "timed"
        ? resolveTimedPointerPosition(e.clientX, e.clientY)
        : null;
    const initialDateKey = initialPos?.dateKey ?? options.initialDateKey;
    const initialPointerMinute = initialPos?.pointerMinute ?? 0;

    eventGestureRef.current = {
      engaged: false,
      kind,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      event,
      initialDateKey,
      initialPointerMinute,
      trackIndex: options.trackIndex ?? 0,
    };

    const handleWindowPointerMove = (ev: PointerEvent) => {
      const current = eventGestureRef.current;
      if (!current || ev.pointerId !== current.pointerId) return;
      current.lastClientX = ev.clientX;
      current.lastClientY = ev.clientY;

      const ctx = latestDragCallbacksRef.current;
      if (!current.engaged) {
        if (
          !hasExceededDragThreshold(
            current.startClientX,
            current.startClientY,
            ev.clientX,
            ev.clientY
          )
        ) {
          return;
        }

        getTrailingClickShield().armForPointer(current.pointerId);
        try {
          window.getSelection?.()?.removeAllRanges?.();
        } catch {
          // Ignore selection cleanup failures in headless environments.
        }

        const check = ctx.canStartEventDrag?.(current.event, current.kind);
        if (!check || !check.ok) {
          eventGestureRef.current = null;
          detachWindowListeners();
          if (check && !check.silent && check.message) {
            ctx.onEventDragRejected?.(check.message);
          }
          return;
        }

        const timingEvent: MergedCalendarEvent = {
          ...current.event,
          startIso: check.baseline.startIso,
          endIso: check.baseline.endIso,
          isAllDay: check.baseline.isAllDay,
        };

        if (current.kind === "timed") {
          const grab = computeTimedEventGrabContext({
            event: timingEvent,
            grabDateKey: current.initialDateKey,
            grabPointerMinute: current.initialPointerMinute,
            timeZone: ctx.range.timeZone,
          });
          if (!grab) {
            eventGestureRef.current = null;
            detachWindowListeners();
            return;
          }
          eventGestureRef.current = {
            engaged: true,
            kind: "timed",
            pointerId: current.pointerId,
            startClientX: current.startClientX,
            startClientY: current.startClientY,
            lastClientX: ev.clientX,
            lastClientY: ev.clientY,
            event: current.event,
            baseline: check.baseline,
            grab,
          };
        } else {
          eventGestureRef.current = {
            engaged: true,
            kind: "banner",
            pointerId: current.pointerId,
            startClientX: current.startClientX,
            startClientY: current.startClientY,
            lastClientX: ev.clientX,
            lastClientY: ev.clientY,
            event: current.event,
            baseline: check.baseline,
            timingEvent,
            grabDateKey: current.initialDateKey,
            trackIndex: current.trackIndex,
          };
        }

        isDraggingEventRef.current = true;
        setGlobalDragCursor(true);
        ctx.onEventDragActiveChange?.(true);
      }

      refreshEngagedPreviewRef.current();
      if (eventGestureRef.current?.engaged && eventGestureRef.current.kind === "timed") {
        updateTimedAutoScroll(ev.clientY);
      }
    };

    const handleWindowPointerUp = (ev: PointerEvent) => {
      const current = eventGestureRef.current;
      if (!current || ev.pointerId !== current.pointerId) return;

      eventGestureRef.current = null;
      stopAutoScrollLoop();
      detachWindowListeners();
      setGlobalDragCursor(false);

      if (!current.engaged) {
        return;
      }

      getTrailingClickShield().markPointerReleased(ev.pointerId);
      isDraggingEventRef.current = false;
      setEventDragPreview(null);
      const ctx = latestDragCallbacksRef.current;
      ctx.onEventDragActiveChange?.(false);

      if (current.kind === "timed") {
        const finalPos = resolveTimedPointerPosition(ev.clientX, ev.clientY);
        if (!finalPos) return;
        const drop = resolveTimedEventDrop({
          grab: current.grab,
          hoverDateKey: finalPos.dateKey,
          hoverPointerMinute: finalPos.pointerMinute,
          slotStepMinutes: ctx.slotStepMinutes,
          timeZone: ctx.range.timeZone,
          visibleMinuteRange: finalPos.visibleMinuteRange,
        });
        if (drop.changed) {
          ctx.onEventDrop?.({
            event: current.event,
            baseline: current.baseline,
            nextStartIso: drop.nextStartIso,
            nextEndIso: drop.nextEndIso,
          });
        }
        return;
      }

      const finalHoverDateKey = resolveBannerPointerDateKey(ev.clientX);
      if (!finalHoverDateKey) return;
      const drop = resolveDayShiftEventDrop({
        event: current.timingEvent,
        grabDateKey: current.grabDateKey,
        hoverDateKey: finalHoverDateKey,
        timeZone: ctx.range.timeZone,
      });
      if (drop?.changed) {
        ctx.onEventDrop?.({
          event: current.event,
          baseline: current.baseline,
          nextStartIso: drop.nextStartIso,
          nextEndIso: drop.nextEndIso,
        });
      }
    };

    const handleWindowCancelOrBlur = (ev?: Event) => {
      const current = eventGestureRef.current;
      if (!current) return;
      if (
        ev &&
        "pointerId" in ev &&
        typeof (ev as PointerEvent).pointerId === "number" &&
        (ev as PointerEvent).pointerId !== current.pointerId
      ) {
        return;
      }
      cancelEventDragRef.current();
    };

    function detachWindowListeners() {
      window.removeEventListener("pointermove", handleWindowPointerMove, true);
      window.removeEventListener("pointerup", handleWindowPointerUp, true);
      window.removeEventListener("pointercancel", handleWindowCancelOrBlur, true);
      window.removeEventListener("blur", handleWindowCancelOrBlur);
      if (detachWindowDragListenersRef.current === detachWindowListeners) {
        detachWindowDragListenersRef.current = null;
      }
    }

    detachWindowDragListenersRef.current = detachWindowListeners;
    window.addEventListener("pointermove", handleWindowPointerMove, true);
    window.addEventListener("pointerup", handleWindowPointerUp, true);
    window.addEventListener("pointercancel", handleWindowCancelOrBlur, true);
    window.addEventListener("blur", handleWindowCancelOrBlur);
  };

  const timedPreviewSlicesByDay = useMemo(() => {
    if (!eventDragPreview || eventDragPreview.kind !== "timed") {
      return null;
    }
    return range.days.map((day, idx) =>
      computeTimedEventLayout([eventDragPreview.previewEvent], day, idx, {
        hourHeightPx,
        timeZone: range.timeZone,
      })
    );
  }, [eventDragPreview, hourHeightPx, range.days, range.timeZone]);

  const bannerPreviewItem = useMemo(() => {
    if (!eventDragPreview || eventDragPreview.kind !== "banner") {
      return null;
    }
    const layout = computeAllDayBannerLayout(
      [eventDragPreview.previewEvent],
      range.days,
      range.timeZone
    );
    return layout.items[0] ?? null;
  }, [eventDragPreview, range.days, range.timeZone]);

  const primaryTzLabel = getTimeZoneShortName(range.timeZone, range.rangeStartMs);
  const referenceDateKey = range.days[0]?.dateKey ?? range.anchorDateKey;

  const formatSecondaryHour = (hour: number, tz: string): string => {
    if (hour === 0) return "";
    const instantMs = Date.parse(gridSlotToIso(referenceDateKey, hour * 60, range.timeZone));
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).formatToParts(new Date(instantMs));
      const h = parts.find((p) => p.type === "hour")?.value ?? "";
      const m = parts.find((p) => p.type === "minute")?.value ?? "00";
      const p = (parts.find((part) => part.type === "dayPeriod")?.value ?? "")
        .toLowerCase()
        .startsWith("p")
        ? "p"
        : "a";
      return m === "00" ? `${h}${p}` : `${h}:${m}${p}`;
    } catch {
      return "";
    }
  };

  const resolveMinuteFromPointer = (clientY: number): number => {
    const container = columnsWrapperRef.current;
    if (!container) return 0;
    const rect = container.getBoundingClientRect();
    const offsetY = Math.max(0, Math.min(totalGridHeightPx - 1, clientY - rect.top));
    const rawMinute = (offsetY / hourHeightPx) * 60;
    return snapMinute(rawMinute, slotStepMinutes);
  };

  const handleColumnPointerDown = (
    dayIndex: number,
    dateKey: string,
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    if (interactionMode !== "default" || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("[data-event-key]")) return;

    const anchorMinute = resolveMinuteFromPointer(e.clientY);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore in environments without pointer capture support.
    }
    setActiveDrag({
      pointerId: e.pointerId,
      dayIndex,
      dateKey,
      anchorMinute,
      currentMinute: anchorMinute,
      moved: false,
    });
  };

  const handleColumnPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (interactionMode !== "default") {
      if (activeDrag) setActiveDrag(null);
      return;
    }
    if (!activeDrag || activeDrag.pointerId !== e.pointerId) return;
    const nextMinute = resolveMinuteFromPointer(e.clientY);
    if (nextMinute !== activeDrag.currentMinute) {
      setActiveDrag({
        ...activeDrag,
        currentMinute: nextMinute,
        moved: true,
      });
    }
  };

  const handleColumnPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeDrag || activeDrag.pointerId !== e.pointerId) return;
    const drag = activeDrag;
    setActiveDrag(null);

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore in environments without pointer capture support.
    }

    if (interactionMode !== "default") {
      return;
    }

    const releaseMinute = resolveMinuteFromPointer(e.clientY);
    const result = resolveTimeGridGesture({
      dateKey: drag.dateKey,
      timeZone: range.timeZone,
      anchorMinute: drag.anchorMinute,
      releaseMinute,
      moved: drag.moved,
      slotStepMinutes,
      defaultSlotDurationMinutes,
    });

    if (result.kind === "range") {
      onSlotRangeSelect?.(result.slot);
    } else {
      onSlotClick?.(result.slot);
    }
  };

  const handleColumnPointerCancel = () => {
    setActiveDrag(null);
  };

  const use24HourLabels = spec.typography.use24HourLabels;
  const nowTimestampLabel = useMemo(() => {
    if (!spec.currentTime.showGutterTimestampPill || !Number.isFinite(effectiveNowMs)) {
      return null;
    }
    return formatVariantEventTime(
      new Date(effectiveNowMs).toISOString(),
      range.timeZone,
      use24HourLabels
    );
  }, [effectiveNowMs, range.timeZone, spec.currentTime.showGutterTimestampPill, use24HourLabels]);

  const renderGutterHeaders = () => {
    if (timezoneGutterSlot) {
      return (
        <div
          style={{
            color: "var(--dc-dayhdr-muted)",
            minHeight: "var(--dc-dayhdr-min-h)",
          }}
          className="flex flex-1 items-center justify-end px-2 py-1.5 text-[10px] font-medium uppercase tracking-wider"
        >
          {timezoneGutterHeaderSlot ?? primaryTzLabel}
        </div>
      );
    }
    return (
      <div
        style={{
          color: "var(--dc-dayhdr-muted)",
          minHeight: "var(--dc-dayhdr-min-h)",
          fontFamily: "var(--dc-font-mono)",
        }}
        className="flex flex-1 items-end pb-2 text-[10px] font-semibold uppercase tracking-wider"
      >
        {secondaryTimeZones.map((tz) => (
          <div key={tz} className="w-11 shrink-0 truncate px-1 text-right opacity-85">
            {getTimeZoneShortName(tz, range.rangeStartMs)}
          </div>
        ))}
        <div className="w-14 shrink-0 px-2 text-right">{primaryTzLabel}</div>
      </div>
    );
  };

  const renderGutterRuler = () => {
    if (timezoneGutterSlot) {
      return (
        <div
          className="relative shrink-0 border-r"
          style={{
            height: `${totalGridHeightPx}px`,
            borderColor: "var(--dc-gutter-border)",
          }}
        >
          {timezoneGutterSlot}
          {spec.currentTime.showGutterTimestampPill &&
          currentTimeTopPx !== null &&
          nowTimestampLabel ? (
            <div
              data-now-gutter-pill="true"
              style={{
                top: `${currentTimeTopPx}px`,
                backgroundColor: spec.currentTime.endpointBg,
                color: spec.currentTime.endpointInk,
                fontFamily: "var(--dc-font-mono)",
              }}
              className="pointer-events-none absolute right-1 z-30 -translate-y-1/2 rounded px-1 py-[1px] text-[9.5px] font-bold leading-tight shadow-sm"
            >
              {nowTimestampLabel}
            </div>
          ) : null}
        </div>
      );
    }

    const hourBands = spec.canvas.hourBands;
    const showQuarterTicks = spec.geometry.showQuarterHourTicks;

    return (
      <div
        className="relative flex shrink-0 select-none border-r"
        style={{
          height: `${totalGridHeightPx}px`,
          backgroundColor: "var(--dc-gutter-bg)",
          borderColor: "var(--dc-gutter-border)",
        }}
      >
        {hourBands ? (
          <div className="pointer-events-none absolute inset-0" aria-hidden="true">
            {hourBands.map((hb) => (
              <div
                key={`ghb-${hb.startHour}`}
                style={{
                  top: `${hb.startHour * hourHeightPx}px`,
                  height: `${(hb.endHour - hb.startHour) * hourHeightPx}px`,
                  backgroundColor: hb.gutterBg,
                }}
                className="absolute inset-x-0"
              />
            ))}
          </div>
        ) : null}

        {secondaryTimeZones.map((tz) => (
          <div
            key={tz}
            className="relative z-10 w-11 shrink-0 border-r"
            style={{
              borderColor: "var(--dc-seam)",
            }}
          >
            {HOURS.map((hour) => {
              const band = findHourBand(hourBands, hour);
              return (
                <div
                  key={hour}
                  style={{
                    top: `${hour * hourHeightPx}px`,
                    color: band ? band.gutterMuted : "var(--dc-gutter-muted)",
                    fontFamily: "var(--dc-font-mono)",
                  }}
                  className="absolute right-1.5 -translate-y-1/2 font-mono text-[10px]"
                >
                  {formatSecondaryHour(hour, tz)}
                </div>
              );
            })}
          </div>
        ))}
        <div className="relative z-10 w-14 shrink-0">
          {HOURS.map((hour) => {
            const band = findHourBand(hourBands, hour);
            const hideForNowPill =
              spec.currentTime.showGutterTimestampPill &&
              currentTimeTopPx !== null &&
              Math.abs(hour * hourHeightPx - currentTimeTopPx) < 11;
            return (
              <React.Fragment key={hour}>
                {!hideForNowPill ? (
                  <div
                    style={{
                      top: `${hour * hourHeightPx}px`,
                      color: band ? band.gutterInk : "var(--dc-gutter-ink)",
                      fontFamily: "var(--dc-font-mono)",
                    }}
                    className={`absolute right-2 -translate-y-1/2 font-mono text-[10px] ${
                      isClassic ? "font-medium" : "font-semibold"
                    }`}
                  >
                    {formatHourLabel(hour, use24HourLabels)}
                  </div>
                ) : null}
                {showQuarterTicks ? (
                  <>
                    <span
                      aria-hidden="true"
                      style={{
                        top: `${(hour + 0.25) * hourHeightPx}px`,
                        backgroundColor: spec.geometry.quarterTickColor,
                      }}
                      className="pointer-events-none absolute right-0 h-[1px] w-1.5 opacity-70"
                    />
                    <span
                      aria-hidden="true"
                      style={{
                        top: `${(hour + 0.5) * hourHeightPx}px`,
                        backgroundColor: spec.geometry.quarterTickColor,
                      }}
                      className="pointer-events-none absolute right-0 h-[1.5px] w-2.5"
                    />
                    <span
                      aria-hidden="true"
                      style={{
                        top: `${(hour + 0.75) * hourHeightPx}px`,
                        backgroundColor: spec.geometry.quarterTickColor,
                      }}
                      className="pointer-events-none absolute right-0 h-[1px] w-1.5 opacity-70"
                    />
                  </>
                ) : null}
              </React.Fragment>
            );
          })}
        </div>

        {spec.currentTime.showGutterTimestampPill &&
        currentTimeTopPx !== null &&
        nowTimestampLabel ? (
          <div
            data-now-gutter-pill="true"
            style={{
              top: `${currentTimeTopPx}px`,
              backgroundColor: spec.currentTime.endpointBg,
              color: spec.currentTime.endpointInk,
              fontFamily: "var(--dc-font-mono)",
            }}
            className="pointer-events-none absolute right-1 z-30 -translate-y-1/2 rounded-[3px] px-1 py-[1px] text-[9.5px] font-bold leading-tight shadow-sm"
          >
            {nowTimestampLabel}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      data-view-mode={range.mode}
      ref={scrollContainerRef}
      onScroll={handleScroll}
      style={{
        backgroundColor: "var(--dc-grid-bg)",
        color: "var(--dc-app-ink)",
      }}
      className="h-full min-h-0 overflow-y-auto overflow-x-hidden"
    >
      <div
        className="grid min-h-full"
        style={{ gridTemplateColumns: "auto minmax(0, 1fr)" }}
      >
        {/* Row 1, Col 1: Sticky Left Gutter Header + All-day Label */}
        <div
          style={{
            backgroundColor: "var(--dc-dayhdr-bg)",
            borderColor: "var(--dc-header-border)",
          }}
          className="sticky top-0 z-40 flex flex-col border-r border-b"
        >
          {renderGutterHeaders()}
          {bannerLayout.trackCount > 0 ? (
            <div
              className="flex items-start justify-end border-t pt-1.5"
              style={{
                height: `${bannerStripHeightPx}px`,
                borderColor: "var(--dc-header-border)",
              }}
            >
              {!timezoneGutterSlot ? (
                <div
                  style={{ color: "var(--dc-dayhdr-muted)" }}
                  className="w-14 shrink-0 pr-2 text-right text-[10px] font-medium uppercase tracking-wide"
                >
                  All-day
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Row 1, Col 2: Sticky Day Headers + Collapsible All-Day Strip */}
        <div
          style={{
            backgroundColor: "var(--dc-dayhdr-bg)",
            borderColor: "var(--dc-header-border)",
          }}
          className="sticky top-0 z-30 min-w-0 border-b"
        >
          <div
            className="grid min-w-0"
            style={{
              gridTemplateColumns: `repeat(${range.days.length}, minmax(0, 1fr))`,
              minHeight: "var(--dc-dayhdr-min-h)",
            }}
          >
            {range.days.map((day, dayIdx) => {
              const sem = daySemantics?.[dayIdx] ?? null;
              const nowRatio =
                day.isToday && Number.isFinite(effectiveNowMs)
                  ? Math.max(
                      0,
                      Math.min(
                        1,
                        (effectiveNowMs - day.dayStartMs) /
                          Math.max(60_000, day.nextDayStartMs - day.dayStartMs)
                      )
                    )
                  : null;

              return (
                <div
                  key={day.dateKey}
                  data-day-header={day.dateKey}
                  style={{
                    minHeight: "var(--dc-dayhdr-min-h)",
                    borderColor: "var(--dc-header-border)",
                    backgroundColor: day.isToday
                      ? "var(--dc-today-hdr-bg)"
                      : undefined,
                    color: day.isToday
                      ? "var(--dc-today-hdr-ink)"
                      : "var(--dc-dayhdr-ink)",
                    fontFamily: "var(--dc-font-dayhdr)",
                  }}
                  className="relative flex flex-col justify-between overflow-hidden border-l px-2 py-1.5 first:border-l-0"
                >
                  <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5">
                    <span
                      className="uppercase"
                      style={{
                        fontSize: "var(--dc-weekday-size)",
                        fontWeight: "var(--dc-weekday-weight)",
                        letterSpacing: "var(--dc-weekday-tracking)",
                        fontStyle: "var(--dc-weekday-style)",
                        color: day.isToday
                          ? "var(--dc-today-weekday-ink)"
                          : "var(--dc-dayhdr-muted)",
                      }}
                    >
                      {day.weekdayShort}
                    </span>
                    <span
                      className="inline-flex items-center justify-center leading-none"
                      style={{
                        fontSize: "var(--dc-daynum-size)",
                        fontWeight: "var(--dc-daynum-weight)",
                        letterSpacing: "var(--dc-daynum-tracking)",
                        ...(day.isToday
                          ? {
                              backgroundColor: "var(--dc-today-num-bg)",
                              color: "var(--dc-today-num-ink)",
                              borderRadius: "var(--dc-today-num-radius)",
                              padding: "var(--dc-today-num-pad)",
                              boxShadow: "var(--dc-today-num-shadow)",
                            }
                          : undefined),
                      }}
                    >
                      {day.dayNumber}
                    </span>
                  </div>

                  {/* V10 & V★: Secondary 24-Hour Horizon Aperture Spectrum Strip */}
                  {spec.availability.showHeader24hSpectrum && sem ? (
                    <div
                      aria-hidden="true"
                      data-day-horizon-spectrum={day.dateKey}
                      className="relative h-[5px] w-full shrink-0 overflow-hidden rounded-[2px]"
                      style={{
                        backgroundColor: spec.isLightCanvas
                          ? "rgba(255,255,255,0.16)"
                          : "rgba(92, 225, 230, 0.22)",
                      }}
                    >
                      {sem.fullDaySegments.map((seg, sIdx) => {
                        if (seg.kind === "free") return null;
                        const segColor =
                          seg.kind === "conflict"
                            ? spec.availability.conflictPrimaryColor
                            : seg.primaryAccountId || seg.primaryColorHex
                              ? resolveAccountChord(spec, {
                                  accountId: seg.primaryAccountId,
                                  fallbackColorHex: seg.primaryColorHex,
                                  accountColorById,
                                }).edge
                              : spec.availability.rileyOccupiedColor;
                        return (
                          <span
                            key={sIdx}
                            style={{
                              left: `${seg.startRatio * 100}%`,
                              width: `${Math.max(1.5, (seg.endRatio - seg.startRatio) * 100)}%`,
                              backgroundColor: segColor,
                            }}
                            className="absolute top-0 bottom-0"
                          />
                        );
                      })}
                      {nowRatio !== null ? (
                        <span
                          style={{
                            left: `${nowRatio * 100}%`,
                            backgroundColor: spec.currentTime.endpointBg,
                          }}
                          className="absolute -top-[1px] -bottom-[1px] w-[2px]"
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          {bannerLayout.trackCount > 0 ? (
            <div
              ref={allDayStripRef}
              className="relative min-w-0 overflow-hidden border-t"
              style={{
                height: `${bannerStripHeightPx}px`,
                backgroundColor: "var(--dc-grid-bg)",
                borderColor: "var(--dc-header-border)",
              }}
              data-allday-strip="true"
            >
              <div
                className="pointer-events-none absolute inset-0 grid"
                style={{ gridTemplateColumns: `repeat(${range.days.length}, minmax(0, 1fr))` }}
              >
                {range.days.map((day) => {
                  const isBannerDropDay =
                    eventDragPreview?.kind === "banner" &&
                    day.dateKey >= eventDragPreview.targetStartDateKey &&
                    day.dateKey < eventDragPreview.targetEndDateKeyExclusive;
                  return (
                    <div
                      key={day.dateKey}
                      data-allday-drop-highlight={isBannerDropDay ? "true" : undefined}
                      style={{
                        borderColor: "var(--dc-subseam)",
                        backgroundColor: isBannerDropDay
                          ? hexToRgba(spec.canvas.focusRing, 0.16)
                          : undefined,
                      }}
                      className="border-l first:border-l-0"
                    />
                  );
                })}
              </div>

              {visibleBanners.map((banner) => {
                const leftPct = (banner.startCol / range.days.length) * 100;
                const widthPct = (banner.spanCols / range.days.length) * 100;
                const topPx = 4 + banner.trackIndex * BANNER_ROW_HEIGHT_PX;
                const isBannerDraggable =
                  eventDragEnabled && canDragMergedEventCard(banner.event);
                const isDraggingSource =
                  eventDragPreview?.sourceMergeKey === banner.event.mergeKey;
                return (
                  <div
                    key={banner.bannerKey}
                    style={{
                      position: "absolute",
                      top: `${topPx}px`,
                      left: `calc(${leftPct}% + 2px)`,
                      width: `calc(${widthPct}% - 4px)`,
                    }}
                  >
                    <EventCard
                      event={banner.event}
                      timeZone={range.timeZone}
                      variant="banner"
                      variantSpec={spec}
                      accountColorById={accountColorById}
                      continuesBefore={banner.continuesBefore}
                      continuesAfter={banner.continuesAfter}
                      isDraggable={isBannerDraggable}
                      isDraggingSource={isDraggingSource}
                      isSelected={selectedEventKey === banner.event.mergeKey}
                      isFocused={focusedEventKey === banner.event.mergeKey}
                      onClick={interactionMode === "default" ? onSelectEvent : undefined}
                      onDoubleClick={
                        interactionMode === "default" ? onEventDoubleClick : undefined
                      }
                      onPointerDown={
                        interactionMode === "default"
                          ? (ev, pointerEv) => {
                              const grabDateKey =
                                resolveBannerPointerDateKey(pointerEv.clientX) ??
                                range.days[banner.startCol]?.dateKey ??
                                range.anchorDateKey;
                              beginTimeGridEventGesture("banner", ev, pointerEv, {
                                initialDateKey: grabDateKey,
                                trackIndex: banner.trackIndex,
                              });
                            }
                          : undefined
                      }
                    />
                  </div>
                );
              })}

              {eventDragPreview?.kind === "banner" && bannerPreviewItem ? (
                <div
                  data-event-drag-preview="true"
                  data-preview-label={eventDragPreview.previewLabel}
                  className="pointer-events-none z-40"
                  style={{
                    position: "absolute",
                    top: `${
                      4 +
                      Math.min(
                        eventDragPreview.trackIndex,
                        Math.max(0, visibleTrackLimit - 1)
                      ) *
                        BANNER_ROW_HEIGHT_PX
                    }px`,
                    left: `calc(${(bannerPreviewItem.startCol / range.days.length) * 100}% + 2px)`,
                    width: `calc(${(bannerPreviewItem.spanCols / range.days.length) * 100}% - 4px)`,
                  }}
                >
                  <div
                    style={
                      isClassic
                        ? {
                            backgroundColor: hexToRgba(
                              normalizeHexColor(bannerPreviewItem.event.primaryColorHex),
                              0.36
                            ),
                            borderColor: normalizeHexColor(
                              bannerPreviewItem.event.primaryColorHex
                            ),
                            borderLeftWidth: "3px",
                          }
                        : {
                            backgroundColor: spec.palette.dragPreview.fill,
                            color: spec.palette.dragPreview.ink,
                            borderColor: spec.palette.dragPreview.border,
                            borderLeftWidth: "3px",
                            borderRadius: `${spec.geometry.radiusPx}px`,
                          }
                    }
                    className={`flex h-[22px] w-full items-center justify-between gap-1.5 overflow-hidden border px-1.5 text-[11px] font-semibold shadow-2xl ${
                      isClassic
                        ? "rounded-[5px] text-white shadow-black/80 ring-2 ring-white/90"
                        : ""
                    }`}
                  >
                    <span className="truncate">
                      {bannerPreviewItem.continuesBefore ? "◀ " : ""}
                      {bannerPreviewItem.event.title || "(No title)"}
                    </span>
                    <span
                      className="shrink-0 font-mono text-[10px]"
                      style={{
                        color: isClassic
                          ? "rgba(255,255,255,0.9)"
                          : spec.palette.dragPreview.metaInk,
                      }}
                    >
                      {eventDragPreview.previewLabel}
                      {bannerPreviewItem.continuesAfter ? " ▶" : ""}
                    </span>
                  </div>
                </div>
              ) : null}

              {bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? (
                <button
                  type="button"
                  data-allday-toggle="true"
                  onClick={toggleAllDay}
                  style={{
                    color: isClassic ? "#93C5FD" : "var(--dc-app-ink)",
                    backgroundColor: isClassic ? "transparent" : "var(--dc-subtle-bg)",
                  }}
                  className="dc-focusable absolute bottom-1 left-2 rounded px-1.5 py-0.5 text-[10px] font-semibold hover:opacity-85"
                >
                  {isAllDayExpanded ? "Show less" : `+${hiddenBannerCount} more`}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Row 2, Col 1: 24-Hour Left Gutter Ruler */}
        {renderGutterRuler()}

        {/* Row 2, Col 2: 24-Hour Day Columns */}
        <div
          ref={columnsWrapperRef}
          className="relative grid min-w-0"
          style={{
            height: `${totalGridHeightPx}px`,
            gridTemplateColumns: `repeat(${range.days.length}, minmax(0, 1fr))`,
          }}
        >
          {/* Displayed-Hour Canvas Fields (V7 Daylight, V8 Riso Halftone, V9 Limestone, V10 Turrell, V★) */}
          {spec.canvas.hourBands ? (
            <div className="pointer-events-none absolute inset-0 z-0" aria-hidden="true">
              {spec.canvas.hourBands.map((hb) => (
                <div
                  key={`hb-${hb.startHour}`}
                  data-hour-band={hb.label}
                  style={{
                    top: `${hb.startHour * hourHeightPx}px`,
                    height: `${(hb.endHour - hb.startHour) * hourHeightPx}px`,
                    backgroundColor: hb.bg,
                    backgroundImage: hb.halftoneDot
                      ? `radial-gradient(circle, ${hb.halftoneDot} 1.2px, transparent 1.3px)`
                      : undefined,
                    backgroundSize: hb.halftoneDot ? "8px 8px" : undefined,
                  }}
                  className="absolute inset-x-0"
                />
              ))}
            </div>
          ) : null}

          {/* Full-width Hour & Half-Hour Gridlines */}
          <div className="pointer-events-none absolute inset-0 z-[4]">
            {HOURS.map((hour) => {
              const band = findHourBand(spec.canvas.hourBands, hour);
              return (
                <React.Fragment key={hour}>
                  <div
                    style={{
                      top: `${hour * hourHeightPx}px`,
                      borderColor: band ? band.seamColor : "var(--dc-seam)",
                    }}
                    className="absolute right-0 left-0 border-t"
                  />
                  <div
                    style={{
                      top: `${(hour + 0.5) * hourHeightPx}px`,
                      borderColor: band ? band.subSeamColor : "var(--dc-subseam)",
                    }}
                    className="absolute right-0 left-0 border-t border-dashed"
                  />
                </React.Fragment>
              );
            })}
          </div>

          {/* Live Current-Time Line */}
          {currentTimeTopPx !== null ? (
            <>
              <div
                data-current-time-line="true"
                style={{ top: `${currentTimeTopPx}px` }}
                className={`pointer-events-none absolute right-0 left-0 ${
                  isClassic ? "z-30" : "z-[6]"
                }`}
              >
                <div
                  className="h-[1px] w-full"
                  style={{
                    backgroundColor: hexToRgba(spec.currentTime.lineColor, 0.4),
                  }}
                />
                {todayColIndex >= 0 ? (
                  <div
                    style={{
                      left: `${(todayColIndex / range.days.length) * 100}%`,
                      width: `${(1 / range.days.length) * 100}%`,
                    }}
                    className="absolute -top-[1px] flex items-center"
                  >
                    {isClassic ? (
                      <span className="-ml-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-red-500 shadow shadow-red-500/50" />
                    ) : null}
                    <div
                      className="h-[2px] flex-1"
                      style={{ backgroundColor: spec.currentTime.lineColor }}
                    />
                  </div>
                ) : null}
              </div>

              {!isClassic && todayColIndex >= 0 ? (
                <div
                  data-current-time-endpoint="true"
                  style={{
                    top: `${currentTimeTopPx}px`,
                    left: `${(todayColIndex / range.days.length) * 100}%`,
                  }}
                  className="pointer-events-none absolute z-30 -translate-x-1/2 -translate-y-1/2"
                >
                  {spec.currentTime.endpointStyle === "riso-crosshair" ? (
                    <span
                      className="flex h-3.5 w-3.5 items-center justify-center rounded-full border-[1.5px]"
                      style={{
                        borderColor: spec.currentTime.endpointBg,
                        backgroundColor: spec.canvas.appBg,
                      }}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: spec.currentTime.endpointBg }}
                      />
                    </span>
                  ) : spec.currentTime.endpointStyle === "stendig-square" ? (
                    <span
                      className="block h-2.5 w-2.5"
                      style={{ backgroundColor: spec.currentTime.endpointBg }}
                    />
                  ) : spec.currentTime.endpointStyle === "turrell-beacon" ? (
                    <span
                      className="block h-3 w-3 rounded-full"
                      style={{
                        backgroundColor: spec.currentTime.endpointBg,
                        boxShadow: `0 0 10px 2px ${spec.currentTime.endpointBg}`,
                      }}
                    />
                  ) : (
                    <span
                      className="block h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: spec.currentTime.endpointBg }}
                    />
                  )}
                </div>
              ) : null}
            </>
          ) : null}

          {/* Day Columns */}
          {range.days.map((day, dayIndex) => {
            const items = timedLayoutsByDay[dayIndex] ?? [];
            const sem = daySemantics?.[dayIndex] ?? null;
            const previewSlices = timedPreviewSlicesByDay?.[dayIndex] ?? [];
            const isTimedDropColumn =
              eventDragPreview?.kind === "timed" &&
              eventDragPreview.hoverDateKey === day.dateKey;
            const isDraggingThisDay = activeDrag?.dayIndex === dayIndex;
            const dragStartMin = isDraggingThisDay
              ? Math.min(activeDrag.anchorMinute, activeDrag.currentMinute)
              : 0;
            const dragEndMin = isDraggingThisDay
              ? Math.max(activeDrag.anchorMinute, activeDrag.currentMinute) + slotStepMinutes
              : 0;
            const isWeekend = day.dayOfWeek === 0 || day.dayOfWeek === 6;
            const hasHourBands = Boolean(spec.canvas.hourBands);
            const freeOpenings =
              spec.availability.freeChamberThresholdMinutes === 90
                ? sem?.freeOpenings90m ?? []
                : spec.availability.freeChamberThresholdMinutes === 60
                  ? sem?.freeOpenings60m ?? []
                  : [];

            return (
              <div
                key={day.dateKey}
                data-day-column={day.dateKey}
                data-timed-drop-highlight={isTimedDropColumn ? "true" : undefined}
                onPointerDown={(e) => handleColumnPointerDown(dayIndex, day.dateKey, e)}
                onPointerMove={handleColumnPointerMove}
                onPointerUp={handleColumnPointerUp}
                onPointerCancel={handleColumnPointerCancel}
                style={{
                  borderColor: "var(--dc-col-border)",
                  backgroundColor: isTimedDropColumn
                    ? hexToRgba(spec.canvas.focusRing, 0.12)
                    : day.isToday && !hasHourBands
                      ? "var(--dc-today-col-bg)"
                      : isWeekend && !hasHourBands
                        ? "var(--dc-weekend-col-bg)"
                        : day.isToday && hasHourBands
                          ? "var(--dc-today-col-bg)"
                          : undefined,
                }}
                className="relative border-l first:border-l-0"
              >
                {/* V9: Continuous Bridget Riley Occupied/Free Rhythm Rail (Wall-Clock DST-Exact!)
                    Paint free segments first, then busy, then conflict so repeated Fall-Back hours never overpaint busy blocks. */}
                {spec.availability.showRileyDayRail && sem ? (
                  <div
                    aria-hidden="true"
                    data-riley-day-rail={day.dateKey}
                    className="pointer-events-none absolute top-0 bottom-0 left-0 z-[5] w-[3px] overflow-hidden"
                  >
                    {[...sem.fullDaySegments]
                      .sort((a, b) => {
                        const rank = (k: typeof a.kind) =>
                          k === "conflict" ? 2 : k === "busy" ? 1 : 0;
                        return rank(a.kind) - rank(b.kind);
                      })
                      .map((seg, sIdx) => {
                        const topPx = (seg.wallTopMinutes / 60) * hourHeightPx;
                        const heightPx = Math.max(
                          1,
                          ((seg.wallBottomMinutes - seg.wallTopMinutes) / 60) * hourHeightPx
                        );
                        return (
                          <span
                            key={sIdx}
                            data-riley-segment-kind={seg.kind}
                            style={{
                              top: `${topPx}px`,
                              height: `${heightPx}px`,
                              backgroundColor:
                                seg.kind === "conflict"
                                  ? spec.availability.conflictPrimaryColor
                                  : seg.kind === "busy"
                                    ? spec.availability.rileyOccupiedColor
                                    : spec.availability.rileyFreeColor,
                            }}
                            className="absolute inset-x-0"
                          />
                        );
                      })}
                  </div>
                ) : null}

                {/* V9, V10 & V★: Uninterrupted Free-Time Resting Chambers / Turrell Apertures */}
                {freeOpenings.length > 0 ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 z-[3]"
                  >
                    {freeOpenings.map((opening, oIdx) => {
                      const topPx = (opening.topMinutes / 60) * hourHeightPx + 1;
                      const heightPx = Math.max(
                        12,
                        (opening.durationMinutes / 60) * hourHeightPx - 2
                      );
                      const isGradient = spec.availability.freeChamberBg.startsWith(
                        "linear-gradient"
                      );
                      return (
                        <div
                          key={`free-${oIdx}`}
                          data-free-chamber="true"
                          style={{
                            top: `${topPx}px`,
                            height: `${heightPx}px`,
                            backgroundColor: isGradient
                              ? undefined
                              : spec.availability.freeChamberBg,
                            backgroundImage: isGradient
                              ? spec.availability.freeChamberBg
                              : undefined,
                            borderColor: spec.availability.freeChamberBorder,
                            borderRadius: `${spec.geometry.radiusPx}px`,
                          }}
                          className="absolute right-1.5 left-1.5 flex items-end justify-end overflow-hidden border border-dashed px-1.5 py-1"
                        >
                          {spec.availability.showFreeChamberLabel && heightPx >= 38 ? (
                            <span
                              style={{
                                color: spec.availability.freeChamberInk,
                                fontFamily: "var(--dc-font-mono)",
                              }}
                              className="text-[9.5px] font-semibold tracking-tight"
                            >
                              {formatDurationBadge(opening.elapsedMinutes)}
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {/* Empty-slot click/drag range selection preview */}
                {isDraggingThisDay ? (
                  <div
                    data-slot-selection="true"
                    style={{
                      top: `${(dragStartMin / 60) * hourHeightPx}px`,
                      height: `${((dragEndMin - dragStartMin) / 60) * hourHeightPx}px`,
                      backgroundColor: spec.palette.dragPreview.fill,
                      color: spec.palette.dragPreview.ink,
                      borderColor: spec.palette.dragPreview.border,
                      borderRadius: `${spec.geometry.radiusPx}px`,
                    }}
                    className="pointer-events-none absolute right-1 left-1 z-10 border px-1.5 py-0.5 text-[10px] font-semibold opacity-90 shadow-md"
                  >
                    {formatVariantEventTime(
                      gridSlotToIso(day.dateKey, dragStartMin, range.timeZone),
                      range.timeZone,
                      use24HourLabels
                    )}
                  </div>
                ) : null}

                {items.map((item) => {
                  const isTimedDraggable =
                    eventDragEnabled && canDragMergedEventCard(item.event);
                  const isDraggingSource =
                    eventDragPreview?.sourceMergeKey === item.event.mergeKey;
                  return (
                    <EventCard
                      key={item.sliceKey}
                      event={item.event}
                      timeZone={range.timeZone}
                      variant="timed"
                      variantSpec={spec}
                      accountColorById={accountColorById}
                      heightPx={item.heightPx}
                      continuesBefore={item.continuesBefore}
                      continuesAfter={item.continuesAfter}
                      isDraggable={isTimedDraggable}
                      isDraggingSource={isDraggingSource}
                      isSelected={selectedEventKey === item.event.mergeKey}
                      isFocused={focusedEventKey === item.event.mergeKey}
                      onClick={interactionMode === "default" ? onSelectEvent : undefined}
                      onDoubleClick={
                        interactionMode === "default" ? onEventDoubleClick : undefined
                      }
                      onPointerDown={
                        interactionMode === "default"
                          ? (ev, pointerEv) =>
                              beginTimeGridEventGesture("timed", ev, pointerEv, {
                                initialDateKey: day.dateKey,
                              })
                          : undefined
                      }
                      style={{
                        top: `${item.topPx}px`,
                        height: `${item.heightPx}px`,
                        left: `calc(${item.leftPct}% + 2px)`,
                        width: `calc(${item.widthPct}% - 4px)`,
                      }}
                    />
                  );
                })}

                {/* V8, V9, V10 & V★: True Timestamp Conflict Interference Rail */}
                {spec.availability.showConflictRail && sem && sem.conflicts.length > 0 ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-0 right-0 bottom-0 z-[25] w-[4px]"
                  >
                    {sem.conflicts.map((conf, cIdx) => (
                      <div
                        key={`conf-${cIdx}`}
                        data-conflict-rail="true"
                        style={{
                          top: `${(conf.topMinutes / 60) * hourHeightPx}px`,
                          height: `${Math.max(6, (conf.durationMinutes / 60) * hourHeightPx)}px`,
                          backgroundImage: `repeating-linear-gradient(-45deg, ${spec.availability.conflictPrimaryColor}, ${spec.availability.conflictPrimaryColor} 3px, ${spec.availability.conflictSecondaryColor} 3px, ${spec.availability.conflictSecondaryColor} 6px)`,
                        }}
                        className="absolute inset-x-0 rounded-l-[1px]"
                      />
                    ))}
                  </div>
                ) : null}

                {eventDragPreview?.kind === "timed"
                  ? previewSlices.map((previewSlice) => {
                      const primaryHex = normalizeHexColor(
                        previewSlice.event.primaryColorHex
                      );
                      const isMicroPreview = previewSlice.heightPx < 20;
                      const isCompactPreview = previewSlice.heightPx < 36;
                      return (
                        <div
                          key={`drag-preview-${previewSlice.sliceKey}`}
                          data-event-drag-preview="true"
                          data-preview-time-range={eventDragPreview.timeRangeLabel}
                          style={
                            isClassic
                              ? {
                                  top: `${previewSlice.topPx}px`,
                                  height: `${previewSlice.heightPx}px`,
                                  left: "2px",
                                  right: "2px",
                                  backgroundColor: hexToRgba(primaryHex, 0.36),
                                  borderColor: primaryHex,
                                  borderLeftWidth: "3px",
                                }
                              : {
                                  top: `${previewSlice.topPx}px`,
                                  height: `${previewSlice.heightPx}px`,
                                  left: "2px",
                                  right: "2px",
                                  backgroundColor: spec.palette.dragPreview.fill,
                                  color: spec.palette.dragPreview.ink,
                                  borderColor: spec.palette.dragPreview.border,
                                  borderLeftWidth: "3px",
                                  borderRadius: `${spec.geometry.radiusPx}px`,
                                }
                          }
                          className={`pointer-events-none absolute z-40 flex overflow-hidden border px-1 text-left shadow-2xl ${
                            isMicroPreview
                              ? "items-center justify-between py-0 leading-none"
                              : "flex-col justify-start px-1.5 py-0.5"
                          } ${
                            isClassic
                              ? "rounded-[5px] text-white shadow-black/80 ring-2 ring-white/90"
                              : ""
                          }`}
                        >
                          <div className="flex w-full min-w-0 items-center justify-between gap-1">
                            <span
                              className={`truncate font-semibold ${
                                isMicroPreview ? "text-[10.5px] leading-none" : "text-[11px] leading-tight"
                              }`}
                            >
                              {previewSlice.event.title || "(No title)"}
                            </span>
                            {isCompactPreview ? (
                              <span
                                className="shrink-0 font-mono text-[10px] font-semibold"
                                style={{
                                  color: isClassic
                                    ? "rgba(255,255,255,0.95)"
                                    : spec.palette.dragPreview.metaInk,
                                }}
                              >
                                {eventDragPreview.timeRangeLabel}
                              </span>
                            ) : null}
                          </div>
                          {!isCompactPreview ? (
                            <span
                              className="mt-0.5 truncate font-mono text-[10px] font-semibold leading-tight"
                              style={{
                                color: isClassic
                                  ? "rgba(255,255,255,0.95)"
                                  : spec.palette.dragPreview.metaInk,
                              }}
                            >
                              {eventDragPreview.timeRangeLabel}
                            </span>
                          ) : null}
                        </div>
                      );
                    })
                  : null}

                {renderDayOverlay ? renderDayOverlay(day, hourHeightPx) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
