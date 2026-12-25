import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  ALL_DAY_COLLAPSE_THRESHOLD,
  computeAllDayBannerLayout,
  computeCurrentTimeScrollTop,
  computeDayScheduleSemantics,
  computeTimedEventLayout,
  DEFAULT_FALLBACK_SCROLL_HOUR,
  DEFAULT_HOUR_HEIGHT_PX,
  type DateHorizonRange,
  formatVariantEventTime,
  gridSlotToIso,
  hexToRgba,
  isCurrentTimeLineInView,
  normalizeHexColor,
  resolveCurrentTimeTopPx,
  resolveTimeGridGesture,
  type ScrollCurrentTimeRequest,
} from "@/client/layout";
import {
  addDaysToDateKey,
  computeWorkingHourOverlap,
  getTimezoneAbbreviation,
} from "@/client/slots/timezones";
import type { MergedCalendarEvent, TimeSlotRange } from "@/types/calendar";
import type { MobileSlotsSession } from "../hooks/useMobileSlotsSession";
import {
  type BannerStripViewportMetrics,
  type EventCardTouchResponderProps,
  resolveTimeGridTouchCoordinate,
  type TimeGridViewportMetrics,
  type TouchDragSurface,
  type TouchEventDragPreview,
} from "../hooks/useTouchEventDrag";
import { computeMobileDaySlotSlices } from "../state/slotsHelpers";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeHourBand,
  resolveNativeTodayHeaderTokens,
} from "../theme/nativeTheme";
import { MobileEventCard } from "./MobileEventCard";
import {
  MobileTimezoneGutterBody,
  MobileTimezoneGutterHeader,
  resolveMobileGutterColumnWidths,
} from "./MobileTimezoneGutter";

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const BANNER_ROW_HEIGHT_PT = 25;
const DEFAULT_PRIMARY_GUTTER_WIDTH_PT = 44;
const EMPTY_SLOT_HOLD_MS = 230;
const SLOTS_MODE_HOLD_MS = 180;
const SLOT_STEP_MINUTES = 15;
const DEFAULT_SLOT_DURATION_MINUTES = 30;
const HALFTONE_DOT_OFFSETS = [8, 28, 48, 68, 88] as const;

const NOOP_CARD_TOUCH_HANDLERS: EventCardTouchResponderProps = {
  onStartShouldSetResponder: () => false,
  onMoveShouldSetResponder: () => false,
  onResponderTerminationRequest: () => true,
  onResponderGrant: () => {},
  onResponderMove: () => {},
  onResponderRelease: () => {},
  onResponderTerminate: () => {},
};

function formatPrimaryRulerHour(hour: number, use24Hour: boolean): string {
  if (hour === 0) return "";
  if (use24Hour) {
    return `${String(hour).padStart(2, "0")}:00`;
  }
  if (hour < 12) return `${hour}a`;
  if (hour === 12) return "12p";
  return `${hour - 12}p`;
}

