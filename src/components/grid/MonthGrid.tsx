"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  type DateHorizonRange,
  type EventDragBaseline,
  type EventDragDropPayload,
  type EventDragStartCheckResult,
  type TrailingClickShield,
  addMinutesToIso,
  canDragMergedEventCard,
  compareDateKeys,
  computeDayScheduleSemantics,
  computeMonthGridLayout,
  createTrailingClickShield,
  gridSlotToIso,
  hasExceededDragThreshold,
  hexToRgba,
  isBannerEvent,
  normalizeHexColor,
  resolveDayShiftEventDrop,
} from "../../client/layout";
import { handleDialogTabTrap } from "../../client/keyboard/focusTrap";
import {
  BASELINE_VARIANT,
  resolveAccountChord,
  type VariantSpec,
} from "../../client/theme/variants";
import { EventCard } from "./EventCard";

export interface MonthGridProps {
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
  rawEventsForSemantics?: readonly MergedCalendarEvent[];
  variantSpec?: VariantSpec;
  accountColorById?: ReadonlyMap<string, string>;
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
  onDayClick?: (slot: TimeSlotRange) => void;
  onDayOverflowClick?: (dateKey: string, events: readonly MergedCalendarEvent[]) => void;
  onOverflowOpenChange?: (open: boolean) => void;
  dismissOverflowSeq?: number;
  interactionMode?: "default" | "slots" | "disabled";
  maxEventsPerCell?: number;
}

const MAX_WEEK_BANNER_TRACKS = 2;
const BANNER_HEIGHT_PX = 22;
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

type ActiveMonthEventGesture =
  | {
      engaged: false;
      pointerId: number;
      startClientX: number;
      startClientY: number;
      event: MergedCalendarEvent;
      initialDateKey: string;
    }
  | {
      engaged: true;
      pointerId: number;
      startClientX: number;
      startClientY: number;
      event: MergedCalendarEvent;
      baseline: EventDragBaseline;
      timingEvent: MergedCalendarEvent;
      grabDateKey: string;
    };

interface MonthEventDragPreview {
  sourceMergeKey: string;
  previewEvent: MergedCalendarEvent;
  previewLabel: string;
  targetStartDateKey: string;
  targetEndDateKeyExclusive: string;
}

/**
 * Multi-week Month view grid with multi-day spanning bars, dynamic row-height overflow budgeting,
 * accessible keyboard-trapped overflow drawer, and edition-specific schedule summaries.
 */
