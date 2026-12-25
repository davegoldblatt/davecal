import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CalendarDayColumn,
  clampPointerYToVisibleTimeline,
  computeTimedEventGrabContext,
  resolveDayShiftEventDrop,
  resolveTimedEventDrop,
  type TimedEventGrabContext,
  type VisibleTimelineMinuteRange,
} from "@/client/layout";
import { QUICK_CREATE_GHOST_MERGE_KEY } from "@/client/theme/variants";
import {
  type DragTargetBaselineSnapshot,
  resolveEventDragTarget,
  validateEventDragCommit,
} from "@/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "@/types/calendar";

export const LONG_PRESS_DRAG_DELAY_MS = 260;
export const TOUCH_SLOP_PT = 10;
export const SLOT_STEP_MINUTES = 15;
export const AUTO_SCROLL_EDGE_PT = 44;
export const AUTO_SCROLL_MAX_STEP_PT = 14;

export interface TouchDragHapticsAdapter {
  pickup(): void;
  tick(): void;
  warning(): void;
  success(): void;
}

declare const require: ((moduleId: string) => unknown) | undefined;

interface ExpoHapticsModuleLike {
  ImpactFeedbackStyle?: { Light?: unknown; Medium?: unknown };
  NotificationFeedbackType?: { Warning?: unknown; Success?: unknown };
  impactAsync?: (style?: unknown) => Promise<void>;
  selectionAsync?: () => Promise<void>;
  notificationAsync?: (type?: unknown) => Promise<void>;
}

export function createDefaultTouchDragHapticsAdapter(): TouchDragHapticsAdapter {
  let cachedMod: ExpoHapticsModuleLike | null | undefined;
  const getMod = (): ExpoHapticsModuleLike | null => {
    if (cachedMod !== undefined) {
      return cachedMod;
    }
    try {
      cachedMod =
        typeof require === "function"
          ? (require("expo-haptics") as ExpoHapticsModuleLike)
          : null;
    } catch {
      cachedMod = null;
    }
    return cachedMod;
  };

  return {
    pickup() {
      const mod = getMod();
      void mod?.impactAsync?.(mod.ImpactFeedbackStyle?.Medium)?.catch(() => {});
    },
    tick() {
      const mod = getMod();
      void mod?.selectionAsync?.()?.catch(() => {});
    },
    warning() {
      const mod = getMod();
      void mod?.notificationAsync?.(mod.NotificationFeedbackType?.Warning)?.catch(() => {});
    },
    success() {
      const mod = getMod();
      void mod?.notificationAsync?.(mod.NotificationFeedbackType?.Success)?.catch(() => {});
    },
  };
}

export interface TimeGridViewportMetrics {
  columnsLeftWinX: number;
  columnsWidth: number;
  scrollTopWinY: number;
  scrollViewportHeight: number;
  scrollY: number;
  hourHeightPx: number;
  days: readonly CalendarDayColumn[];
}

export interface ResolvedTimeGridTouchCoordinate {
  dayIndex: number;
  dateKey: string;
  pointerMinute: number;
  visibleMinuteRange: VisibleTimelineMinuteRange;
  autoScrollStepY: number;
}