function formatOpenDurationBadge(minutes: number): string {
  const rounded = Math.round(minutes);
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m open`;
  if (h > 0) return `${h}h open`;
  return `${m}m open`;
}

function snapSlotMinute(rawMinute: number, stepMinutes = SLOT_STEP_MINUTES): number {
  const clamped = Math.max(0, Math.min(1440 - stepMinutes, rawMinute));
  return Math.floor(clamped / stepMinutes) * stepMinutes;
}

export interface MobileTimeGridProps {
  theme: NativeThemeEdition;
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
  rawEventsForSemantics?: readonly MergedCalendarEvent[];
  accountColorById?: ReadonlyMap<string, string>;
  hourHeightPx?: number;
  nowMs: number;
  isSyncing: boolean;
  timezoneGutterOpen: boolean;
  displayTimeZones: readonly string[];
  syncedWindowStartMs?: number | null;
  syncedWindowEndMs?: number | null;
  selectedEventKey?: string | null;
  focusedEventKey?: string | null;
  slotsSession?: MobileSlotsSession;
  scrollCurrentTimeRequest?: ScrollCurrentTimeRequest;
  isEventDragging: boolean;
  eventDragPreview: TouchEventDragPreview | null;
  createEventTouchHandlers: (params: {
    surface: TouchDragSurface;
    event: MergedCalendarEvent;
    initialDateKey: string;
    trackIndex?: number;
    onTap?: (event: MergedCalendarEvent) => void;
  }) => EventCardTouchResponderProps;
  onNotifyParentScrollBegin: () => void;
  onRegisterViewportAccessors?: (accessors: {
    getTimeGridMetrics: () => TimeGridViewportMetrics | null;
    getBannerStripMetrics: () => BannerStripViewportMetrics | null;
    autoScrollBy: (deltaY: number) => void;
  }) => void;
  onRefreshSync: () => void;
  onStepHorizon: (direction: -1 | 1) => void;
  onSelectEvent: (event: MergedCalendarEvent) => void;
  onOpenQuickCreateDraft: (slotRange: TimeSlotRange, isAllDay: boolean) => void;
  onRemoveTimeZone?: (timeZone: string) => void;
  onOpenTimezonePicker?: () => void;
  onSlotDragPillChange?: (
    pill: { pageX: number; pageY: number; title: string; label: string } | null,
  ) => void;
  onTimelineReady?: (metrics: {
    timelineHeight: number;
    dayCount: number;
  }) => void;
}

interface ActiveEmptySlotSweep {
  dayIndex: number;
  dateKey: string;
  anchorMinute: number;
  currentMinute: number;
  moved: boolean;
}

export function MobileTimeGrid({
  theme,
  range,
  events,
  rawEventsForSemantics,
  accountColorById,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  nowMs,
  isSyncing,
  timezoneGutterOpen,
  displayTimeZones,
  syncedWindowStartMs = null,
  syncedWindowEndMs = null,
  selectedEventKey,
  focusedEventKey,
  slotsSession,
  scrollCurrentTimeRequest,
  isEventDragging,
  eventDragPreview,
  createEventTouchHandlers,
  onNotifyParentScrollBegin,
  onRegisterViewportAccessors,
  onRefreshSync,
  onStepHorizon,
  onSelectEvent,
  onOpenQuickCreateDraft,
  onRemoveTimeZone,
  onOpenTimezonePicker,
  onSlotDragPillChange,
  onTimelineReady,
}: MobileTimeGridProps) {
  const isClassic = theme.renderMode === "classic-translucent";
  const totalGridHeightPx = 24 * hourHeightPx;
  const isSlotsMode = Boolean(slotsSession?.active);
  const slotsSessionRef = useRef(slotsSession);
  slotsSessionRef.current = slotsSession;

  const scrollViewRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const scrollWrapRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const columnsWrapRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const bannerStripRef = useRef<React.ComponentRef<typeof View> | null>(null);

  const [allDayExpanded, setAllDayExpanded] = useState(false);
  const [scrollViewportHeight, setScrollViewportHeight] = useState(0);
  const [activeSlotSweep, setActiveSlotSweep] = useState<ActiveEmptySlotSweep | null>(
    null,
  );

  const scrollYRef = useRef(0);
  const scrollViewportHeightRef = useRef(0);
  const scrollTopWinYRef = useRef(0);
  const columnsLeftWinXRef = useRef(0);
  const columnsWidthRef = useRef(300);
  const bannerLeftWinXRef = useRef(0);
  const bannerWidthRef = useRef(300);

  const hasAutoScrolledRef = useRef(false);
  const userManuallyScrolledRef = useRef(false);
  const wasNowInViewRef = useRef(false);
  const lastProgrammaticScrollYRef = useRef<number | null>(null);
  const lastScrollReqSeqRef = useRef(0);
  const prevTodayColDateKeyRef = useRef<string | null>(null);

  const refreshWindowMeasurements = useCallback(() => {
    scrollWrapRef.current?.measureInWindow((_x, y, _w, h) => {
      if (Number.isFinite(y)) scrollTopWinYRef.current = y;
      if (Number.isFinite(h) && h > 0) scrollViewportHeightRef.current = h;
    });
    columnsWrapRef.current?.measureInWindow((x, _y, w) => {
      if (Number.isFinite(x)) columnsLeftWinXRef.current = x;
      if (Number.isFinite(w) && w > 0) columnsWidthRef.current = w;
    });
    bannerStripRef.current?.measureInWindow((x, _y, w) => {
      if (Number.isFinite(x)) bannerLeftWinXRef.current = x;
      if (Number.isFinite(w) && w > 0) bannerWidthRef.current = w;
    });
  }, []);

  const rangeDaysRef = useRef(range.days);
  rangeDaysRef.current = range.days;
  const hourHeightRef = useRef(hourHeightPx);
  hourHeightRef.current = hourHeightPx;

  useEffect(() => {
    onRegisterViewportAccessors?.({
      getTimeGridMetrics: () => {
        refreshWindowMeasurements();
        return {
          columnsLeftWinX: columnsLeftWinXRef.current,
          columnsWidth: columnsWidthRef.current,
          scrollTopWinY: scrollTopWinYRef.current,
          scrollViewportHeight: scrollViewportHeightRef.current,
          scrollY: scrollYRef.current,
          hourHeightPx: hourHeightRef.current,
          days: rangeDaysRef.current,
        };
      },
      getBannerStripMetrics: () => {
        refreshWindowMeasurements();
        return {
          stripLeftWinX: bannerLeftWinXRef.current,
          stripWidth: bannerWidthRef.current,
          days: rangeDaysRef.current,
        };
      },
      autoScrollBy: (deltaY: number) => {
        const maxScroll = Math.max(
          0,
          24 * hourHeightRef.current - scrollViewportHeightRef.current,
        );
        const nextY = Math.max(0, Math.min(maxScroll, scrollYRef.current + deltaY));
        if (Math.abs(nextY - scrollYRef.current) >= 0.5) {
          scrollYRef.current = nextY;
          scrollViewRef.current?.scrollTo({ y: nextY, animated: false });
        }
      },
    });
  }, [onRegisterViewportAccessors, refreshWindowMeasurements]);

  const gutterOverlap = useMemo(
    () =>
      timezoneGutterOpen
        ? computeWorkingHourOverlap(displayTimeZones, range.anchorDateKey)
        : undefined,
    [displayTimeZones, range.anchorDateKey, timezoneGutterOpen],
  );

  const gutterWidthPt = timezoneGutterOpen
    ? resolveMobileGutterColumnWidths(
        gutterOverlap?.timeZones.length ?? displayTimeZones.length,
      ).totalWidth
    : DEFAULT_PRIMARY_GUTTER_WIDTH_PT;

  const bannerLayout = useMemo(
    () => computeAllDayBannerLayout(events, range.days, range.timeZone),
    [events, range.days, range.timeZone],
  );

  const timedLayoutsByDay = useMemo(
    () =>
      range.days.map((day, idx) =>
        computeTimedEventLayout(events, day, idx, {
          hourHeightPx,
          timeZone: range.timeZone,
        }),
      ),
    [events, hourHeightPx, range.days, range.timeZone],
  );

  const committedSlotSlicesByDay = useMemo(() => {
    if (!isSlotsMode || !slotsSession || slotsSession.effectiveSlots.length === 0) {
      return null;
    }
    return range.days.map((day) =>
      computeMobileDaySlotSlices(
        slotsSession.effectiveSlots,
        day.dateKey,
        range.timeZone,
        hourHeightPx,
      ),
    );
  }, [
    hourHeightPx,
    isSlotsMode,
    range.days,
    range.timeZone,
    slotsSession,
  ]);

  const previewSlotSlicesByDay = useMemo(() => {
    if (!isSlotsMode || !slotsSession || slotsSession.previewSlots.length === 0) {
      return null;
    }
    return range.days.map((day) =>
      computeMobileDaySlotSlices(
        slotsSession.previewSlots,
        day.dateKey,
        range.timeZone,
        hourHeightPx,
      ),
    );
  }, [
    hourHeightPx,
    isSlotsMode,
    range.days,
    range.timeZone,
    slotsSession,
  ]);

  const timedDragPreviewSlicesByDay = useMemo(() => {
    if (!eventDragPreview || eventDragPreview.kind !== "timed") {
      return null;
    }
    return range.days.map((day, idx) =>
      computeTimedEventLayout([eventDragPreview.previewEvent], day, idx, {
        hourHeightPx,
        timeZone: range.timeZone,
      }),
    );
  }, [eventDragPreview, hourHeightPx, range.days, range.timeZone]);

  const bannerDragPreviewItem = useMemo(() => {
    if (
      !eventDragPreview ||
      eventDragPreview.kind !== "day-shift" ||
      eventDragPreview.surface !== "banner"
    ) {
      return null;
    }
    const layout = computeAllDayBannerLayout(
      [eventDragPreview.previewEvent],
      range.days,
      range.timeZone,
    );
    return layout.items[0] ?? null;
  }, [eventDragPreview, range.days, range.timeZone]);

  const semanticsEvents = rawEventsForSemantics ?? events;
  const needsSemantics =
    theme.availability.freeChamberThresholdMinutes > 0 ||
    theme.availability.showRileyDayRail ||
    theme.availability.showConflictRail ||
    theme.availability.showHeader24hSpectrum;

  const daySemantics = useMemo(() => {
    if (!needsSemantics) return null;
    return range.days.map((day) =>
      computeDayScheduleSemantics(semanticsEvents, day, range.timeZone),
    );
  }, [needsSemantics, range.days, range.timeZone, semanticsEvents]);

  const shouldCollapseBanners =
    bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD && !allDayExpanded;
  const visibleTrackLimit = shouldCollapseBanners
    ? ALL_DAY_COLLAPSE_THRESHOLD
    : bannerLayout.trackCount;
  const hiddenBannerCount = shouldCollapseBanners
    ? bannerLayout.items.filter((item) => item.trackIndex >= visibleTrackLimit).length
    : 0;
  const visibleBanners = shouldCollapseBanners
    ? bannerLayout.items.filter((item) => item.trackIndex < visibleTrackLimit)
    : bannerLayout.items;

  const bannerStripHeightPt =
    visibleTrackLimit > 0
      ? visibleTrackLimit * BANNER_ROW_HEIGHT_PT +
        6 +
        (bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? 20 : 0)
      : 0;

  const { todayColIndex, currentTimeTopPx } = useMemo(
    () => resolveCurrentTimeTopPx(range, nowMs, hourHeightPx),
    [hourHeightPx, nowMs, range],
  );
  const todayColDateKey =
    todayColIndex >= 0 ? (range.days[todayColIndex]?.dateKey ?? null) : null;

  const applyProgrammaticScroll = useCallback((targetY: number, animated = false) => {
    const clampedY = Math.max(0, Math.round(targetY));
    lastProgrammaticScrollYRef.current = clampedY;
    scrollYRef.current = clampedY;
    wasNowInViewRef.current = true;
    scrollViewRef.current?.scrollTo({ y: clampedY, animated });
  }, []);

  // Auto-scroll current-time line into view on initial layout & across midnight day rollover.
  useEffect(() => {
    if (scrollViewportHeight <= 0 || isEventDragging || activeSlotSweep !== null) {
      return;
    }

    const midnightAdvancedToday =
      prevTodayColDateKeyRef.current !== null &&
      todayColDateKey !== null &&
      prevTodayColDateKeyRef.current !== todayColDateKey;
    prevTodayColDateKeyRef.current = todayColDateKey;

    if (currentTimeTopPx !== null) {
      if (!hasAutoScrolledRef.current || midnightAdvancedToday) {
        hasAutoScrolledRef.current = true;
        userManuallyScrolledRef.current = false;
        applyProgrammaticScroll(
          computeCurrentTimeScrollTop({
            currentTimeTopPx,
            hourHeightPx,
            totalGridHeightPx,
            clientHeightPx: scrollViewportHeight,
            stickyHeaderHeightPx: 0,
          }),
          midnightAdvancedToday,
        );
        return;
      }

      if (!userManuallyScrolledRef.current || wasNowInViewRef.current) {
        const inView = isCurrentTimeLineInView({
          currentTimeTopPx,
          scrollTopPx: scrollYRef.current,
          hourHeightPx,
          totalGridHeightPx,
          clientHeightPx: scrollViewportHeight,
          stickyHeaderHeightPx: 0,
        });
        if (!inView) {
          applyProgrammaticScroll(
            computeCurrentTimeScrollTop({
              currentTimeTopPx,
              hourHeightPx,
              totalGridHeightPx,
              clientHeightPx: scrollViewportHeight,
              stickyHeaderHeightPx: 0,
            }),
          );
        }
      }
      return;
    }

    if (!hasAutoScrolledRef.current) {
      hasAutoScrolledRef.current = true;
      const fallbackTop = Math.max(
        0,
        (DEFAULT_FALLBACK_SCROLL_HOUR - 0.5) * hourHeightPx,
      );
      applyProgrammaticScroll(fallbackTop);
      wasNowInViewRef.current = false;
    }
  }, [
    activeSlotSweep,
    applyProgrammaticScroll,
    currentTimeTopPx,
    hourHeightPx,
    isEventDragging,
    scrollViewportHeight,
    todayColDateKey,
    totalGridHeightPx,
  ]);

  // Explicit scroll-to-now requests (Today tap -> "center", view switch -> "if-out-of-view").
  useEffect(() => {
    if (
      !scrollCurrentTimeRequest ||
      scrollViewportHeight <= 0 ||
      isEventDragging ||
      activeSlotSweep !== null
    ) {
      return;
    }
    if (scrollCurrentTimeRequest.seq === lastScrollReqSeqRef.current) {
      return;
    }
    lastScrollReqSeqRef.current = scrollCurrentTimeRequest.seq;

    if (currentTimeTopPx === null) {
      return;
    }
    const alreadyInView = isCurrentTimeLineInView({
      currentTimeTopPx,
      scrollTopPx: scrollYRef.current,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx: scrollViewportHeight,
      stickyHeaderHeightPx: 0,
    });
    if (scrollCurrentTimeRequest.mode === "center" || !alreadyInView) {
      hasAutoScrolledRef.current = true;
      userManuallyScrolledRef.current = false;
      applyProgrammaticScroll(
        computeCurrentTimeScrollTop({
          currentTimeTopPx,
          hourHeightPx,
          totalGridHeightPx,
          clientHeightPx: scrollViewportHeight,
          stickyHeaderHeightPx: 0,
        }),
        true,
      );
    }
  }, [
    activeSlotSweep,
    applyProgrammaticScroll,
    currentTimeTopPx,
    hourHeightPx,
    isEventDragging,
    scrollCurrentTimeRequest,
    scrollViewportHeight,
    totalGridHeightPx,
  ]);

  // Empty-slot tap & hold-vertical-sweep state machine
  const emptyTouchRef = useRef<{
    dayIndex: number;
    dateKey: string;
    startPageX: number;
    startPageY: number;
    lastPageX: number;
    lastPageY: number;
    anchorMinute: number;
    engaged: boolean;
    maxDist: number;
    lastSnappedMinute: number;
    lastSweepDayIndex: number;
    slotsModeAtGrant: boolean;
  } | null>(null);
  const emptyHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearEmptyHoldTimer = () => {
    if (emptyHoldTimerRef.current !== null) {
      clearTimeout(emptyHoldTimerRef.current);
      emptyHoldTimerRef.current = null;
    }
  };

  const cancelEmptySlotGesture = useCallback(() => {
    clearEmptyHoldTimer();
    const wasSlots = Boolean(emptyTouchRef.current?.slotsModeAtGrant);
    emptyTouchRef.current = null;
    setActiveSlotSweep(null);
    onSlotDragPillChange?.(null);
    if (wasSlots) {
      slotsSessionRef.current?.cancelSweep();
    }
  }, [onSlotDragPillChange]);

  useEffect(() => {
    return () => {
      clearEmptyHoldTimer();
    };
  }, []);

  const computeMinuteFromPageY = useCallback(
    (pageY: number): number => {
      const yInTimeline = pageY - scrollTopWinYRef.current + scrollYRef.current;
      return snapSlotMinute((yInTimeline / hourHeightPx) * 60, SLOT_STEP_MINUTES);
    },
    [hourHeightPx],
  );

  const isGestureLocked =
    isEventDragging ||
    activeSlotSweep !== null ||
    Boolean(slotsSession?.isSweeping);
  const isGestureLockedRef = useRef(isGestureLocked);
  isGestureLockedRef.current = isGestureLocked;
  const onStepHorizonRef = useRef(onStepHorizon);
  onStepHorizonRef.current = onStepHorizon;

  // Horizontal swipe paging across horizons when no drag is locked
  const swipePanResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gs) => {
          if (isGestureLockedRef.current) return false;
          const absDx = Math.abs(gs.dx);
          const absDy = Math.abs(gs.dy);
          return absDx > 24 && absDx > absDy * 1.65;
        },
        onPanResponderGrant: () => {
          cancelEmptySlotGesture();
          onNotifyParentScrollBegin();
        },
        onPanResponderRelease: (_evt, gs) => {
          if (isGestureLockedRef.current) return;
          if (Math.abs(gs.dx) >= 52 || (Math.abs(gs.vx) >= 0.45 && Math.abs(gs.dx) >= 28)) {
            void Haptics.selectionAsync().catch(() => {});
            onStepHorizonRef.current(gs.dx < 0 ? 1 : -1);
          }
        },
      }),
    [cancelEmptySlotGesture, onNotifyParentScrollBegin],
  );

  const handleScroll = (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const nextY = ev.nativeEvent.contentOffset.y;
    scrollYRef.current = nextY;
    if (
      lastProgrammaticScrollYRef.current !== null &&
      Math.abs(nextY - lastProgrammaticScrollYRef.current) <= 4
    ) {
      return;
    }
    lastProgrammaticScrollYRef.current = null;
    userManuallyScrolledRef.current = true;
    if (currentTimeTopPx !== null && scrollViewportHeightRef.current > 0) {
      wasNowInViewRef.current = isCurrentTimeLineInView({
        currentTimeTopPx,
        scrollTopPx: nextY,
        hourHeightPx,
        totalGridHeightPx,
        clientHeightPx: scrollViewportHeightRef.current,
        stickyHeaderHeightPx: 0,
      });
    }
  };

  const handleScrollViewportLayout = (ev: LayoutChangeEvent) => {
    const { height } = ev.nativeEvent.layout;
    if (height > 0) {
      scrollViewportHeightRef.current = height;
      setScrollViewportHeight(height);
      refreshWindowMeasurements();
    }
  };

  const handleEmptyColumnGrant = (
    dayIndex: number,
    dateKey: string,
    ev: GestureResponderEvent,
  ) => {
    if (isEventDragging) return;
    refreshWindowMeasurements();
    const { pageX, pageY, locationY } = ev.nativeEvent;
    const anchorMinute = Number.isFinite(locationY)
      ? snapSlotMinute((locationY / hourHeightPx) * 60, SLOT_STEP_MINUTES)
      : computeMinuteFromPageY(pageY);

    const slotsModeAtGrant = Boolean(slotsSessionRef.current?.active);

    emptyTouchRef.current = {
      dayIndex,
      dateKey,
      startPageX: pageX,
      startPageY: pageY,
      lastPageX: pageX,
      lastPageY: pageY,
      anchorMinute,
      engaged: false,
      maxDist: 0,
      lastSnappedMinute: anchorMinute,
      lastSweepDayIndex: dayIndex,
      slotsModeAtGrant,
    };

    clearEmptyHoldTimer();
    emptyHoldTimerRef.current = setTimeout(
      () => {
        emptyHoldTimerRef.current = null;
        const cur = emptyTouchRef.current;
        if (!cur || cur.engaged || isGestureLockedRef.current) return;
        cur.engaged = true;

        if (cur.slotsModeAtGrant && slotsSessionRef.current?.active) {
          slotsSessionRef.current.beginSweep(cur.dayIndex, cur.anchorMinute);
          return;
        }

        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        setActiveSlotSweep({
          dayIndex: cur.dayIndex,
          dateKey: cur.dateKey,
          anchorMinute: cur.anchorMinute,
          currentMinute: cur.anchorMinute,
          moved: false,
        });
        const gesture = resolveTimeGridGesture({
          dateKey: cur.dateKey,
          timeZone: range.timeZone,
          anchorMinute: cur.anchorMinute,
          releaseMinute: cur.anchorMinute,
          moved: true,
          slotStepMinutes: SLOT_STEP_MINUTES,
          defaultSlotDurationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
        });
        onSlotDragPillChange?.({
          pageX: cur.lastPageX,
          pageY: cur.lastPageY,
          title: "New Event",
          label: `${formatVariantEventTime(
            gesture.slot.startIso,
            range.timeZone,
            theme.typography.use24HourLabels,
          )} – ${formatVariantEventTime(
            gesture.slot.endIso,
            range.timeZone,
            theme.typography.use24HourLabels,
          )}`,
        });
      },
      slotsModeAtGrant ? SLOTS_MODE_HOLD_MS : EMPTY_SLOT_HOLD_MS,
    );
  };

  const handleEmptyColumnMove = (ev: GestureResponderEvent) => {
    const cur = emptyTouchRef.current;
    if (!cur) return;
    const { pageX, pageY } = ev.nativeEvent;
    cur.lastPageX = pageX;
    cur.lastPageY = pageY;

    if (!cur.engaged) {
      const dist = Math.hypot(pageX - cur.startPageX, pageY - cur.startPageY);
      cur.maxDist = Math.max(cur.maxDist, dist);
      if (dist > 10) {
        clearEmptyHoldTimer();
      }
      return;
    }

    if (cur.slotsModeAtGrant && slotsSessionRef.current?.active) {
      const coord = resolveTimeGridTouchCoordinate(pageX, pageY, {
        columnsLeftWinX: columnsLeftWinXRef.current,
        columnsWidth: columnsWidthRef.current,
        scrollTopWinY: scrollTopWinYRef.current,
        scrollViewportHeight: scrollViewportHeightRef.current,
        scrollY: scrollYRef.current,
        hourHeightPx: hourHeightRef.current,
        days: rangeDaysRef.current,
      });
      if (!coord) return;
      if (coord.autoScrollStepY !== 0) {
        const maxScroll = Math.max(
          0,
          24 * hourHeightRef.current - scrollViewportHeightRef.current,
        );
        const nextY = Math.max(
          0,
          Math.min(maxScroll, scrollYRef.current + coord.autoScrollStepY),
        );
        if (Math.abs(nextY - scrollYRef.current) >= 0.5) {
          scrollYRef.current = nextY;
          scrollViewRef.current?.scrollTo({ y: nextY, animated: false });
        }
      }
      const snapped = snapSlotMinute(coord.pointerMinute, SLOT_STEP_MINUTES);
      if (
        snapped !== cur.lastSnappedMinute ||
        coord.dayIndex !== cur.lastSweepDayIndex
      ) {
        cur.lastSnappedMinute = snapped;
        cur.lastSweepDayIndex = coord.dayIndex;
        void Haptics.selectionAsync().catch(() => {});
      }
      slotsSessionRef.current.updateSweep(coord.dayIndex, snapped);
      return;
    }

    const snapped = computeMinuteFromPageY(pageY);
    if (snapped !== cur.lastSnappedMinute) {
      cur.lastSnappedMinute = snapped;
      void Haptics.selectionAsync().catch(() => {});
    }
    setActiveSlotSweep({
      dayIndex: cur.dayIndex,
      dateKey: cur.dateKey,
      anchorMinute: cur.anchorMinute,
      currentMinute: snapped,
      moved: snapped !== cur.anchorMinute,
    });
    const gesture = resolveTimeGridGesture({
      dateKey: cur.dateKey,
      timeZone: range.timeZone,
      anchorMinute: cur.anchorMinute,
      releaseMinute: snapped,
      moved: true,
      slotStepMinutes: SLOT_STEP_MINUTES,
      defaultSlotDurationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
    });
    onSlotDragPillChange?.({
      pageX,
      pageY,
      title: "New Event",
      label: `${formatVariantEventTime(
        gesture.slot.startIso,
        range.timeZone,
        theme.typography.use24HourLabels,
      )} – ${formatVariantEventTime(
        gesture.slot.endIso,
        range.timeZone,
        theme.typography.use24HourLabels,
      )}`,
    });
  };

  const handleEmptyColumnRelease = () => {
    clearEmptyHoldTimer();
    const cur = emptyTouchRef.current;
    emptyTouchRef.current = null;
    setActiveSlotSweep(null);
    onSlotDragPillChange?.(null);
    if (!cur || isEventDragging) return;

    if (cur.slotsModeAtGrant) {
      if (!cur.engaged) {
        if (cur.maxDist <= 10) {
          slotsSessionRef.current?.tapColumnAtMinute(cur.dateKey, cur.anchorMinute);
        }
      } else {
        slotsSessionRef.current?.finishSweep(
          cur.lastSweepDayIndex,
          cur.lastSnappedMinute,
        );
      }
      return;
    }

    if (!cur.engaged) {
      if (cur.maxDist <= 10) {
        void Haptics.selectionAsync().catch(() => {});
        const tapResult = resolveTimeGridGesture({
          dateKey: cur.dateKey,
          timeZone: range.timeZone,
          anchorMinute: cur.anchorMinute,
          releaseMinute: cur.anchorMinute,
          moved: false,
          slotStepMinutes: SLOT_STEP_MINUTES,
          defaultSlotDurationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
        });
        onOpenQuickCreateDraft(tapResult.slot, false);
      }
      return;
    }

    const sweepResult = resolveTimeGridGesture({
      dateKey: cur.dateKey,
      timeZone: range.timeZone,
      anchorMinute: cur.anchorMinute,
      releaseMinute: cur.lastSnappedMinute,
      moved: true,
      slotStepMinutes: SLOT_STEP_MINUTES,
      defaultSlotDurationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
    });
    onOpenQuickCreateDraft(sweepResult.slot, false);
  };

  const todayHeaderTokens = useMemo(
    () => resolveNativeTodayHeaderTokens(theme),
    [theme],
  );
  const primaryAbbr = useMemo(
    () => getTimezoneAbbreviation(range.timeZone, range.rangeStartMs, "generic"),
    [range.rangeStartMs, range.timeZone],
  );

  const isDayCoveredBySync = (dayStartMs: number, nextDayStartMs: number): boolean => {
    if (syncedWindowStartMs === null || syncedWindowEndMs === null) {
      return true;
    }
    return dayStartMs >= syncedWindowStartMs && nextDayStartMs <= syncedWindowEndMs;
  };

  return (
    <View
      testID="mobile-time-grid"
      style={[styles.root, { backgroundColor: theme.canvas.gridBg }]}
      {...swipePanResponder.panHandlers}
    >
      {/* Pinned Top Section: Gutter Header + Sticky Day Headers + Collapsible All-Day Track */}
      <View
        style={[
          styles.pinnedHeaderWrap,
          {
            backgroundColor: theme.canvas.stickyDayHeaderBg,
            borderBottomColor: theme.canvas.headerBorder,
          },
        ]}
      >
        <View style={styles.headerTopSplit}>
          {/* Top-Left Gutter Cell */}
          <View
            style={[
              styles.gutterHeaderCell,
              {
                width: gutterWidthPt,
                borderRightColor: theme.canvas.headerBorder,
              },
            ]}
          >
            {timezoneGutterOpen ? (
              <MobileTimezoneGutterHeader
                theme={theme}
                timeZones={displayTimeZones}
                referenceDateYmd={range.anchorDateKey}
                overlap={gutterOverlap}
                onRemoveTimeZone={onRemoveTimeZone}
                onOpenPicker={onOpenTimezonePicker}
              />
            ) : (
              <Pressable
                testID="compact-primary-tz-btn"
                accessibilityRole="button"
                accessibilityLabel={`Timezone ${range.timeZone}`}
                onPress={onOpenTimezonePicker}
                style={[
                  styles.compactTzHeader,
                  { minHeight: theme.typography.stickyHeaderHeight },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.compactTzAbbr,
                    {
                      color: theme.canvas.stickyDayHeaderMuted,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {primaryAbbr}
                </Text>
              </Pressable>
            )}
          </View>

          {/* Sticky Day Column Headers (All 12 Chromatic Editions + V10 24h Spectrum) */}
          <View style={styles.dayHeadersRow}>
            {range.days.map((day, dayIdx) => {
              const sem = daySemantics?.[dayIdx] ?? null;
              const covered = isDayCoveredBySync(day.dayStartMs, day.nextDayStartMs);
              const nowRatio =
                day.isToday && Number.isFinite(nowMs)
                  ? Math.max(
                      0,
                      Math.min(
                        1,
                        (nowMs - day.dayStartMs) /
                          Math.max(60_000, day.nextDayStartMs - day.dayStartMs),
                      ),
                    )
                  : null;
              const compactCols = range.days.length >= 5;

              return (
                <Pressable
                  key={day.dateKey}
                  testID={`timegrid-day-header-${day.dateKey}`}
                  accessibilityRole="button"
                  disabled={isSlotsMode}
                  onPress={() => {
                    if (isSlotsMode) return;
                    void Haptics.selectionAsync().catch(() => {});
                    onOpenQuickCreateDraft(
                      {
                        startIso: day.dateKey,
                        endIso: addDaysToDateKey(day.dateKey, 1),
                      },
                      true,
                    );
                  }}
                  style={[
                    styles.dayHeaderCell,
                    {
                      minHeight: theme.typography.stickyHeaderHeight,
                      borderLeftWidth: dayIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderLeftColor: theme.canvas.headerBorder,
                      backgroundColor: day.isToday
                        ? todayHeaderTokens.headerCellBg
                        : "transparent",
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.dayHeaderLabelWrap,
                      compactCols ? styles.dayHeaderVertical : styles.dayHeaderHorizontal,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: day.isToday
                          ? todayHeaderTokens.weekdayInk
                          : theme.canvas.stickyDayHeaderMuted,
                        fontFamily: theme.typography.weekday.fontFamily,
                        fontSize: compactCols
                          ? Math.max(9, theme.typography.weekday.fontSize - 1)
                          : theme.typography.weekday.fontSize,
                        fontWeight: theme.typography.weekday.fontWeight,
                        fontStyle: theme.typography.weekday.fontStyle,
                        letterSpacing: theme.typography.weekday.letterSpacing,
                        textTransform: theme.typography.weekday.textTransform,
                      }}
                    >
                      {compactCols ? day.weekdayShort.slice(0, 3) : day.weekdayShort}
                    </Text>

                    <View
                      style={[
                        day.isToday
                          ? {
                              backgroundColor: todayHeaderTokens.badgeBg,
                              borderRadius: todayHeaderTokens.badgeRadius,
                              paddingHorizontal: compactCols
                                ? Math.min(5, todayHeaderTokens.badgePadH)
                                : todayHeaderTokens.badgePadH,
                              paddingVertical: todayHeaderTokens.badgePadV,
                              borderWidth: todayHeaderTokens.badgeBorderWidth,
                              borderColor: todayHeaderTokens.badgeBorderColor,
                              ...(todayHeaderTokens.badgeShadow ?? {}),
                            }
                          : null,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: day.isToday
                            ? todayHeaderTokens.badgeInk
                            : theme.canvas.stickyDayHeaderInk,
                          fontFamily: theme.typography.dateHeaderFontFamily,
                          fontSize: compactCols
                            ? Math.min(15, theme.typography.dayNumberFontSize)
                            : Math.min(20, theme.typography.dayNumberFontSize),
                          fontWeight: theme.typography.dayNumberFontWeight,
                          letterSpacing: theme.typography.dayNumberLetterSpacing,
                        }}
                      >
                        {day.dayNumber}
                      </Text>
                    </View>
                  </View>

                  {/* V10 & V★ 24-Hour Horizon Spectrum Bar */}
                  {theme.availability.showHeader24hSpectrum && sem && covered ? (
                    <View
                      style={[
                        styles.spectrumBar,
                        {
                          backgroundColor: theme.isLightCanvas
                            ? "rgba(22, 19, 32, 0.12)"
                            : "rgba(92, 225, 230, 0.22)",
                        },
                      ]}
                    >
                      {sem.fullDaySegments.map((seg, sIdx) => {
                        if (seg.kind === "free") return null;
                        const segColor =
                          seg.kind === "conflict"
                            ? theme.availability.conflictPrimaryColor
                            : seg.primaryAccountId || seg.primaryColorHex
                              ? resolveNativeAccountChord(theme, {
                                  accountId: seg.primaryAccountId,
                                  fallbackColorHex: seg.primaryColorHex,
                                  accountColorById,
                                }).edge
                              : theme.availability.rileyOccupiedColor;
                        return (
                          <View
                            key={sIdx}
                            style={{
                              position: "absolute",
                              top: 0,
                              bottom: 0,
                              left: `${seg.startRatio * 100}%`,
                              width: `${Math.max(2, (seg.endRatio - seg.startRatio) * 100)}%`,
                              backgroundColor: segColor,
                            }}
                          />
                        );
                      })}
                      {nowRatio !== null ? (
                        <View
                          style={{
                            position: "absolute",
                            top: -1,
                            bottom: -1,
                            left: `${nowRatio * 100}%`,
                            width: 2,
                            backgroundColor: theme.currentTime.endpointBg,
                          }}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Collapsible All-Day & >=24h Multi-Day Banner Track */}
        {bannerLayout.trackCount > 0 ? (
          <View
            style={[
              styles.bannerSectionRow,
              {
                height: bannerStripHeightPt,
                borderTopColor: theme.canvas.headerBorder,
                backgroundColor: theme.canvas.gridBg,
              },
            ]}
          >
            <View
              style={[
                styles.bannerGutterLabelBox,
                {
                  width: gutterWidthPt,
                  borderRightColor: theme.canvas.headerBorder,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.allDayLabelText,
                  {
                    color: theme.canvas.stickyDayHeaderMuted,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                ALL
              </Text>
            </View>

            <View
              ref={bannerStripRef}
              onLayout={(e) => {
                bannerWidthRef.current = e.nativeEvent.layout.width;
                refreshWindowMeasurements();
              }}
              style={styles.bannerColumnsBox}
            >
              {/* Background Day Columns + Drop Highlights + Tap-to-Create All-Day */}
              <View style={styles.bannerBgGrid}>
                {range.days.map((day, idx) => {
                  const isDropDay =
                    eventDragPreview?.kind === "day-shift" &&
                    eventDragPreview.surface === "banner" &&
                    day.dateKey >= eventDragPreview.targetStartDateKey &&
                    day.dateKey < eventDragPreview.targetEndDateKeyExclusive;
                  return (
                    <Pressable
                      key={day.dateKey}
                      accessibilityRole="button"
                      disabled={isSlotsMode}
                      onPress={() => {
                        if (isSlotsMode) return;
                        void Haptics.selectionAsync().catch(() => {});
                        onOpenQuickCreateDraft(
                          {
                            startIso: day.dateKey,
                            endIso: addDaysToDateKey(day.dateKey, 1),
                          },
                          true,
                        );
                      }}
                      style={[
                        styles.flexOne,
                        {
                          borderLeftWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                          borderLeftColor: theme.seams.subSeamColor,
                          backgroundColor: isDropDay
                            ? hexToRgba(theme.canvas.focusRing, 0.16)
                            : "transparent",
                        },
                      ]}
                    />
                  );
                })}
              </View>

              {/* Spanning Banner Cards */}
              {visibleBanners.map((banner) => {
                const leftPct = (banner.startCol / range.days.length) * 100;
                const widthPct = (banner.spanCols / range.days.length) * 100;
                const topPt = 3 + banner.trackIndex * BANNER_ROW_HEIGHT_PT;
                const isDraggingSource =
                  eventDragPreview?.sourceMergeKey === banner.event.mergeKey;
                const initialDateKey =
                  range.days[banner.startCol]?.dateKey ?? range.anchorDateKey;

                return (
                  <View
                    key={banner.bannerKey}
                    style={{
                      position: "absolute",
                      top: topPt,
                      left: `${leftPct}%`,
                      width: `${widthPct}%`,
                      paddingHorizontal: 1.5,
                    }}
                  >
                    <MobileEventCard
                      event={banner.event}
                      timeZone={range.timeZone}
                      variant="banner"
                      theme={theme}
                      accountColorById={accountColorById}
                      continuesBefore={banner.continuesBefore}
                      continuesAfter={banner.continuesAfter}
                      isSelected={
                        selectedEventKey === banner.event.mergeKey ||
                        focusedEventKey === banner.event.mergeKey
                      }
                      isDraggingSource={isDraggingSource}
                      touchResponderProps={
                        isSlotsMode
                          ? NOOP_CARD_TOUCH_HANDLERS
                          : createEventTouchHandlers({
                              surface: "banner",
                              event: banner.event,
                              initialDateKey,
                              trackIndex: banner.trackIndex,
                              onTap: onSelectEvent,
                            })
                      }
                    />
                  </View>
                );
              })}

              {/* Snapped Banner Drag Preview */}
              {eventDragPreview?.kind === "day-shift" &&
              eventDragPreview.surface === "banner" &&
              bannerDragPreviewItem ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    top:
                      3 +
                      Math.min(
                        eventDragPreview.trackIndex,
                        Math.max(0, visibleTrackLimit - 1),
                      ) *
                        BANNER_ROW_HEIGHT_PT,
                    left: `${(bannerDragPreviewItem.startCol / range.days.length) * 100}%`,
                    width: `${(bannerDragPreviewItem.spanCols / range.days.length) * 100}%`,
                    paddingHorizontal: 1.5,
                  }}
                >
                  <View
                    style={[
                      styles.bannerDragPreviewBox,
                      {
                        backgroundColor: theme.palette.dragPreview.fill,
                        borderColor: theme.palette.dragPreview.border,
                        borderRadius: theme.cuff.borderRadius,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.dragPreviewTitle,
                        { color: theme.palette.dragPreview.ink },
                      ]}
                    >
                      {bannerDragPreviewItem.event.title || "(No title)"}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.dragPreviewMeta,
                        {
                          color: theme.palette.dragPreview.metaInk,
                          fontFamily: theme.typography.monoFontFamily,
                        },
                      ]}
                    >
                      {eventDragPreview.previewLabel}
                    </Text>
                  </View>
                </View>
              ) : null}

              {/* Expand / Collapse All-Day Toggle */}
              {bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? (
                <Pressable
                  testID="toggle-allday-collapse-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    setAllDayExpanded((prev) => !prev);
                  }}
                  style={[
                    styles.allDayCollapsePill,
                    { backgroundColor: theme.canvas.subtleBg },
                  ]}
                >
                  <Text
                    style={[
                      styles.allDayCollapseText,
                      { color: theme.canvas.appInk },
                    ]}
                  >
                    {allDayExpanded ? "Show less" : `+${hiddenBannerCount} more`}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>

      {/* 24-Hour Scrollable Timeline Body */}
      <View
        ref={scrollWrapRef}
        onLayout={handleScrollViewportLayout}
        style={styles.flexOne}
      >
        <ScrollView
          ref={scrollViewRef}
          keyboardShouldPersistTaps="handled"
          scrollEnabled={!isGestureLocked}
          scrollEventThrottle={16}
          onScroll={handleScroll}
          onScrollBeginDrag={() => {
            cancelEmptySlotGesture();
            onNotifyParentScrollBegin();
          }}
          refreshControl={
            <RefreshControl
              refreshing={isSyncing}
              tintColor={theme.canvas.ctaBg}
              onRefresh={onRefreshSync}
            />
          }
          showsVerticalScrollIndicator
        >
          <View style={[styles.timelineRow, { height: totalGridHeightPx }]}>
            {/* Left Gutter: 1-5 Timezone Gutter OR Compact Primary 24h Ruler */}
            <View
              style={[
                styles.gutterBodyWrap,
                {
                  width: gutterWidthPt,
                  borderRightColor: theme.canvas.gutterBorder,
                  backgroundColor: theme.canvas.gutterBg,
                },
              ]}
            >
              {timezoneGutterOpen ? (
                <MobileTimezoneGutterBody
                  theme={theme}
                  timeZones={displayTimeZones}
                  referenceDateYmd={range.anchorDateKey}
                  hourHeightPx={hourHeightPx}
                  overlap={gutterOverlap}
                />
              ) : (
                <View style={{ height: totalGridHeightPx }}>
                  {theme.hourBands.map((band) => (
                    <View
                      key={`pband-${band.startHour}`}
                      pointerEvents="none"
                      style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        top: band.startHour * hourHeightPx,
                        height: (band.endHour - band.startHour) * hourHeightPx,
                        backgroundColor: band.gutterBg,
                      }}
                    />
                  ))}
                  {HOURS.map((hour) => {
                    const label = formatPrimaryRulerHour(
                      hour,
                      theme.typography.use24HourLabels,
                    );
                    if (!label) return null;
                    const band = resolveNativeHourBand(theme, hour);
                    const isWork = hour >= 9 && hour < 18;
                    return (
                      <Text
                        key={hour}
                        style={[
                          styles.primaryRulerLabel,
                          {
                            top: hour * hourHeightPx - 6,
                            color: isWork
                              ? (band?.gutterInk ?? theme.canvas.gutterInk)
                              : (band?.gutterMuted ?? theme.canvas.gutterMuted),
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    );
                  })}
                </View>
              )}
            </View>

            {/* Right 24h Day Columns */}
            <View
              ref={columnsWrapRef}
              onLayout={(e) => {
                const { width, height } = e.nativeEvent.layout;
                columnsWidthRef.current = width;
                refreshWindowMeasurements();
                if (
                  width > 0 &&
                  height >= totalGridHeightPx &&
                  range.days.length > 0
                ) {
                  onTimelineReady?.({
                    timelineHeight: Math.round(height),
                    dayCount: range.days.length,
                  });
                }
              }}
              style={[styles.columnsContainer, { height: totalGridHeightPx }]}
            >
              {/* Diurnal HourBands (V7, V8, V9, V10, V★) */}
              {theme.hourBands.map((hb) => (
                <View
                  key={`hb-${hb.startHour}`}
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    top: hb.startHour * hourHeightPx,
                    height: (hb.endHour - hb.startHour) * hourHeightPx,
                    backgroundColor: hb.bg,
                  }}
                >
                  {hb.halftoneDot ? (
                    <View style={styles.hourBandHalftoneRow}>
                      {HALFTONE_DOT_OFFSETS.map((pct) => (
                        <View
                          key={pct}
                          style={{
                            width: 2,
                            height: 2,
                            borderRadius: 1,
                            backgroundColor: hb.halftoneDot ?? "transparent",
                          }}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}

              {/* Horizontal Hour & Half-Hour Seams */}
              <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                {HOURS.map((hour) => {
                  const band = resolveNativeHourBand(theme, hour);
                  return (
                    <React.Fragment key={hour}>
                      <View
                        style={{
                          position: "absolute",
                          left: 0,
                          right: 0,
                          top: hour * hourHeightPx,
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: band?.seamColor ?? theme.seams.seamColor,
                        }}
                      />
                      <View
                        style={{
                          position: "absolute",
                          left: 0,
                          right: 0,
                          top: (hour + 0.5) * hourHeightPx,
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderStyle: "dashed",
                          borderTopColor:
                            band?.subSeamColor ?? theme.seams.subSeamColor,
                        }}
                      />
                      {theme.seams.showQuarterHourTicks ? (
                        <>
                          <View
                            style={{
                              position: "absolute",
                              left: 0,
                              width: 5,
                              top: (hour + 0.25) * hourHeightPx,
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.seams.quarterTickColor,
                            }}
                          />
                          <View
                            style={{
                              position: "absolute",
                              left: 0,
                              width: 5,
                              top: (hour + 0.75) * hourHeightPx,
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.seams.quarterTickColor,
                            }}
                          />
                        </>
                      ) : null}
                    </React.Fragment>
                  );
                })}
              </View>

              {/* Individual Day Columns */}
              {range.days.map((day, dayIndex) => {
                const items = timedLayoutsByDay[dayIndex] ?? [];
                const committedSlotSlices = committedSlotSlicesByDay?.[dayIndex] ?? [];
                const previewSlotSlices = previewSlotSlicesByDay?.[dayIndex] ?? [];
                const sem = daySemantics?.[dayIndex] ?? null;
                const covered = isDayCoveredBySync(day.dayStartMs, day.nextDayStartMs);
                const previewSlices = timedDragPreviewSlicesByDay?.[dayIndex] ?? [];
                const isTimedDropCol =
                  eventDragPreview?.kind === "timed" &&
                  eventDragPreview.hoverDateKey === day.dateKey;
                const isSweepingThisDay = activeSlotSweep?.dayIndex === dayIndex;
                const sweepStartMin = isSweepingThisDay
                  ? Math.min(
                      activeSlotSweep.anchorMinute,
                      activeSlotSweep.currentMinute,
                    )
                  : 0;
                const sweepEndMin = isSweepingThisDay
                  ? Math.min(
                      1440,
                      Math.max(
                        activeSlotSweep.anchorMinute,
                        activeSlotSweep.currentMinute,
                      ) + SLOT_STEP_MINUTES,
                    )
                  : 0;

                const isWeekend = day.dayOfWeek === 0 || day.dayOfWeek === 6;
                const hasHourBands = theme.hourBands.length > 0;
                const freeOpenings = !covered
                  ? []
                  : theme.availability.freeChamberThresholdMinutes === 90
                    ? (sem?.freeOpenings90m ?? [])
                    : theme.availability.freeChamberThresholdMinutes === 60
                      ? (sem?.freeOpenings60m ?? [])
                      : [];

                return (
                  <View
                    key={day.dateKey}
                    testID={`timegrid-day-col-${day.dateKey}`}
                    onStartShouldSetResponder={() => !isEventDragging}
                    onMoveShouldSetResponder={() =>
                      Boolean(emptyTouchRef.current?.engaged)
                    }
                    onResponderTerminationRequest={() =>
                      !Boolean(emptyTouchRef.current?.engaged)
                    }
                    onResponderGrant={(ev) =>
                      handleEmptyColumnGrant(dayIndex, day.dateKey, ev)
                    }
                    onResponderMove={handleEmptyColumnMove}
                    onResponderRelease={handleEmptyColumnRelease}
                    onResponderTerminate={cancelEmptySlotGesture}
                    style={[
                      styles.dayColumn,
                      {
                        borderLeftWidth: dayIndex === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderLeftColor: theme.seams.columnBorderColor,
                        backgroundColor: isTimedDropCol
                          ? hexToRgba(theme.canvas.focusRing, 0.12)
                          : day.isToday && !hasHourBands
                            ? theme.canvas.todayColumnBg
                            : isWeekend && !hasHourBands
                              ? theme.canvas.weekendColumnBg
                              : "transparent",
                      },
                    ]}
                  >
                    {/* V9 Riley Continuous Occupied/Free Rhythm Rail */}
                    {theme.availability.showRileyDayRail && sem && covered ? (
                      <View pointerEvents="none" style={styles.rileyRail}>
                        {[...sem.fullDaySegments]
                          .sort((a, b) => {
                            const rank = (k: typeof a.kind) =>
                              k === "conflict" ? 2 : k === "busy" ? 1 : 0;
                            return rank(a.kind) - rank(b.kind);
                          })
                          .map((seg, sIdx) => (
                            <View
                              key={sIdx}
                              style={{
                                position: "absolute",
                                left: 0,
                                right: 0,
                                top: (seg.wallTopMinutes / 60) * hourHeightPx,
                                height: Math.max(
                                  1,
                                  ((seg.wallBottomMinutes - seg.wallTopMinutes) / 60) *
                                    hourHeightPx,
                                ),
                                backgroundColor:
                                  seg.kind === "conflict"
                                    ? theme.availability.conflictPrimaryColor
                                    : seg.kind === "busy"
                                      ? theme.availability.rileyOccupiedColor
                                      : theme.availability.rileyFreeColor,
                              }}
                            />
                          ))}
                      </View>
                    ) : null}

                    {/* Free-Time Resting Chambers (60m / 90m) */}
                    {freeOpenings.map((opening, oIdx) => {
                      const topPt = (opening.topMinutes / 60) * hourHeightPx + 1;
                      const heightPt = Math.max(
                        12,
                        (opening.durationMinutes / 60) * hourHeightPx - 2,
                      );
                      return (
                        <View
                          key={`free-${oIdx}`}
                          pointerEvents="none"
                          style={[
                            styles.freeChamberBox,
                            {
                              top: topPt,
                              height: heightPt,
                              backgroundColor: theme.availability.freeChamberBg,
                              borderColor: theme.availability.freeChamberBorder,
                              borderRadius: theme.cuff.borderRadius,
                            },
                          ]}
                        >
                          {theme.availability.showFreeChamberLabel && heightPt >= 38 ? (
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.freeChamberText,
                                {
                                  color: theme.availability.freeChamberInk,
                                  fontFamily: theme.typography.monoFontFamily,
                                },
                              ]}
                            >
                              {formatOpenDurationBadge(opening.elapsedMinutes)}
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}

                    {/* Live Empty-Range Sweep Preview */}
                    {isSweepingThisDay ? (
                      <View
                        pointerEvents="none"
                        style={[
                          styles.slotSweepBox,
                          {
                            top: (sweepStartMin / 60) * hourHeightPx,
                            height: Math.max(
                              14,
                              ((sweepEndMin - sweepStartMin) / 60) * hourHeightPx,
                            ),
                            backgroundColor: theme.palette.dragPreview.fill,
                            borderColor: theme.palette.dragPreview.border,
                            borderRadius: theme.cuff.borderRadius,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.dragPreviewMeta,
                            {
                              color: theme.palette.dragPreview.ink,
                              fontFamily: theme.typography.monoFontFamily,
                            },
                          ]}
                        >
                          {formatVariantEventTime(
                            gridSlotToIso(day.dateKey, sweepStartMin, range.timeZone),
                            range.timeZone,
                            theme.typography.use24HourLabels,
                          )}
                        </Text>
                      </View>
                    ) : null}

                    {/* Laid-Out Timed Event Cards (including QUICK_CREATE_GHOST_MERGE_KEY) */}
                    {items.map((item) => {
                      const isDraggingSource =
                        eventDragPreview?.sourceMergeKey === item.event.mergeKey;
                      return (
                        <View
                          key={item.sliceKey}
                          pointerEvents={isSlotsMode ? "none" : "auto"}
                          style={{
                            position: "absolute",
                            top: item.topPx,
                            height: item.heightPx,
                            left: `${item.leftPct}%`,
                            width: `${item.widthPct}%`,
                            paddingHorizontal: 1.5,
                            opacity: isSlotsMode ? 0.58 : 1,
                          }}
                        >
                          <MobileEventCard
                            event={item.event}
                            timeZone={range.timeZone}
                            variant="timed"
                            theme={theme}
                            accountColorById={accountColorById}
                            heightPx={item.heightPx}
                            continuesBefore={item.continuesBefore}
                            continuesAfter={item.continuesAfter}
                            isSelected={
                              selectedEventKey === item.event.mergeKey ||
                              focusedEventKey === item.event.mergeKey
                            }
                            isDraggingSource={isDraggingSource}
                            style={styles.fillCard}
                            touchResponderProps={
                              isSlotsMode
                                ? NOOP_CARD_TOUCH_HANDLERS
                                : createEventTouchHandlers({
                                    surface: "timed",
                                    event: item.event,
                                    initialDateKey: day.dateKey,
                                    onTap: onSelectEvent,
                                  })
                            }
                          />
                        </View>
                      );
                    })}

                    {/* Availability Slots Mode: Live Preview & Committed Free Pockets */}
                    {previewSlotSlices.map((slice, pIdx) => (
                      <View
                        key={`slot-preview-${day.dateKey}-${pIdx}`}
                        pointerEvents="none"
                        style={[
                          styles.availabilitySlotBox,
                          styles.availabilitySlotPreviewBox,
                          {
                            top: slice.topPx,
                            height: slice.heightPx,
                            backgroundColor: theme.palette.slot.fill,
                            borderColor: theme.palette.slot.border,
                            borderRadius: theme.cuff.borderRadius,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.availabilitySlotText,
                            {
                              color: theme.palette.slot.ink,
                              fontFamily: theme.typography.monoFontFamily,
                            },
                          ]}
                        >
                          {slice.label}
                        </Text>
                      </View>
                    ))}

                    {committedSlotSlices.map((slice) => {
                      const slotKey = `${slice.range.startIso}-${slice.range.endIso}`;
                      return (
                        <View
                          key={`slot-committed-${day.dateKey}-${slotKey}`}
                          testID={`timegrid-slot-pocket-${day.dateKey}-${slotKey}`}
                          style={[
                            styles.availabilitySlotBox,
                            {
                              top: slice.topPx,
                              height: slice.heightPx,
                              backgroundColor: theme.palette.slot.fill,
                              borderColor: theme.palette.slot.border,
                              borderRadius: theme.cuff.borderRadius,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.availabilitySlotText,
                              {
                                color: theme.palette.slot.ink,
                                fontFamily: theme.typography.monoFontFamily,
                              },
                            ]}
                          >
                            {slice.label}
                          </Text>
                          {slotsSession ? (
                            <Pressable
                              testID={`timegrid-remove-slot-${slotKey}`}
                              accessibilityRole="button"
                              accessibilityLabel={`Remove availability ${slice.label}`}
                              hitSlop={6}
                              onPress={() => slotsSession.removeSlot(slice.range)}
                              style={[
                                styles.availabilityRemoveBtn,
                                { borderColor: theme.palette.slot.border },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.availabilityRemoveText,
                                  { color: theme.palette.slot.ink },
                                ]}
                              >
                                ×
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      );
                    })}

                    {/* Conflict Interference Rail */}
                    {theme.availability.showConflictRail &&
                    sem &&
                    sem.conflicts.length > 0 ? (
                      <View pointerEvents="none" style={styles.conflictRailWrap}>
                        {sem.conflicts.map((conf, cIdx) => {
                          const cHeight = Math.max(
                            6,
                            (conf.durationMinutes / 60) * hourHeightPx,
                          );
                          const stripeCount = Math.max(2, Math.ceil(cHeight / 6));
                          return (
                            <View
                              key={`conf-${cIdx}`}
                              style={{
                                position: "absolute",
                                left: 0,
                                right: 0,
                                top: (conf.topMinutes / 60) * hourHeightPx,
                                height: cHeight,
                                overflow: "hidden",
                                backgroundColor:
                                  theme.availability.conflictSecondaryColor,
                              }}
                            >
                              {Array.from({ length: stripeCount }, (_, sIdx) => (
                                <View
                                  key={sIdx}
                                  style={{
                                    height: 3,
                                    marginBottom: 3,
                                    backgroundColor:
                                      theme.availability.conflictPrimaryColor,
                                  }}
                                />
                              ))}
                            </View>
                          );
                        })}
                      </View>
                    ) : null}

                    {/* 15-Minute Snapped Timed Drag Preview */}
                    {eventDragPreview?.kind === "timed"
                      ? previewSlices.map((ps) => {
                          const primaryHex = normalizeHexColor(
                            ps.event.primaryColorHex,
                          );
                          return (
                            <View
                              key={`preview-${ps.sliceKey}`}
                              pointerEvents="none"
                              style={[
                                styles.timedDragPreviewBox,
                                {
                                  top: ps.topPx,
                                  height: ps.heightPx,
                                  backgroundColor: isClassic
                                    ? hexToRgba(primaryHex, 0.42)
                                    : theme.palette.dragPreview.fill,
                                  borderColor: isClassic
                                    ? primaryHex
                                    : theme.palette.dragPreview.border,
                                  borderRadius: theme.cuff.borderRadius,
                                },
                              ]}
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.dragPreviewTitle,
                                  {
                                    color: isClassic
                                      ? "#FFFFFF"
                                      : theme.palette.dragPreview.ink,
                                  },
                                ]}
                              >
                                {ps.event.title || "(No title)"}
                              </Text>
                              {ps.heightPx >= 28 ? (
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.dragPreviewMeta,
                                    {
                                      color: isClassic
                                        ? "#DBEAFE"
                                        : theme.palette.dragPreview.metaInk,
                                      fontFamily: theme.typography.monoFontFamily,
                                    },
                                  ]}
                                >
                                  {eventDragPreview.timeRangeLabel}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })
                      : null}
                  </View>
                );
              })}

              {/* Live Current-Time Line & Edition Endpoint */}
              {currentTimeTopPx !== null ? (
                <View
                  testID="mobile-current-time-line"
                  pointerEvents="none"
                  style={[styles.nowLineOverlay, { top: currentTimeTopPx }]}
                >
                  <View
                    style={{
                      height: 1,
                      width: "100%",
                      backgroundColor: hexToRgba(theme.currentTime.lineColor, 0.38),
                    }}
                  />
                  {todayColIndex >= 0 ? (
                    <View
                      style={{
                        position: "absolute",
                        top: -1,
                        left: `${(todayColIndex / range.days.length) * 100}%`,
                        width: `${(1 / range.days.length) * 100}%`,
                        flexDirection: "row",
                        alignItems: "center",
                      }}
                    >
                      {theme.currentTime.endpointStyle === "riso-crosshair" ? (
                        <View
                          style={[
                            styles.nowCrosshairOuter,
                            {
                              borderColor: theme.currentTime.endpointBg,
                              backgroundColor: theme.canvas.appBg,
                            },
                          ]}
                        >
                          <View
                            style={[
                              styles.nowCrosshairInner,
                              { backgroundColor: theme.currentTime.endpointBg },
                            ]}
                          />
                        </View>
                      ) : theme.currentTime.endpointStyle === "stendig-square" ? (
                        <View
                          style={[
                            styles.nowSquare,
                            { backgroundColor: theme.currentTime.endpointBg },
                          ]}
                        />
                      ) : (
                        <View
                          style={[
                            styles.nowDot,
                            { backgroundColor: theme.currentTime.endpointBg },
                          ]}
                        />
                      )}
                      <View
                        style={{
                          flex: 1,
                          height: 2,
                          backgroundColor: theme.currentTime.lineColor,
                        }}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flexOne: {
    flex: 1,
  },
  pinnedHeaderWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTopSplit: {
    flexDirection: "row",
  },
  gutterHeaderCell: {
    borderRightWidth: StyleSheet.hairlineWidth,
    justifyContent: "flex-end",
  },
  compactTzHeader: {
    alignItems: "flex-end",
    justifyContent: "flex-end",
    paddingHorizontal: 4,
    paddingBottom: 5,
  },
  compactTzAbbr: {
    fontSize: 9,
    fontWeight: "700",
  },
  dayHeadersRow: {
    flex: 1,
    flexDirection: "row",
  },
  dayHeaderCell: {
    flex: 1,
    justifyContent: "space-between",
    paddingHorizontal: 3,
    paddingVertical: 4,
    overflow: "hidden",
  },
  dayHeaderLabelWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
  dayHeaderHorizontal: {
    flexDirection: "row",
  },
  dayHeaderVertical: {
    flexDirection: "column",
  },
  spectrumBar: {
    height: 4,
    width: "100%",
    borderRadius: 2,
    overflow: "hidden",
    position: "relative",
    marginTop: 2,
  },
  bannerSectionRow: {
    flexDirection: "row",
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  bannerGutterLabelBox: {
    borderRightWidth: StyleSheet.hairlineWidth,
    alignItems: "flex-end",
    paddingTop: 5,
    paddingRight: 4,
  },
  allDayLabelText: {
    fontSize: 8.5,
    fontWeight: "700",
  },
  bannerColumnsBox: {
    flex: 1,
    position: "relative",
  },
  bannerBgGrid: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
  },
  bannerDragPreviewBox: {
    height: 22,
    borderWidth: 1.5,
    borderLeftWidth: 3,
    paddingHorizontal: 5,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  allDayCollapsePill: {
    position: "absolute",
    bottom: 2,
    left: 4,
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  allDayCollapseText: {
    fontSize: 9.5,
    fontWeight: "700",
  },
  timelineRow: {
    flexDirection: "row",
  },
  gutterBodyWrap: {
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  primaryRulerLabel: {
    position: "absolute",
    right: 4,
    fontSize: 9,
    fontWeight: "600",
  },
  columnsContainer: {
    flex: 1,
    flexDirection: "row",
    position: "relative",
  },
  hourBandHalftoneRow: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingTop: 10,
  },
  dayColumn: {
    flex: 1,
    position: "relative",
  },
  rileyRail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: 3,
    overflow: "hidden",
  },
  freeChamberBox: {
    position: "absolute",
    left: 3,
    right: 3,
    borderWidth: 1,
    borderStyle: "dashed",
    alignItems: "flex-end",
    justifyContent: "flex-end",
    paddingHorizontal: 4,
    paddingVertical: 3,
  },
  freeChamberText: {
    fontSize: 8.5,
    fontWeight: "700",
  },
  slotSweepBox: {
    position: "absolute",
    left: 2,
    right: 2,
    borderWidth: 1.5,
    paddingHorizontal: 4,
    paddingVertical: 2,
    opacity: 0.92,
  },
  availabilitySlotBox: {
    position: "absolute",
    left: 2,
    right: 2,
    borderWidth: 1.5,
    paddingHorizontal: 5,
    paddingVertical: 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
    zIndex: 8,
  },
  availabilitySlotPreviewBox: {
    borderStyle: "dashed",
    opacity: 0.86,
  },
  availabilitySlotText: {
    flex: 1,
    fontSize: 9.5,
    fontWeight: "800",
  },
  availabilityRemoveBtn: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  availabilityRemoveText: {
    fontSize: 11,
    fontWeight: "800",
    lineHeight: 13,
  },
  fillCard: {
    flex: 1,
  },
  conflictRailWrap: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    width: 3.5,
  },
  timedDragPreviewBox: {
    position: "absolute",
    left: 2,
    right: 2,
    borderWidth: 1.5,
    borderLeftWidth: 3.5,
    paddingHorizontal: 5,
    paddingVertical: 2,
    justifyContent: "flex-start",
  },
  dragPreviewTitle: {
    fontSize: 10,
    fontWeight: "700",
  },
  dragPreviewMeta: {
    fontSize: 9,
    fontWeight: "700",
  },
  nowLineOverlay: {
    position: "absolute",
    left: 0,
    right: 0,
  },
  nowDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginLeft: -4,
  },
  nowSquare: {
    width: 8,
    height: 8,
    marginLeft: -4,
  },
  nowCrosshairOuter: {
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 1.5,
    marginLeft: -5.5,
    alignItems: "center",
    justifyContent: "center",
  },
  nowCrosshairInner: {
    width: 4,
    height: 4,
    borderRadius: 2,
  },
});