export function MonthGrid({
  range,
  events,
  rawEventsForSemantics,
  variantSpec,
  accountColorById,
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
  onDayClick,
  onDayOverflowClick,
  onOverflowOpenChange,
  dismissOverflowSeq = 0,
  interactionMode = "default",
  maxEventsPerCell = 4,
}: MonthGridProps) {
  const spec = variantSpec ?? BASELINE_VARIANT;
  const isClassic = spec.renderMode === "classic-translucent";

  const [overflowDateKey, setOverflowDateKey] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<MonthEventDragPreview | null>(null);
  const [measuredRowHeightPx, setMeasuredRowHeightPx] = useState<number | null>(null);
  const overflowTriggerRef = useRef<HTMLElement | null>(null);
  const overflowDialogRef = useRef<HTMLDivElement>(null);
  const monthRowsRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<ActiveMonthEventGesture | null>(null);
  const isDraggingRef = useRef<boolean>(false);
  const trailingClickShieldRef = useRef<TrailingClickShield | null>(null);
  const detachWindowListenersRef = useRef<(() => void) | null>(null);
  const savedBodyDragStyleRef = useRef<{ cursor: string; userSelect: string } | null>(
    null
  );
  const cancelMonthDragRef = useRef<() => void>(() => {});
  const onOverflowOpenChangeRef = useRef(onOverflowOpenChange);
  onOverflowOpenChangeRef.current = onOverflowOpenChange;
  const prevDismissOverflowSeqRef = useRef(dismissOverflowSeq);

  useEffect(() => {
    if (prevDismissOverflowSeqRef.current !== dismissOverflowSeq) {
      prevDismissOverflowSeqRef.current = dismissOverflowSeq;
      setOverflowDateKey(null);
    }
  }, [dismissOverflowSeq]);

  useEffect(() => {
    return () => {
      onOverflowOpenChangeRef.current?.(false);
    };
  }, []);

  const weekRows = useMemo(
    () => computeMonthGridLayout(events, range.weeks, range.timeZone),
    [events, range.weeks, range.timeZone]
  );

  const overflowDayEvents = useMemo(() => {
    if (!overflowDateKey) return null;
    for (const row of weekRows) {
      const bucket = row.cellsByDateKey[overflowDateKey];
      if (bucket) return bucket.allEvents;
    }
    return null;
  }, [overflowDateKey, weekRows]);

  const isOverflowDrawerOpen = Boolean(overflowDateKey && overflowDayEvents);

  useEffect(() => {
    if (overflowDateKey !== null && overflowDayEvents === null) {
      setOverflowDateKey(null);
    }
  }, [overflowDateKey, overflowDayEvents]);

  useEffect(() => {
    onOverflowOpenChangeRef.current?.(isOverflowDrawerOpen);
  }, [isOverflowDrawerOpen]);

  const eventDragEnabled = Boolean(
    interactionMode === "default" && !isOverflowDrawerOpen && canStartEventDrag && onEventDrop
  );

  const semanticsEvents = rawEventsForSemantics ?? events;
  const summaryMode = spec.availability.monthDaySummary;
  const semanticsByDateKey = useMemo(() => {
    if (summaryMode !== "riley-proportions" && summaryMode !== "turrell-24h-spectrum") {
      return null;
    }
    const map = new Map<string, ReturnType<typeof computeDayScheduleSemantics>>();
    for (const day of range.days) {
      map.set(day.dateKey, computeDayScheduleSemantics(semanticsEvents, day, range.timeZone));
    }
    return map;
  }, [range.days, range.timeZone, semanticsEvents, summaryMode]);

  useEffect(() => {
    const el = monthRowsRef.current;
    if (!el || typeof ResizeObserver === "undefined" || weekRows.length === 0) return;
    const update = () => {
      const h = el.getBoundingClientRect().height;
      if (h > 0) {
        setMeasuredRowHeightPx(h / weekRows.length);
      }
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, [weekRows.length]);

  const weekdayHeaders = range.weeks[0]?.map((day) => day.weekdayShort) ?? [];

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

  const latestDragContextRef = useRef({
    weekRows,
    timeZone: range.timeZone,
    canStartEventDrag,
    onEventDragRejected,
    onEventDragActiveChange,
    onEventDrop,
  });
  latestDragContextRef.current = {
    weekRows,
    timeZone: range.timeZone,
    canStartEventDrag,
    onEventDragRejected,
    onEventDragActiveChange,
    onEventDrop,
  };

  const resolveMonthCellDateKey = (clientX: number, clientY: number): string | null => {
    const rowsEl = monthRowsRef.current;
    const rows = latestDragContextRef.current.weekRows;
    if (!rowsEl || rows.length === 0) return null;
    const rect = rowsEl.getBoundingClientRect();
    const rowCount = rows.length;
    const weekIdx = Math.max(
      0,
      Math.min(
        rowCount - 1,
        Math.floor(((clientY - rect.top) / Math.max(1, rect.height)) * rowCount)
      )
    );
    const colIdx = Math.max(
      0,
      Math.min(6, Math.floor(((clientX - rect.left) / Math.max(1, rect.width)) * 7))
    );
    return rows[weekIdx]?.days[colIdx]?.dateKey ?? null;
  };

  cancelMonthDragRef.current = () => {
    const existing = gestureRef.current;
    const wasEngaged = Boolean(existing?.engaged || isDraggingRef.current);
    gestureRef.current = null;
    isDraggingRef.current = false;
    detachWindowListenersRef.current?.();
    detachWindowListenersRef.current = null;
    setGlobalDragCursor(false);
    setDragPreview(null);
    if (wasEngaged) {
      latestDragContextRef.current.onEventDragActiveChange?.(false);
    }
  };

  useEffect(() => {
    registerCancelEventDrag?.(() => cancelMonthDragRef.current());
    return () => {
      registerCancelEventDrag?.(null);
    };
  }, [registerCancelEventDrag]);

  useIsomorphicLayoutEffect(() => {
    if (interactionMode !== "default" || overflowDateKey !== null) {
      cancelMonthDragRef.current();
    }
  }, [interactionMode, overflowDateKey]);

  useIsomorphicLayoutEffect(() => {
    cancelMonthDragRef.current();
  }, [range.mode, range.rangeStartKey, range.rangeEndKey, range.timeZone]);

  useEffect(() => {
    return () => {
      cancelMonthDragRef.current();
      trailingClickShieldRef.current?.dispose();
      trailingClickShieldRef.current = null;
    };
  }, []);

  const beginMonthEventGesture = (
    event: MergedCalendarEvent,
    e: React.PointerEvent<HTMLButtonElement>,
    fallbackDateKey: string
  ) => {
    onEventPointerDown?.(event, e);
    if (
      interactionMode !== "default" ||
      overflowDateKey !== null ||
      e.button !== 0 ||
      !canStartEventDrag ||
      !onEventDrop ||
      gestureRef.current !== null ||
      typeof window === "undefined"
    ) {
      return;
    }

    const initialDateKey =
      resolveMonthCellDateKey(e.clientX, e.clientY) ?? fallbackDateKey;
    gestureRef.current = {
      engaged: false,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      event,
      initialDateKey,
    };

    const updatePreviewAt = (clientX: number, clientY: number) => {
      const active = gestureRef.current;
      if (!active || !active.engaged) return;
      const ctx = latestDragContextRef.current;
      const hoverDateKey =
        resolveMonthCellDateKey(clientX, clientY) ?? active.grabDateKey;
      const drop = resolveDayShiftEventDrop({
        event: active.timingEvent,
        grabDateKey: active.grabDateKey,
        hoverDateKey,
        timeZone: ctx.timeZone,
      });
      if (!drop) return;
      setDragPreview({
        sourceMergeKey: active.event.mergeKey,
        previewEvent: drop.previewEvent,
        previewLabel: drop.previewLabel,
        targetStartDateKey: drop.targetStartDateKey,
        targetEndDateKeyExclusive: drop.targetEndDateKeyExclusive,
      });
    };

    const handleWindowPointerMove = (ev: PointerEvent) => {
      const current = gestureRef.current;
      if (!current || ev.pointerId !== current.pointerId) return;
      const ctx = latestDragContextRef.current;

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

        const check = ctx.canStartEventDrag?.(current.event);
        if (!check || !check.ok) {
          gestureRef.current = null;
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

        gestureRef.current = {
          engaged: true,
          pointerId: current.pointerId,
          startClientX: current.startClientX,
          startClientY: current.startClientY,
          event: current.event,
          baseline: check.baseline,
          timingEvent,
          grabDateKey: current.initialDateKey,
        };
        isDraggingRef.current = true;
        setGlobalDragCursor(true);
        ctx.onEventDragActiveChange?.(true);
      }

      updatePreviewAt(ev.clientX, ev.clientY);
    };

    const handleWindowPointerUp = (ev: PointerEvent) => {
      const current = gestureRef.current;
      if (!current || ev.pointerId !== current.pointerId) return;

      gestureRef.current = null;
      detachWindowListeners();
      setGlobalDragCursor(false);

      if (!current.engaged) {
        return;
      }

      getTrailingClickShield().markPointerReleased(ev.pointerId);
      isDraggingRef.current = false;
      setDragPreview(null);
      const ctx = latestDragContextRef.current;
      ctx.onEventDragActiveChange?.(false);

      const finalDateKey = resolveMonthCellDateKey(ev.clientX, ev.clientY);
      if (!finalDateKey) return;
      const drop = resolveDayShiftEventDrop({
        event: current.timingEvent,
        grabDateKey: current.grabDateKey,
        hoverDateKey: finalDateKey,
        timeZone: ctx.timeZone,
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
      const current = gestureRef.current;
      if (!current) return;
      if (
        ev &&
        "pointerId" in ev &&
        typeof (ev as PointerEvent).pointerId === "number" &&
        (ev as PointerEvent).pointerId !== current.pointerId
      ) {
        return;
      }
      cancelMonthDragRef.current();
    };

    function detachWindowListeners() {
      window.removeEventListener("pointermove", handleWindowPointerMove, true);
      window.removeEventListener("pointerup", handleWindowPointerUp, true);
      window.removeEventListener("pointercancel", handleWindowCancelOrBlur, true);
      window.removeEventListener("blur", handleWindowCancelOrBlur);
      if (detachWindowListenersRef.current === detachWindowListeners) {
        detachWindowListenersRef.current = null;
      }
    }

    detachWindowListenersRef.current = detachWindowListeners;
    window.addEventListener("pointermove", handleWindowPointerMove, true);
    window.addEventListener("pointerup", handleWindowPointerUp, true);
    window.addEventListener("pointercancel", handleWindowCancelOrBlur, true);
    window.addEventListener("blur", handleWindowCancelOrBlur);
  };

  useEffect(() => {
    if (interactionMode === "disabled" && overflowDateKey) {
      setOverflowDateKey(null);
    }
  }, [interactionMode, overflowDateKey]);

  const closeOverflowAndRestoreFocus = () => {
    setOverflowDateKey(null);
    const trigger = overflowTriggerRef.current;
    if (trigger && trigger.isConnected) {
      requestAnimationFrame(() => trigger.focus());
    }
  };

  useEffect(() => {
    if (!overflowDateKey) return;
    if (overflowDialogRef.current && typeof overflowDialogRef.current.focus === "function") {
      overflowDialogRef.current.focus({ preventScroll: true });
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeOverflowAndRestoreFocus();
      }
    };
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [overflowDateKey]);

  const handleEmptyDayClick = (dateKey: string) => {
    if (interactionMode !== "default") return;
    const startIso = gridSlotToIso(dateKey, 9 * 60, range.timeZone);
    const endIso = addMinutesToIso(startIso, 30);
    onDayClick?.({ startIso, endIso });
  };

  return (
    <div
      data-view-mode="month"
      style={{
        backgroundColor: "var(--dc-grid-bg)",
        color: "var(--dc-app-ink)",
      }}
      className="relative flex h-full min-h-0 flex-col overflow-hidden"
    >
      {/* Weekday Header */}
      <div
        style={{
          backgroundColor: "var(--dc-dayhdr-bg)",
          borderColor: "var(--dc-header-border)",
        }}
        className="grid shrink-0 grid-cols-7 border-b"
      >
        {weekdayHeaders.map((label) => (
          <div
            key={label}
            style={{
              borderColor: "var(--dc-header-border)",
              color: "var(--dc-dayhdr-muted)",
              fontFamily: "var(--dc-font-dayhdr)",
            }}
            className="border-l py-2 text-center text-[11px] font-semibold uppercase tracking-wider first:border-l-0"
          >
            {label}
          </div>
        ))}
      </div>

      {/* Month Week Rows */}
      <div
        ref={monthRowsRef}
        className="grid min-h-0 flex-1"
        style={{ gridTemplateRows: `repeat(${weekRows.length}, minmax(0, 1fr))` }}
      >
        {weekRows.map((row) => {
          const hasSummaryBar =
            summaryMode === "riley-proportions" || summaryMode === "turrell-24h-spectrum";
          const headerOffsetPx = hasSummaryBar ? 38 : 28;
          const summaryExtraPx = hasSummaryBar ? 10 : 0;

          const dynamicBannerCap =
            measuredRowHeightPx !== null && measuredRowHeightPx < 92
              ? 1
              : MAX_WEEK_BANNER_TRACKS;
          const visibleBanners = row.banners.filter((b) => b.trackIndex < dynamicBannerCap);
          const visibleBannerTracks = Math.min(row.bannerTrackCount, dynamicBannerCap);
          const bannerAreaPx = visibleBannerTracks * BANNER_HEIGHT_PX;

          return (
            <div
              key={row.weekIndex}
              data-month-week={row.weekIndex}
              style={{ borderColor: "var(--dc-col-border)" }}
              className="relative grid grid-cols-7 border-b last:border-b-0"
            >
              {/* Spanning All-Day / Multi-Day Banners */}
              {visibleBannerTracks > 0 ? (
                <div
                  className="pointer-events-none absolute right-0 left-0 z-10"
                  style={{ top: `${headerOffsetPx}px` }}
                >
                  {visibleBanners.map((banner) => {
                    const leftPct = (banner.startCol / 7) * 100;
                    const widthPct = (banner.spanCols / 7) * 100;
                    const topPx = banner.trackIndex * BANNER_HEIGHT_PX;
                    const isBannerDraggable =
                      eventDragEnabled && canDragMergedEventCard(banner.event);
                    const isDraggingSource =
                      dragPreview?.sourceMergeKey === banner.event.mergeKey;
                    const fallbackDateKey =
                      row.days[banner.startCol]?.dateKey ?? range.anchorDateKey;
                    return (
                      <div
                        key={banner.bannerKey}
                        className="pointer-events-auto"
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
                              ? (ev, pointerEv) =>
                                  beginMonthEventGesture(ev, pointerEv, fallbackDateKey)
                              : undefined
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {/* 7 Day Cells */}
              {row.days.map((day, colIdx) => {
                const bucket = row.cellsByDateKey[day.dateKey];
                const daySem = semanticsByDateKey?.get(day.dateKey) ?? null;
                const visibleBannersInCell = visibleBanners.filter(
                  (b) => colIdx >= b.startCol && colIdx < b.startCol + b.spanCols
                ).length;
                const hiddenBannersInCell = row.banners.filter(
                  (b) =>
                    b.trackIndex >= dynamicBannerCap &&
                    colIdx >= b.startCol &&
                    colIdx < b.startCol + b.spanCols
                ).length;

                const timedEvents = bucket?.timedEvents ?? [];
                const chipPitchPx = 22;
                const usedTopPx = 36 + summaryExtraPx + bannerAreaPx;
                const availableForChipsPx =
                  measuredRowHeightPx !== null ? Math.max(0, measuredRowHeightPx - usedTopPx) : null;
                const heightChipCap =
                  availableForChipsPx !== null
                    ? Math.max(0, Math.floor(availableForChipsPx / chipPitchPx))
                    : maxEventsPerCell;

                const logicalCap = Math.max(0, maxEventsPerCell - visibleBannersInCell);
                const effectiveTimedSlots = Math.min(logicalCap, heightChipCap);

                const visibleTimed = timedEvents.slice(0, effectiveTimedSlots);
                const hiddenTimedCount = Math.max(0, timedEvents.length - visibleTimed.length);
                const hiddenTotal = hiddenBannersInCell + hiddenTimedCount;

                const remainingBelowChipsPx =
                  availableForChipsPx !== null
                    ? availableForChipsPx - visibleTimed.length * chipPitchPx
                    : 24;
                const putOverflowInHeader =
                  hiddenTotal > 0 && measuredRowHeightPx !== null && remainingBelowChipsPx < 18;

                const isDropTargetDay = Boolean(
                  dragPreview &&
                    compareDateKeys(day.dateKey, dragPreview.targetStartDateKey) >= 0 &&
                    compareDateKeys(day.dateKey, dragPreview.targetEndDateKeyExclusive) < 0
                );
                const isDropPrimaryStartDay =
                  dragPreview?.targetStartDateKey === day.dateKey;
                const isWeekend = day.dayOfWeek === 0 || day.dayOfWeek === 6;

                const cellBg = isDropTargetDay
                  ? hexToRgba(spec.canvas.focusRing, 0.14)
                  : !day.isCurrentMonth
                    ? "var(--dc-offmonth-bg)"
                    : day.isToday
                      ? "var(--dc-today-col-bg)"
                      : isWeekend
                        ? "var(--dc-weekend-col-bg)"
                        : "var(--dc-grid-bg)";

                const renderOverflowButton = (compactHeader: boolean) => (
                  <button
                    type="button"
                    data-month-overflow={day.dateKey}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (interactionMode === "disabled") return;
                      if (onDayOverflowClick && bucket) {
                        onDayOverflowClick(day.dateKey, bucket.allEvents);
                      } else {
                        overflowTriggerRef.current = e.currentTarget;
                        setOverflowDateKey(day.dateKey);
                      }
                    }}
                    style={{
                      color: isClassic ? "#93C5FD" : "var(--dc-app-ink)",
                      backgroundColor: isClassic
                        ? "transparent"
                        : "var(--dc-subtle-bg)",
                      fontFamily: "var(--dc-font-mono)",
                    }}
                    className={`dc-focusable ${
                      compactHeader ? "px-1 py-[1px] text-[9.5px]" : "mt-0.5 w-fit px-1 py-0.5 text-[10px]"
                    } shrink-0 rounded font-semibold hover:opacity-85`}
                  >
                    +{hiddenTotal} more
                  </button>
                );

                return (
                  <div
                    key={day.dateKey}
                    data-month-day={day.dateKey}
                    data-month-drop-target={isDropTargetDay ? "true" : undefined}
                    onClick={() => handleEmptyDayClick(day.dateKey)}
                    style={{
                      borderColor: "var(--dc-col-border)",
                      backgroundColor: cellBg,
                      backgroundImage:
                        !day.isCurrentMonth && spec.texture.offMonthHalftone
                          ? "radial-gradient(circle, rgba(18,18,22,0.14) 1px, transparent 1.1px)"
                          : undefined,
                      backgroundSize:
                        !day.isCurrentMonth && spec.texture.offMonthHalftone
                          ? "6px 6px"
                          : undefined,
                    }}
                    className="relative flex min-h-0 flex-col border-l p-1.5 transition first:border-l-0"
                  >
                    <div className="mb-1 flex shrink-0 items-center justify-between gap-1">
                      <span
                        style={{
                          fontFamily: "var(--dc-font-dayhdr)",
                          ...(day.isToday
                            ? {
                                backgroundColor: "var(--dc-today-badge-bg)",
                                color: "var(--dc-today-badge-ink)",
                                borderRadius: "var(--dc-month-today-radius)",
                                boxShadow: "var(--dc-month-today-shadow)",
                              }
                            : {
                                color: day.isCurrentMonth
                                  ? "var(--dc-app-ink)"
                                  : "var(--dc-app-muted)",
                              }),
                        }}
                        className={`inline-flex h-5 min-w-5 items-center justify-center px-1 ${
                          spec.id === "v2"
                            ? "text-[14px] font-black tracking-tight"
                            : "rounded-full text-[11px] font-semibold"
                        }`}
                      >
                        {day.dayNumber === 1 ? `${day.monthShort} 1` : day.dayNumber}
                      </span>

                      <div className="flex items-center gap-1">
                        {summaryMode === "riley-proportions" && daySem?.hasConflict ? (
                          <span
                            title="Scheduling conflict"
                            aria-label="Scheduling conflict"
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor: spec.availability.conflictPrimaryColor,
                            }}
                          />
                        ) : null}
                        {putOverflowInHeader ? renderOverflowButton(true) : null}
                      </div>
                    </div>

                    {/* V9: Working-Day Occupied vs. Free Proportion Bar (Working-hours denominator!) */}
                    {summaryMode === "riley-proportions" && daySem ? (
                      <div
                        aria-hidden="true"
                        data-month-riley-bar={day.dateKey}
                        className="mb-1 flex h-[4px] w-full shrink-0 overflow-hidden rounded-[1px]"
                        style={{ backgroundColor: spec.availability.rileyFreeColor }}
                      >
                        <span
                          style={{
                            width: `${Math.round(daySem.workingOccupiedRatio * 100)}%`,
                            backgroundColor: daySem.hasConflict
                              ? spec.availability.conflictPrimaryColor
                              : spec.availability.rileyOccupiedColor,
                          }}
                          className="h-full"
                        />
                      </div>
                    ) : null}

                    {/* V10 & V★: Chronological 24-Hour Horizon Aperture Spectrum Strip (Full-day elapsed ratio!) */}
                    {summaryMode === "turrell-24h-spectrum" && daySem ? (
                      <div
                        aria-hidden="true"
                        data-month-horizon-spectrum={day.dateKey}
                        className="relative mb-1 h-[4px] w-full shrink-0 overflow-hidden rounded-[1px]"
                        style={{
                          backgroundColor: spec.isLightCanvas
                            ? "rgba(22, 19, 32, 0.10)"
                            : "rgba(92, 225, 230, 0.24)",
                        }}
                      >
                        {daySem.fullDaySegments.map((seg, sIdx) => {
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
                                width: `${Math.max(2, (seg.endRatio - seg.startRatio) * 100)}%`,
                                backgroundColor: segColor,
                              }}
                              className="absolute top-0 bottom-0"
                            />
                          );
                        })}
                      </div>
                    ) : null}

                    {bannerAreaPx > 0 ? (
                      <div style={{ height: `${bannerAreaPx}px` }} className="shrink-0" />
                    ) : null}

                    <div className="flex min-h-0 flex-col gap-0.5 overflow-hidden">
                      {visibleTimed.map((event) => {
                        const isChipDraggable =
                          eventDragEnabled && canDragMergedEventCard(event);
                        const isDraggingSource =
                          dragPreview?.sourceMergeKey === event.mergeKey;
                        return (
                          <EventCard
                            key={`${event.mergeKey}::${event.primaryEventId}::${day.dateKey}`}
                            event={event}
                            timeZone={range.timeZone}
                            variant="month-chip"
                            variantSpec={spec}
                            accountColorById={accountColorById}
                            isDraggable={isChipDraggable}
                            isDraggingSource={isDraggingSource}
                            isSelected={selectedEventKey === event.mergeKey}
                            isFocused={focusedEventKey === event.mergeKey}
                            onClick={interactionMode === "default" ? onSelectEvent : undefined}
                            onDoubleClick={
                              interactionMode === "default" ? onEventDoubleClick : undefined
                            }
                            onPointerDown={
                              interactionMode === "default"
                                ? (ev, pointerEv) =>
                                    beginMonthEventGesture(ev, pointerEv, day.dateKey)
                                : undefined
                            }
                          />
                        );
                      })}

                      {hiddenTotal > 0 && !putOverflowInHeader ? renderOverflowButton(false) : null}
                    </div>

                    {isDropPrimaryStartDay && dragPreview ? (
                      <div
                        data-event-drag-preview="true"
                        data-preview-label={dragPreview.previewLabel}
                        style={
                          isClassic
                            ? {
                                backgroundColor: hexToRgba(
                                  normalizeHexColor(dragPreview.previewEvent.primaryColorHex),
                                  0.38
                                ),
                                borderColor: normalizeHexColor(
                                  dragPreview.previewEvent.primaryColorHex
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
                        className={`pointer-events-none absolute right-1.5 bottom-1.5 left-1.5 z-30 flex items-center justify-between gap-1 overflow-hidden border px-1.5 py-1 text-[10px] font-semibold shadow-2xl ${
                          isClassic
                            ? "rounded-[4px] text-white shadow-black/80 ring-2 ring-white/90"
                            : ""
                        }`}
                      >
                        <span className="truncate">
                          {dragPreview.previewEvent.title || "(No title)"}
                        </span>
                        <span
                          className="shrink-0 font-mono text-[9px]"
                          style={{
                            color: isClassic
                              ? "rgba(255,255,255,0.9)"
                              : spec.palette.dragPreview.metaInk,
                          }}
                        >
                          {dragPreview.previewLabel}
                        </span>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      {/* Inline Accessible Overflow Day Drawer */}
      {overflowDateKey && overflowDayEvents ? (
        <div
          ref={overflowDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={`Events for ${overflowDateKey}`}
          tabIndex={-1}
          data-keyboard-modal="true"
          data-month-overflow-dialog={overflowDateKey}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
              return;
            }
            handleDialogTabTrap(e, overflowDialogRef.current);
          }}
          className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 p-4 outline-none backdrop-blur-xs"
          onClick={closeOverflowAndRestoreFocus}
        >
          <div
            style={{
              backgroundColor: "var(--dc-panel-bg)",
              color: "var(--dc-panel-ink)",
              borderColor: "var(--dc-panel-border)",
            }}
            className="w-full max-w-sm rounded-xl border p-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{ borderColor: "var(--dc-subtle-border)" }}
              className="mb-2 flex items-center justify-between border-b pb-2"
            >
              <h3 className="text-xs font-semibold uppercase tracking-wider">
                {overflowDateKey} ({overflowDayEvents.length})
              </h3>
              <button
                type="button"
                onClick={closeOverflowAndRestoreFocus}
                className="dc-focusable rounded px-1.5 py-0.5 text-xs opacity-80 hover:opacity-100"
              >
                Close
              </button>
            </div>
            <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
              {overflowDayEvents.map((event) => (
                <EventCard
                  key={`${event.mergeKey}::${event.primaryEventId}::overflow`}
                  event={event}
                  timeZone={range.timeZone}
                  variant={isBannerEvent(event) ? "banner" : "month-chip"}
                  variantSpec={spec}
                  accountColorById={accountColorById}
                  isSelected={selectedEventKey === event.mergeKey}
                  isFocused={focusedEventKey === event.mergeKey}
                  onClick={(ev, el) => {
                    const returnTarget =
                      overflowTriggerRef.current && overflowTriggerRef.current.isConnected
                        ? overflowTriggerRef.current
                        : el;
                    setOverflowDateKey(null);
                    if (interactionMode === "default") {
                      onSelectEvent?.(ev, returnTarget);
                    }
                  }}
                  onDoubleClick={interactionMode === "default" ? onEventDoubleClick : undefined}
                />
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