export function resolveTimeGridTouchCoordinate(
  pageX: number,
  pageY: number,
  metrics: TimeGridViewportMetrics,
): ResolvedTimeGridTouchCoordinate | null {
  if (metrics.days.length === 0 || metrics.hourHeightPx <= 0) {
    return null;
  }
  const safeWidth = Math.max(1, metrics.columnsWidth);
  const relX = pageX - metrics.columnsLeftWinX;
  const dayIndex = Math.max(
    0,
    Math.min(
      metrics.days.length - 1,
      Math.floor((relX / safeWidth) * metrics.days.length),
    ),
  );
  const dateKey = metrics.days[dayIndex].dateKey;

  const viewportTop = metrics.scrollTopWinY;
  const safeViewportHeight = Math.max(1, metrics.scrollViewportHeight);
  const viewportBottom = viewportTop + safeViewportHeight;
  const clampedPageY = clampPointerYToVisibleTimeline({
    clientY: pageY,
    scrollRectTop: viewportTop,
    scrollRectBottom: viewportBottom,
    stickyHeaderHeightPx: 0,
  });

  const totalGridHeightPx = 24 * metrics.hourHeightPx;
  const maxScrollY = Math.max(0, totalGridHeightPx - safeViewportHeight);
  const clampedScrollY = Math.max(0, Math.min(maxScrollY, metrics.scrollY));

  const yInTimeline = clampedPageY - viewportTop + clampedScrollY;
  const pointerMinute = Math.max(
    0,
    Math.min(1440, (yInTimeline / metrics.hourHeightPx) * 60),
  );

  const visibleMinuteRange: VisibleTimelineMinuteRange = {
    minVisibleMinute: Math.max(0, (clampedScrollY / metrics.hourHeightPx) * 60),
    maxVisibleMinute: Math.min(
      1440,
      ((clampedScrollY + safeViewportHeight) / metrics.hourHeightPx) * 60,
    ),
  };

  let autoScrollStepY = 0;
  if (pageY < viewportTop + AUTO_SCROLL_EDGE_PT && clampedScrollY > 0) {
    const ratio = Math.min(
      1,
      (viewportTop + AUTO_SCROLL_EDGE_PT - pageY) / AUTO_SCROLL_EDGE_PT,
    );
    autoScrollStepY = -Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PT));
  } else if (
    pageY > viewportBottom - AUTO_SCROLL_EDGE_PT &&
    clampedScrollY < maxScrollY
  ) {
    const ratio = Math.min(
      1,
      (pageY - (viewportBottom - AUTO_SCROLL_EDGE_PT)) / AUTO_SCROLL_EDGE_PT,
    );
    autoScrollStepY = Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PT));
  }

  return {
    dayIndex,
    dateKey,
    pointerMinute,
    visibleMinuteRange,
    autoScrollStepY,
  };
}

export interface BannerStripViewportMetrics {
  stripLeftWinX: number;
  stripWidth: number;
  days: readonly CalendarDayColumn[];
}

export function resolveBannerStripTouchDateKey(
  pageX: number,
  metrics: BannerStripViewportMetrics,
): string | null {
  if (metrics.days.length === 0) return null;
  const safeWidth = Math.max(1, metrics.stripWidth);
  const idx = Math.max(
    0,
    Math.min(
      metrics.days.length - 1,
      Math.floor(((pageX - metrics.stripLeftWinX) / safeWidth) * metrics.days.length),
    ),
  );
  return metrics.days[idx]?.dateKey ?? null;
}

export interface MonthGridViewportMetrics {
  gridLeftWinX: number;
  gridTopWinY: number;
  gridWidth: number;
  gridHeight: number;
  weeks: readonly (readonly CalendarDayColumn[])[];
}

export function resolveMonthGridTouchDateKey(
  pageX: number,
  pageY: number,
  metrics: MonthGridViewportMetrics,
): string | null {
  if (metrics.weeks.length === 0) return null;
  const rowCount = metrics.weeks.length;
  const weekIdx = Math.max(
    0,
    Math.min(
      rowCount - 1,
      Math.floor(
        ((pageY - metrics.gridTopWinY) / Math.max(1, metrics.gridHeight)) * rowCount,
      ),
    ),
  );
  const colIdx = Math.max(
    0,
    Math.min(
      6,
      Math.floor(((pageX - metrics.gridLeftWinX) / Math.max(1, metrics.gridWidth)) * 7),
    ),
  );
  return metrics.weeks[weekIdx]?.[colIdx]?.dateKey ?? null;
}

export type TouchDragSurface = "timed" | "banner" | "month";

export type TouchEventDragPreview =
  | {
      readonly kind: "timed";
      readonly surface: "timed";
      readonly sourceMergeKey: string;
      readonly hoverDateKey: string;
      readonly targetDateKey: string;
      readonly previewEvent: MergedCalendarEvent;
      readonly timeRangeLabel: string;
      readonly floatingPillLabel: string;
      readonly hapticSlotKey: string;
      readonly changed: boolean;
      readonly nextStartIso: string;
      readonly nextEndIso: string;
    }
  | {
      readonly kind: "day-shift";
      readonly surface: "banner" | "month";
      readonly sourceMergeKey: string;
      readonly trackIndex: number;
      readonly previewEvent: MergedCalendarEvent;
      readonly previewLabel: string;
      readonly floatingPillLabel: string;
      readonly hapticSlotKey: string;
      readonly targetStartDateKey: string;
      readonly targetEndDateKeyExclusive: string;
      readonly changed: boolean;
      readonly nextStartIso: string;
      readonly nextEndIso: string;
    };

