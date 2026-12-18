"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  type DateHorizonRange,
  addMinutesToIso,
  computeMonthGridLayout,
  gridSlotToIso,
} from "../../client/layout";
import { EventCard } from "./EventCard";

export interface MonthGridProps {
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
  selectedEventKey?: string | null;
  focusedEventKey?: string | null;
  onSelectEvent?: (event: MergedCalendarEvent, anchorEl: HTMLElement) => void;
  onEventDoubleClick?: (event: MergedCalendarEvent, anchorEl: HTMLElement) => void;
  onDayClick?: (slot: TimeSlotRange) => void;
  onDayOverflowClick?: (dateKey: string, events: readonly MergedCalendarEvent[]) => void;
  interactionMode?: "default" | "slots" | "disabled";
  maxEventsPerCell?: number;
}

const MAX_WEEK_BANNER_TRACKS = 2;
const BANNER_HEIGHT_PX = 22;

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
  onDayClick,
  onDayOverflowClick,
  interactionMode = "default",
  maxEventsPerCell = 4,
}: MonthGridProps) {
  const [overflowDateKey, setOverflowDateKey] = useState<string | null>(null);
  const overflowTriggerRef = useRef<HTMLElement | null>(null);
  const overflowDialogRef = useRef<HTMLDivElement>(null);

  const weekRows = useMemo(
    () => computeMonthGridLayout(events, range.weeks, range.timeZone),
    [events, range.weeks, range.timeZone]
  );

  const weekdayHeaders = range.weeks[0]?.map((day) => day.weekdayShort) ?? [];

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
                          isSelected={selectedEventKey === banner.event.mergeKey}
                          isFocused={focusedEventKey === banner.event.mergeKey}
                          onClick={interactionMode === "default" ? onSelectEvent : undefined}
                          onDoubleClick={
                            interactionMode === "default" ? onEventDoubleClick : undefined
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

                return (
                  <div
                    key={day.dateKey}
                    data-month-day={day.dateKey}
                    onClick={() => handleEmptyDayClick(day.dateKey)}
                    className={`flex min-h-0 flex-col border-l border-white/10 p-1.5 transition first:border-l-0 hover:bg-white/[0.02] ${
                      day.isCurrentMonth ? "" : "bg-black/25"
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
                      {visibleTimed.map((event) => (
                        <EventCard
                          key={`${event.mergeKey}::${event.primaryEventId}::${day.dateKey}`}
                          event={event}
                          timeZone={range.timeZone}
                          variant="month-chip"
                          isSelected={selectedEventKey === event.mergeKey}
                          isFocused={focusedEventKey === event.mergeKey}
                          onClick={interactionMode === "default" ? onSelectEvent : undefined}
                          onDoubleClick={
                            interactionMode === "default" ? onEventDoubleClick : undefined
                          }
                        />
                      ))}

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
