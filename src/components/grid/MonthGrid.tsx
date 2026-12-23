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
  computeMonthGridLayout,
  createTrailingClickShield,
  gridSlotToIso,
  hasExceededDragThreshold,
  hexToRgba,
  normalizeHexColor,
  resolveDayShiftEventDrop,
} from "../../client/layout";
import { EventCard } from "./EventCard";

export interface MonthGridProps {
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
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
 * Multi-week Month view grid with multi-day spanning bars and accessible per-day overflow popovers.
 */
export function MonthGrid({
  range,
  events,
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
  interactionMode = "default",
  maxEventsPerCell = 4,
}: MonthGridProps) {
  const [overflowDateKey, setOverflowDateKey] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<MonthEventDragPreview | null>(null);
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

  const eventDragEnabled = Boolean(
    interactionMode === "default" && !overflowDateKey && canStartEventDrag && onEventDrop
  );

  const weekRows = useMemo(
    () => computeMonthGridLayout(events, range.weeks, range.timeZone),
    [events, range.weeks, range.timeZone]
  );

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

  useEffect(() => {
    if (!overflowDateKey) return;
    if (overflowDialogRef.current && typeof overflowDialogRef.current.focus === "function") {
      overflowDialogRef.current.focus({ preventScroll: true });
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOverflowDateKey(null);
        const trigger = overflowTriggerRef.current;
        if (trigger && trigger.isConnected) {
          requestAnimationFrame(() => trigger.focus());
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [overflowDateKey]);

  const handleEmptyDayClick = (dateKey: string) => {
    if (interactionMode !== "default") return;
    const startIso = gridSlotToIso(dateKey, 9 * 60, range.timeZone);
    const endIso = addMinutesToIso(startIso, 30);
    onDayClick?.({ startIso, endIso });
  };

  const overflowDayEvents = useMemo(() => {
    if (!overflowDateKey) return null;
    for (const row of weekRows) {
      const bucket = row.cellsByDateKey[overflowDateKey];
      if (bucket) return bucket.allEvents;
    }
    return null;
  }, [overflowDateKey, weekRows]);

  return (
    <div
      data-view-mode="month"
      className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[#0b0d12] text-gray-100"
    >
      {/* Weekday Header */}
      <div className="grid shrink-0 grid-cols-7 border-b border-white/10 bg-[#0d1017]">
        {weekdayHeaders.map((label) => (
          <div
            key={label}
            className="border-l border-white/10 py-2 text-center text-[11px] font-semibold uppercase tracking-wider text-gray-400 first:border-l-0"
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
          const visibleBanners = row.banners.filter((b) => b.trackIndex < MAX_WEEK_BANNER_TRACKS);
          const visibleBannerTracks = Math.min(row.bannerTrackCount, MAX_WEEK_BANNER_TRACKS);
          const bannerAreaPx = visibleBannerTracks * BANNER_HEIGHT_PX;

          return (
            <div
              key={row.weekIndex}
              data-month-week={row.weekIndex}
              className="relative grid grid-cols-7 border-b border-white/10 last:border-b-0"
            >
              {/* Spanning All-Day / Multi-Day Banners */}
              {visibleBannerTracks > 0 ? (
                <div className="pointer-events-none absolute right-0 left-0 top-[26px] z-10">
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
                const visibleBannersInCell = visibleBanners.filter(
                  (b) => colIdx >= b.startCol && colIdx < b.startCol + b.spanCols
                ).length;
                const hiddenBannersInCell = row.banners.filter(
                  (b) =>
                    b.trackIndex >= MAX_WEEK_BANNER_TRACKS &&
                    colIdx >= b.startCol &&
                    colIdx < b.startCol + b.spanCols
                ).length;

                const remainingSlots = Math.max(0, maxEventsPerCell - visibleBannersInCell);
                const timedEvents = bucket?.timedEvents ?? [];
                const visibleTimed = timedEvents.slice(0, remainingSlots);
                const hiddenTimedCount = Math.max(0, timedEvents.length - visibleTimed.length);
                const hiddenTotal = hiddenBannersInCell + hiddenTimedCount;
                const isDropTargetDay = Boolean(
                  dragPreview &&
                    compareDateKeys(day.dateKey, dragPreview.targetStartDateKey) >= 0 &&
                    compareDateKeys(day.dateKey, dragPreview.targetEndDateKeyExclusive) < 0
                );
                const isDropPrimaryStartDay =
                  dragPreview?.targetStartDateKey === day.dateKey;

                return (
                  <div
                    key={day.dateKey}
                    data-month-day={day.dateKey}
                    data-month-drop-target={isDropTargetDay ? "true" : undefined}
                    onClick={() => handleEmptyDayClick(day.dateKey)}
                    className={`relative flex min-h-0 flex-col border-l border-white/10 p-1.5 transition first:border-l-0 ${
                      isDropTargetDay
                        ? "bg-blue-500/10 ring-1 ring-inset ring-blue-400/60"
                        : `hover:bg-white/[0.02] ${day.isCurrentMonth ? "" : "bg-black/25"}`
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span
                        className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-semibold ${
                          day.isToday
                            ? "bg-blue-600 text-white"
                            : day.isCurrentMonth
                              ? "text-gray-200"
                              : "text-gray-500"
                        }`}
                      >
                        {day.dayNumber === 1 ? `${day.monthShort} 1` : day.dayNumber}
                      </span>
                    </div>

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

                      {hiddenTotal > 0 ? (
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
                          className="mt-0.5 w-fit rounded px-1 py-0.5 text-[10px] font-medium text-blue-300 hover:bg-white/10"
                        >
                          +{hiddenTotal} more
                        </button>
                      ) : null}
                    </div>

                    {isDropPrimaryStartDay && dragPreview ? (
                      <div
                        data-event-drag-preview="true"
                        data-preview-label={dragPreview.previewLabel}
                        style={{
                          backgroundColor: hexToRgba(
                            normalizeHexColor(dragPreview.previewEvent.primaryColorHex),
                            0.38
                          ),
                          borderColor: normalizeHexColor(
                            dragPreview.previewEvent.primaryColorHex
                          ),
                          borderLeftWidth: "3px",
                        }}
                        className="pointer-events-none absolute right-1.5 bottom-1.5 left-1.5 z-30 flex items-center justify-between gap-1 overflow-hidden rounded-[4px] border px-1.5 py-1 text-[10px] font-semibold text-white shadow-2xl shadow-black/80 ring-2 ring-white/90"
                      >
                        <span className="truncate">
                          {dragPreview.previewEvent.title || "(No title)"}
                        </span>
                        <span className="shrink-0 font-mono text-[9px] text-white/90">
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
          aria-label={`Events for ${overflowDateKey}`}
          tabIndex={-1}
          data-month-overflow-dialog={overflowDateKey}
          className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 p-4 outline-none backdrop-blur-xs"
          onClick={() => setOverflowDateKey(null)}
        >
          <div
            className="w-full max-w-sm rounded-xl border border-white/15 bg-[#131722] p-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between border-b border-white/10 pb-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-200">
                {overflowDateKey} ({overflowDayEvents.length})
              </h3>
              <button
                type="button"
                onClick={() => {
                  setOverflowDateKey(null);
                  const trigger = overflowTriggerRef.current;
                  if (trigger && trigger.isConnected) {
                    requestAnimationFrame(() => trigger.focus());
                  }
                }}
                className="rounded px-1.5 py-0.5 text-xs text-gray-400 hover:bg-white/10 hover:text-white"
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
                  variant={event.isAllDay ? "banner" : "month-chip"}
                  isSelected={selectedEventKey === event.mergeKey}
                  isFocused={focusedEventKey === event.mergeKey}
                  onClick={(ev, el) => {
                    // Keep the visible "+N more" button as the focus return target once this drawer unmounts.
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