export function evaluateTimedTouchDrag(params: {
  grab: TimedEventGrabContext;
  sourceMergeKey: string;
  hoverDateKey: string;
  hoverPointerMinute: number;
  timeZone: string;
  slotStepMinutes?: number;
  visibleMinuteRange?: VisibleTimelineMinuteRange;
}): TouchEventDragPreview {
  const drop = resolveTimedEventDrop({
    grab: params.grab,
    hoverDateKey: params.hoverDateKey,
    hoverPointerMinute: params.hoverPointerMinute,
    slotStepMinutes: params.slotStepMinutes ?? SLOT_STEP_MINUTES,
    timeZone: params.timeZone,
    visibleMinuteRange: params.visibleMinuteRange,
  });

  return {
    kind: "timed",
    surface: "timed",
    sourceMergeKey: params.sourceMergeKey,
    hoverDateKey: params.hoverDateKey,
    targetDateKey: drop.targetDateKey,
    previewEvent: drop.previewEvent,
    timeRangeLabel: drop.timeRangeLabel,
    floatingPillLabel: `${drop.targetDateKey} · ${drop.timeRangeLabel}`,
    hapticSlotKey: `timed::${drop.targetDateKey}::${drop.nextStartIso}`,
    changed: drop.changed,
    nextStartIso: drop.nextStartIso,
    nextEndIso: drop.nextEndIso,
  };
}

export function evaluateDayShiftTouchDrag(params: {
  timingEvent: MergedCalendarEvent;
  sourceMergeKey: string;
  surface: "banner" | "month";
  grabDateKey: string;
  hoverDateKey: string;
  timeZone: string;
  trackIndex?: number;
}): TouchEventDragPreview | null {
  const drop = resolveDayShiftEventDrop({
    event: params.timingEvent,
    grabDateKey: params.grabDateKey,
    hoverDateKey: params.hoverDateKey,
    timeZone: params.timeZone,
  });
  if (!drop) {
    return null;
  }

  return {
    kind: "day-shift",
    surface: params.surface,
    sourceMergeKey: params.sourceMergeKey,
    trackIndex: params.trackIndex ?? 0,
    previewEvent: drop.previewEvent,
    previewLabel: drop.previewLabel,
    floatingPillLabel: drop.previewLabel,
    hapticSlotKey: `${params.surface}::${drop.targetStartDateKey}::${drop.nextStartIso}`,
    targetStartDateKey: drop.targetStartDateKey,
    targetEndDateKeyExclusive: drop.targetEndDateKeyExclusive,
    changed: drop.changed,
    nextStartIso: drop.nextStartIso,
    nextEndIso: drop.nextEndIso,
  };
}

export interface PendingRecurringTouchDrop {
  readonly event: MergedCalendarEvent;
  readonly baseline: DragTargetBaselineSnapshot;
  readonly nextStartIso: string;
  readonly nextEndIso: string;
  readonly previewLabel: string;
  readonly canApplySingle: boolean;
  readonly singleDisabledReason: string | null;
}

export type TouchDragDropOutcome =
  | { readonly action: "noop" }
  | { readonly action: "rejected"; readonly message: string }
  | {
      readonly action: "prompt-recurring-scope";
      readonly pendingDrop: PendingRecurringTouchDrop;
    }
  | {
      readonly action: "commit";
      readonly event: MergedCalendarEvent;
      readonly baseline: DragTargetBaselineSnapshot;
      readonly nextStartIso: string;
      readonly nextEndIso: string;
      readonly scope: "single" | "following";
    };

export function prepareTouchDragDropOutcome(params: {
  event: MergedCalendarEvent;
  baseline: DragTargetBaselineSnapshot;
  nextStartIso: string;
  nextEndIso: string;
  changed: boolean;
  previewLabel: string;
  events: readonly CalendarEventRecord[];
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  inFlightEventIds: ReadonlySet<string>;
  inFlightSeriesKeys: ReadonlySet<string>;
  chosenScope?: "single" | "following";
}): TouchDragDropOutcome {
  if (
    !params.changed ||
    (params.nextStartIso === params.baseline.startIso &&
      params.nextEndIso === params.baseline.endIso)
  ) {
    return { action: "noop" };
  }

  const isRecurring = params.baseline.recurringEventId !== null;
  if (!isRecurring || params.chosenScope !== undefined) {
    const effectiveScope = isRecurring ? (params.chosenScope ?? "single") : "single";
    const check = validateEventDragCommit({
      baseline: params.baseline,
      nextStartIso: params.nextStartIso,
      nextEndIso: params.nextEndIso,
      events: params.events,
      accounts: params.accounts,
      calendars: params.calendars,
      inFlightEventIds: params.inFlightEventIds,
      inFlightSeriesKeys: params.inFlightSeriesKeys,
      scope: effectiveScope,
    });
    if (!check.ok) {
      return { action: "rejected", message: check.message };
    }
    return {
      action: "commit",
      event: params.event,
      baseline: params.baseline,
      nextStartIso: params.nextStartIso,
      nextEndIso: params.nextEndIso,
      scope: effectiveScope,
    };
  }

  // Recurring drop without scope chosen yet: check both "single" and "following".
  const singleCheck = validateEventDragCommit({
    baseline: params.baseline,
    nextStartIso: params.nextStartIso,
    nextEndIso: params.nextEndIso,
    events: params.events,
    accounts: params.accounts,
    calendars: params.calendars,
    inFlightEventIds: params.inFlightEventIds,
    inFlightSeriesKeys: params.inFlightSeriesKeys,
    scope: "single",
  });
  const followingCheck = validateEventDragCommit({
    baseline: params.baseline,
    nextStartIso: params.nextStartIso,
    nextEndIso: params.nextEndIso,
    events: params.events,
    accounts: params.accounts,
    calendars: params.calendars,
    inFlightEventIds: params.inFlightEventIds,
    inFlightSeriesKeys: params.inFlightSeriesKeys,
    scope: "following",
  });

  if (!singleCheck.ok && !followingCheck.ok) {
    return { action: "rejected", message: followingCheck.message };
  }

  return {
    action: "prompt-recurring-scope",
    pendingDrop: {
      event: params.event,
      baseline: params.baseline,
      nextStartIso: params.nextStartIso,
      nextEndIso: params.nextEndIso,
      previewLabel: params.previewLabel,
      canApplySingle: singleCheck.ok,
      singleDisabledReason: singleCheck.ok ? null : singleCheck.message,
    },
  };
}

export interface FloatingDragTimestampPill {
  readonly pageX: number;
  readonly pageY: number;
  readonly title: string;
  readonly label: string;
}

export interface TouchResponderEventLike {
  readonly nativeEvent: {
    readonly pageX: number;
    readonly pageY: number;
    readonly identifier?: number | string;
  };
  stopPropagation?: () => void;
}

export interface EventCardTouchResponderProps {
  onStartShouldSetResponder: () => boolean;
  onMoveShouldSetResponder: () => boolean;
  onResponderTerminationRequest: () => boolean;
  onResponderGrant: (event: TouchResponderEventLike) => void;
  onResponderMove: (event: TouchResponderEventLike) => void;
  onResponderRelease: (event: TouchResponderEventLike) => void;
  onResponderTerminate: () => void;
}

export interface UseTouchEventDragOptions {
  timeZone: string;
  events: readonly CalendarEventRecord[];
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  inFlightEventIds: ReadonlySet<string>;
  inFlightSeriesKeys: ReadonlySet<string>;
  selectedMergeKey?: string | null;
  pinnedParticipationKey?: string | null;
  isExplicitParticipationPin?: boolean;
  disabled?: boolean;
  haptics?: TouchDragHapticsAdapter;
  getTimeGridMetrics?: () => TimeGridViewportMetrics | null;
  getBannerStripMetrics?: () => BannerStripViewportMetrics | null;
  getMonthGridMetrics?: () => MonthGridViewportMetrics | null;
  onAutoScrollBy?: (deltaY: number) => void;
  onCommitMove: (params: {
    event: MergedCalendarEvent;
    baseline: DragTargetBaselineSnapshot;
    nextStartIso: string;
    nextEndIso: string;
    scope: "single" | "following";
  }) => Promise<void> | void;
  onDragRejected?: (message: string) => void;
}

type ActiveTouchGestureState =
  | {
      engaged: false;
      surface: TouchDragSurface;
      event: MergedCalendarEvent;
      initialDateKey: string;
      trackIndex: number;
      startPageX: number;
      startPageY: number;
      lastPageX: number;
      lastPageY: number;
      maxMoveDistance: number;
      rejected: boolean;
      onTap?: (event: MergedCalendarEvent) => void;
    }
  | {
      engaged: true;
      surface: "timed";
      event: MergedCalendarEvent;
      baseline: DragTargetBaselineSnapshot;
      grab: TimedEventGrabContext;
      lastPageX: number;
      lastPageY: number;
      lastHapticSlotKey: string;
      latestPreview: TouchEventDragPreview;
    }
  | {
      engaged: true;
      surface: "banner" | "month";
      event: MergedCalendarEvent;
      baseline: DragTargetBaselineSnapshot;
      timingEvent: MergedCalendarEvent;
      grabDateKey: string;
      trackIndex: number;
      lastPageX: number;
      lastPageY: number;
      lastHapticSlotKey: string;
      latestPreview: TouchEventDragPreview;
    };

export function useTouchEventDrag(options: UseTouchEventDragOptions) {
  const hapticsRef = useRef<TouchDragHapticsAdapter | null>(null);
  if (!hapticsRef.current) {
    hapticsRef.current = options.haptics ?? createDefaultTouchDragHapticsAdapter();
  }
  if (options.haptics && hapticsRef.current !== options.haptics) {
    hapticsRef.current = options.haptics;
  }

  const [dragPreview, setDragPreview] = useState<TouchEventDragPreview | null>(null);
  const [floatingPill, setFloatingPill] = useState<FloatingDragTimestampPill | null>(null);
  const [pendingRecurringDrop, setPendingRecurringDrop] =
    useState<PendingRecurringTouchDrop | null>(null);

  const latestOptsRef = useRef(options);
  latestOptsRef.current = options;

  const gestureRef = useRef<ActiveTouchGestureState | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoScrollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoScrollStepRef = useRef<number>(0);

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const stopAutoScroll = () => {
    autoScrollStepRef.current = 0;
    if (autoScrollTimerRef.current !== null) {
      clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
  };

  const cancelActiveDrag = useCallback(() => {
    clearLongPressTimer();
    stopAutoScroll();
    gestureRef.current = null;
    setDragPreview(null);
    setFloatingPill(null);
  }, []);

  useEffect(() => {
    if (options.disabled) {
      cancelActiveDrag();
    }
  }, [cancelActiveDrag, options.disabled]);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      stopAutoScroll();
      gestureRef.current = null;
    };
  }, []);

  const recomputeEngagedPreviewAt = useCallback((pageX: number, pageY: number) => {
    const active = gestureRef.current;
    if (!active || !active.engaged) return;
    const opts = latestOptsRef.current;
    active.lastPageX = pageX;
    active.lastPageY = pageY;

    if (active.surface === "timed") {
      const metrics = opts.getTimeGridMetrics?.() ?? null;
      if (!metrics) return;
      const coord = resolveTimeGridTouchCoordinate(pageX, pageY, metrics);
      if (!coord) return;

      autoScrollStepRef.current = coord.autoScrollStepY;
      if (coord.autoScrollStepY !== 0 && autoScrollTimerRef.current === null && opts.onAutoScrollBy) {
        autoScrollTimerRef.current = setInterval(() => {
          const step = autoScrollStepRef.current;
          const g = gestureRef.current;
          if (!step || !g || !g.engaged) {
            stopAutoScroll();
            return;
          }
          latestOptsRef.current.onAutoScrollBy?.(step);
          recomputeEngagedPreviewAt(g.lastPageX, g.lastPageY);
        }, 32);
      } else if (coord.autoScrollStepY === 0) {
        stopAutoScroll();
      }

      const preview = evaluateTimedTouchDrag({
        grab: active.grab,
        sourceMergeKey: active.event.mergeKey,
        hoverDateKey: coord.dateKey,
        hoverPointerMinute: coord.pointerMinute,
        timeZone: opts.timeZone,
        slotStepMinutes: SLOT_STEP_MINUTES,
        visibleMinuteRange: coord.visibleMinuteRange,
      });
      if (preview.hapticSlotKey !== active.lastHapticSlotKey) {
        active.lastHapticSlotKey = preview.hapticSlotKey;
        hapticsRef.current?.tick();
      }
      active.latestPreview = preview;
      setDragPreview(preview);
      setFloatingPill({
        pageX,
        pageY,
        title: active.event.title || "(No title)",
        label: preview.floatingPillLabel,
      });
      return;
    }

    const hoverDateKey =
      active.surface === "banner"
        ? (opts.getBannerStripMetrics?.()
            ? resolveBannerStripTouchDateKey(pageX, opts.getBannerStripMetrics()!)
            : null) ?? active.grabDateKey
        : (opts.getMonthGridMetrics?.()
            ? resolveMonthGridTouchDateKey(pageX, pageY, opts.getMonthGridMetrics()!)
            : null) ?? active.grabDateKey;

    const preview = evaluateDayShiftTouchDrag({
      timingEvent: active.timingEvent,
      sourceMergeKey: active.event.mergeKey,
      surface: active.surface,
      grabDateKey: active.grabDateKey,
      hoverDateKey,
      timeZone: opts.timeZone,
      trackIndex: active.trackIndex,
    });
    if (!preview) return;
    if (preview.hapticSlotKey !== active.lastHapticSlotKey) {
      active.lastHapticSlotKey = preview.hapticSlotKey;
      hapticsRef.current?.tick();
    }
    active.latestPreview = preview;
    setDragPreview(preview);
    setFloatingPill({
      pageX,
      pageY,
      title: active.event.title || "(No title)",
      label: preview.floatingPillLabel,
    });
  }, []);

  const activatePendingLongPress = useCallback(() => {
    longPressTimerRef.current = null;
    const pending = gestureRef.current;
    if (!pending || pending.engaged) return;

    const opts = latestOptsRef.current;
    if (opts.disabled) {
      gestureRef.current = null;
      return;
    }

    const expectedTimeGridSurface =
      pending.surface === "timed"
        ? "timed"
        : pending.surface === "banner"
          ? "banner"
          : undefined;

    const targetCheck = resolveEventDragTarget({
      event: pending.event,
      expectedTimeGridSurface,
      events: opts.events,
      accounts: opts.accounts,
      calendars: opts.calendars,
      selectedMergeKey: opts.selectedMergeKey ?? null,
      pinnedParticipationKey: opts.pinnedParticipationKey ?? null,
      isExplicitParticipationPin: Boolean(opts.isExplicitParticipationPin),
      inFlightEventIds: opts.inFlightEventIds,
      inFlightSeriesKeys: opts.inFlightSeriesKeys,
      ghostMergeKey: QUICK_CREATE_GHOST_MERGE_KEY,
    });

    if (!targetCheck.ok) {
      pending.rejected = true;
      if (!targetCheck.silent && targetCheck.message) {
        hapticsRef.current?.warning();
        opts.onDragRejected?.(targetCheck.message);
      }
      return;
    }

    const timingEvent: MergedCalendarEvent = {
      ...pending.event,
      startIso: targetCheck.baseline.startIso,
      endIso: targetCheck.baseline.endIso,
      isAllDay: targetCheck.baseline.isAllDay,
    };

    if (pending.surface === "timed") {
      const metrics = opts.getTimeGridMetrics?.() ?? null;
      const coord = metrics
        ? resolveTimeGridTouchCoordinate(pending.lastPageX, pending.lastPageY, metrics)
        : null;
      const grabDateKey = coord?.dateKey ?? pending.initialDateKey;
      const grabPointerMinute = coord?.pointerMinute ?? 9 * 60;
      const grab = computeTimedEventGrabContext({
        event: timingEvent,
        grabDateKey,
        grabPointerMinute,
        timeZone: opts.timeZone,
      });
      if (!grab) {
        pending.rejected = true;
        return;
      }

      const initialPreview = evaluateTimedTouchDrag({
        grab,
        sourceMergeKey: pending.event.mergeKey,
        hoverDateKey: grabDateKey,
        hoverPointerMinute: grabPointerMinute,
        timeZone: opts.timeZone,
        slotStepMinutes: SLOT_STEP_MINUTES,
        visibleMinuteRange: coord?.visibleMinuteRange,
      });

      gestureRef.current = {
        engaged: true,
        surface: "timed",
        event: pending.event,
        baseline: targetCheck.baseline,
        grab,
        lastPageX: pending.lastPageX,
        lastPageY: pending.lastPageY,
        lastHapticSlotKey: initialPreview.hapticSlotKey,
        latestPreview: initialPreview,
      };
      hapticsRef.current?.pickup();
      setDragPreview(initialPreview);
      setFloatingPill({
        pageX: pending.lastPageX,
        pageY: pending.lastPageY,
        title: pending.event.title || "(No title)",
        label: initialPreview.floatingPillLabel,
      });
      return;
    }

    const grabDateKey =
      pending.surface === "banner"
        ? (opts.getBannerStripMetrics?.()
            ? resolveBannerStripTouchDateKey(
                pending.lastPageX,
                opts.getBannerStripMetrics()!,
              )
            : null) ?? pending.initialDateKey
        : (opts.getMonthGridMetrics?.()
            ? resolveMonthGridTouchDateKey(
                pending.lastPageX,
                pending.lastPageY,
                opts.getMonthGridMetrics()!,
              )
            : null) ?? pending.initialDateKey;

    const initialPreview = evaluateDayShiftTouchDrag({
      timingEvent,
      sourceMergeKey: pending.event.mergeKey,
      surface: pending.surface,
      grabDateKey,
      hoverDateKey: grabDateKey,
      timeZone: opts.timeZone,
      trackIndex: pending.trackIndex,
    });
    if (!initialPreview) {
      pending.rejected = true;
      return;
    }

    gestureRef.current = {
      engaged: true,
      surface: pending.surface,
      event: pending.event,
      baseline: targetCheck.baseline,
      timingEvent,
      grabDateKey,
      trackIndex: pending.trackIndex,
      lastPageX: pending.lastPageX,
      lastPageY: pending.lastPageY,
      lastHapticSlotKey: initialPreview.hapticSlotKey,
      latestPreview: initialPreview,
    };
    hapticsRef.current?.pickup();
    setDragPreview(initialPreview);
    setFloatingPill({
      pageX: pending.lastPageX,
      pageY: pending.lastPageY,
      title: pending.event.title || "(No title)",
      label: initialPreview.floatingPillLabel,
    });
  }, []);

  const createEventTouchHandlers = useCallback(
    (params: {
      surface: TouchDragSurface;
      event: MergedCalendarEvent;
      initialDateKey: string;
      trackIndex?: number;
      onTap?: (event: MergedCalendarEvent) => void;
    }): EventCardTouchResponderProps => ({
      onStartShouldSetResponder: () => !latestOptsRef.current.disabled,
      onMoveShouldSetResponder: () => Boolean(gestureRef.current?.engaged),
      onResponderTerminationRequest: () => !Boolean(gestureRef.current?.engaged),
      onResponderGrant: (ev) => {
        ev.stopPropagation?.();
        if (latestOptsRef.current.disabled || gestureRef.current !== null) {
          return;
        }
        const { pageX, pageY } = ev.nativeEvent;
        gestureRef.current = {
          engaged: false,
          surface: params.surface,
          event: params.event,
          initialDateKey: params.initialDateKey,
          trackIndex: params.trackIndex ?? 0,
          startPageX: pageX,
          startPageY: pageY,
          lastPageX: pageX,
          lastPageY: pageY,
          maxMoveDistance: 0,
          rejected: false,
          onTap: params.onTap,
        };
        clearLongPressTimer();
        if (params.event.mergeKey !== QUICK_CREATE_GHOST_MERGE_KEY) {
          longPressTimerRef.current = setTimeout(
            activatePendingLongPress,
            LONG_PRESS_DRAG_DELAY_MS,
          );
        }
      },
      onResponderMove: (ev) => {
        const current = gestureRef.current;
        if (!current) return;
        const { pageX, pageY } = ev.nativeEvent;
        if (!current.engaged) {
          current.lastPageX = pageX;
          current.lastPageY = pageY;
          const dist = Math.hypot(
            pageX - current.startPageX,
            pageY - current.startPageY,
          );
          current.maxMoveDistance = Math.max(current.maxMoveDistance, dist);
          if (dist > TOUCH_SLOP_PT) {
            clearLongPressTimer();
          }
          return;
        }
        ev.stopPropagation?.();
        recomputeEngagedPreviewAt(pageX, pageY);
      },
      onResponderRelease: (ev) => {
        ev.stopPropagation?.();
        clearLongPressTimer();
        stopAutoScroll();
        const current = gestureRef.current;
        gestureRef.current = null;
        if (!current) return;

        if (!current.engaged) {
          if (!current.rejected && current.maxMoveDistance <= TOUCH_SLOP_PT) {
            current.onTap?.(current.event);
          }
          return;
        }

        const finalPreview = current.latestPreview;
        setDragPreview(null);
        setFloatingPill(null);

        const opts = latestOptsRef.current;
        const outcome = prepareTouchDragDropOutcome({
          event: current.event,
          baseline: current.baseline,
          nextStartIso: finalPreview.nextStartIso,
          nextEndIso: finalPreview.nextEndIso,
          changed: finalPreview.changed,
          previewLabel: finalPreview.floatingPillLabel,
          events: opts.events,
          accounts: opts.accounts,
          calendars: opts.calendars,
          inFlightEventIds: opts.inFlightEventIds,
          inFlightSeriesKeys: opts.inFlightSeriesKeys,
        });

        if (outcome.action === "rejected") {
          hapticsRef.current?.warning();
          opts.onDragRejected?.(outcome.message);
          return;
        }
        if (outcome.action === "prompt-recurring-scope") {
          hapticsRef.current?.tick();
          setPendingRecurringDrop(outcome.pendingDrop);
          return;
        }
        if (outcome.action === "commit") {
          hapticsRef.current?.success();
          void opts.onCommitMove({
            event: outcome.event,
            baseline: outcome.baseline,
            nextStartIso: outcome.nextStartIso,
            nextEndIso: outcome.nextEndIso,
            scope: outcome.scope,
          });
        }
      },
      onResponderTerminate: () => {
        cancelActiveDrag();
      },
    }),
    [activatePendingLongPress, cancelActiveDrag, recomputeEngagedPreviewAt],
  );

  const confirmRecurringDropScope = useCallback((scope: "single" | "following") => {
    const pending = pendingRecurringDrop;
    if (!pending) return;
    setPendingRecurringDrop(null);

    const opts = latestOptsRef.current;
    const outcome = prepareTouchDragDropOutcome({
      event: pending.event,
      baseline: pending.baseline,
      nextStartIso: pending.nextStartIso,
      nextEndIso: pending.nextEndIso,
      changed: true,
      previewLabel: pending.previewLabel,
      events: opts.events,
      accounts: opts.accounts,
      calendars: opts.calendars,
      inFlightEventIds: opts.inFlightEventIds,
      inFlightSeriesKeys: opts.inFlightSeriesKeys,
      chosenScope: scope,
    });

    if (outcome.action === "rejected") {
      hapticsRef.current?.warning();
      opts.onDragRejected?.(outcome.message);
      return;
    }
    if (outcome.action === "commit") {
      hapticsRef.current?.success();
      void opts.onCommitMove({
        event: outcome.event,
        baseline: outcome.baseline,
        nextStartIso: outcome.nextStartIso,
        nextEndIso: outcome.nextEndIso,
        scope: outcome.scope,
      });
    }
  }, [pendingRecurringDrop]);

  const dismissRecurringDropPrompt = useCallback(() => {
    setPendingRecurringDrop(null);
  }, []);

  const notifyParentScrollBegin = useCallback(() => {
    if (gestureRef.current && !gestureRef.current.engaged) {
      clearLongPressTimer();
      gestureRef.current = null;
    }
  }, []);

  const isDragging = dragPreview !== null;

  return useMemo(
    () => ({
      dragPreview,
      floatingPill,
      isDragging,
      pendingRecurringDrop,
      createEventTouchHandlers,
      cancelActiveDrag,
      confirmRecurringDropScope,
      dismissRecurringDropPrompt,
      notifyParentScrollBegin,
    }),
    [
      cancelActiveDrag,
      confirmRecurringDropScope,
      createEventTouchHandlers,
      dismissRecurringDropPrompt,
      dragPreview,
      floatingPill,
      isDragging,
      notifyParentScrollBegin,
      pendingRecurringDrop,
    ],
  );
}
