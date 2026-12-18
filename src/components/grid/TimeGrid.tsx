"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  ALL_DAY_COLLAPSE_THRESHOLD,
  type CalendarDayColumn,
  DEFAULT_HOUR_HEIGHT_PX,
  type DateHorizonRange,
  addMinutesToIso,
  computeAllDayBannerLayout,
  computeTimedEventLayout,
  formatCompactTime,
  getTimeZoneShortName,
  gridSlotToIso,
  isoToWallClockMinutes,
} from "../../client/layout";
import { EventCard } from "./EventCard";

export interface TimeGridProps {
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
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
  onSlotClick?: (slot: TimeSlotRange) => void;
  onSlotRangeSelect?: (slot: TimeSlotRange) => void;
  interactionMode?: "default" | "slots" | "disabled";
  slotStepMinutes?: number;
  defaultSlotDurationMinutes?: number;
  allDayExpanded?: boolean;
  onToggleAllDayExpanded?: (expanded: boolean) => void;
  renderDayOverlay?: (day: CalendarDayColumn, hourHeightPx: number) => React.ReactNode;
  scrollToHour?: number;
}

interface ActiveSlotDrag {
  pointerId: number;
  dayIndex: number;
  dateKey: string;
  anchorMinute: number;
  currentMinute: number;
  moved: boolean;
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const BANNER_ROW_HEIGHT_PX = 26;

function formatHourLabel(hour: number): string {
  if (hour === 0) return "";
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return "12 PM";
  return `${hour - 12} PM`;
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

/**
 * Resolves a TimeGrid pointer release into either a drag range or single-slot click.
 * Resolves both boundaries in `timeZone` so DST spring-forward/fall-back drags match the visual highlight.
 */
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
 */
export function TimeGrid({
  range,
  events,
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
  onSlotClick,
  onSlotRangeSelect,
  interactionMode = "default",
  slotStepMinutes = 15,
  defaultSlotDurationMinutes = 30,
  allDayExpanded: controlledAllDayExpanded,
  onToggleAllDayExpanded,
  renderDayOverlay,
  scrollToHour = 8,
}: TimeGridProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const columnsWrapperRef = useRef<HTMLDivElement>(null);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const [liveNowMs, setLiveNowMs] = useState<number>(() =>
    nowIso ? Date.parse(nowIso) : Date.now()
  );
  const [activeDrag, setActiveDrag] = useState<ActiveSlotDrag | null>(null);

  const isAllDayExpanded = controlledAllDayExpanded ?? uncontrolledExpanded;
  const totalGridHeightPx = 24 * hourHeightPx;
  const effectiveNowMs = nowIso ? Date.parse(nowIso) : liveNowMs;

  useEffect(() => {
    if (nowIso) return;
    const timer = setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [nowIso]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const targetTop = Math.max(0, (scrollToHour - 0.5) * hourHeightPx);
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: targetTop, behavior: "auto" });
    } else {
      el.scrollTop = targetTop;
    }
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

  const todayColIndex = useMemo(() => {
    if (!Number.isFinite(effectiveNowMs)) return -1;
    return range.days.findIndex(
      (day) => effectiveNowMs >= day.dayStartMs && effectiveNowMs < day.nextDayStartMs
    );
  }, [effectiveNowMs, range.days]);

  const currentTimeTopPx = useMemo(() => {
    if (todayColIndex === -1 || !Number.isFinite(effectiveNowMs)) return null;
    const minutes = isoToWallClockMinutes(effectiveNowMs, range.timeZone);
    return (minutes / 60) * hourHeightPx;
  }, [effectiveNowMs, hourHeightPx, range.timeZone, todayColIndex]);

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

  const renderGutterHeaders = () => {
    if (timezoneGutterSlot) {
      return (
        <div className="flex flex-1 items-center justify-end px-2 py-2 text-[10px] font-medium uppercase tracking-wider text-gray-400">
          {timezoneGutterHeaderSlot ?? primaryTzLabel}
        </div>
      );
    }
    return (
      <div className="flex flex-1 items-end pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
        {secondaryTimeZones.map((tz) => (
          <div key={tz} className="w-11 shrink-0 truncate px-1 text-right text-gray-500">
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
        <div className="shrink-0 border-r border-white/10" style={{ height: `${totalGridHeightPx}px` }}>
          {timezoneGutterSlot}
        </div>
      );
    }
    return (
      <div
        className="relative flex shrink-0 select-none border-r border-white/10 bg-[#0b0d12]"
        style={{ height: `${totalGridHeightPx}px` }}
      >
        {secondaryTimeZones.map((tz) => (
          <div key={tz} className="relative w-11 shrink-0 border-r border-white/5">
            {HOURS.map((hour) => (
              <div
                key={hour}
                style={{ top: `${hour * hourHeightPx}px` }}
                className="absolute right-1.5 -translate-y-1/2 font-mono text-[10px] text-gray-500/80"
              >
                {formatSecondaryHour(hour, tz)}
              </div>
            ))}
          </div>
        ))}
        <div className="relative w-14 shrink-0">
          {HOURS.map((hour) => (
            <div
              key={hour}
              style={{ top: `${hour * hourHeightPx}px` }}
              className="absolute right-2 -translate-y-1/2 font-mono text-[10px] font-medium text-gray-400"
            >
              {formatHourLabel(hour)}
            </div>
          ))}
        </div>
      </div>
    );
  };

  const bannerStripHeightPx =
    visibleTrackLimit > 0
      ? visibleTrackLimit * BANNER_ROW_HEIGHT_PX + 8 + (bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? 22 : 0)
      : 0;

  return (
    <div
      data-view-mode={range.mode}
      ref={scrollContainerRef}
      className="h-full min-h-0 overflow-y-auto overflow-x-hidden bg-[#0b0d12] text-gray-100"
    >
      {/* Shared 2-column CSS Grid guarantees pixel-aligned columns across sticky headers, all-day strip, and 24h body */}
      <div
        className="grid min-h-full"
        style={{ gridTemplateColumns: "auto minmax(0, 1fr)" }}
      >
        {/* Row 1, Col 1: Sticky Left Gutter Header + All-day Label */}
        <div className="sticky top-0 z-40 flex flex-col border-r border-b border-white/10 bg-[#0d1017]/95 backdrop-blur-sm">
          {renderGutterHeaders()}
          {bannerLayout.trackCount > 0 ? (
            <div
              className="flex items-start justify-end border-t border-white/10 pt-1.5"
              style={{ height: `${bannerStripHeightPx}px` }}
            >
              {!timezoneGutterSlot ? (
                <div className="w-14 shrink-0 pr-2 text-right text-[10px] font-medium uppercase tracking-wide text-gray-500">
                  All-day
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Row 1, Col 2: Sticky Day Headers + Collapsible All-Day Strip */}
        <div className="sticky top-0 z-30 min-w-0 border-b border-white/10 bg-[#0d1017]/95 backdrop-blur-sm">
          <div
            className="grid min-w-0"
            style={{ gridTemplateColumns: `repeat(${range.days.length}, minmax(0, 1fr))` }}
          >
            {range.days.map((day) => (
              <div
                key={day.dateKey}
                data-day-header={day.dateKey}
                className="flex items-center justify-center gap-1.5 border-l border-white/10 py-2 first:border-l-0"
              >
                <span
                  className={`text-[11px] font-medium uppercase tracking-wider ${
                    day.isToday ? "text-blue-400" : "text-gray-400"
                  }`}
                >
                  {day.weekdayShort}
                </span>
                <span
                  className={`flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-xs font-semibold ${
                    day.isToday ? "bg-blue-600 text-white" : "text-gray-200"
                  }`}
                >
                  {day.dayNumber}
                </span>
              </div>
            ))}
          </div>

          {bannerLayout.trackCount > 0 ? (
            <div
              className="relative min-w-0 overflow-hidden border-t border-white/10 bg-[#0b0d12]/80"
              style={{ height: `${bannerStripHeightPx}px` }}
              data-allday-strip="true"
            >
              <div
                className="pointer-events-none absolute inset-0 grid"
                style={{ gridTemplateColumns: `repeat(${range.days.length}, minmax(0, 1fr))` }}
              >
                {range.days.map((day) => (
                  <div key={day.dateKey} className="border-l border-white/5 first:border-l-0" />
                ))}
              </div>

              {visibleBanners.map((banner) => {
                const leftPct = (banner.startCol / range.days.length) * 100;
                const widthPct = (banner.spanCols / range.days.length) * 100;
                const topPx = 4 + banner.trackIndex * BANNER_ROW_HEIGHT_PX;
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
                      continuesBefore={banner.continuesBefore}
                      continuesAfter={banner.continuesAfter}
                      isSelected={selectedEventKey === banner.event.mergeKey}
                      isFocused={focusedEventKey === banner.event.mergeKey}
                      onClick={interactionMode === "default" ? onSelectEvent : undefined}
                      onDoubleClick={
                        interactionMode === "default" ? onEventDoubleClick : undefined
                      }
                      onPointerDown={
                        interactionMode === "default" ? onEventPointerDown : undefined
                      }
                    />
                  </div>
                );
              })}

              {bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD ? (
                <button
                  type="button"
                  data-allday-toggle="true"
                  onClick={toggleAllDay}
                  className="absolute bottom-1 left-2 rounded px-1.5 py-0.5 text-[10px] font-medium text-blue-300 hover:bg-white/10"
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
          {/* Full-width Hour & Half-Hour Gridlines */}
          <div className="pointer-events-none absolute inset-0">
            {HOURS.map((hour) => (
              <React.Fragment key={hour}>
                <div
                  style={{ top: `${hour * hourHeightPx}px` }}
                  className="absolute right-0 left-0 border-t border-white/[0.07]"
                />
                <div
                  style={{ top: `${(hour + 0.5) * hourHeightPx}px` }}
                  className="absolute right-0 left-0 border-t border-dashed border-white/[0.03]"
                />
              </React.Fragment>
            ))}
          </div>

          {/* Live Current-Time Red Line */}
          {currentTimeTopPx !== null ? (
            <div
              data-current-time-line="true"
              style={{ top: `${currentTimeTopPx}px` }}
              className="pointer-events-none absolute right-0 left-0 z-30"
            >
              <div className="h-[1px] w-full bg-red-500/35" />
              {todayColIndex >= 0 ? (
                <div
                  style={{
                    left: `${(todayColIndex / range.days.length) * 100}%`,
                    width: `${(1 / range.days.length) * 100}%`,
                  }}
                  className="absolute -top-[1px] flex items-center"
                >
                  <span className="-ml-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-red-500 shadow shadow-red-500/50" />
                  <div className="h-[2px] flex-1 bg-red-500" />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Day Columns */}
          {range.days.map((day, dayIndex) => {
            const items = timedLayoutsByDay[dayIndex] ?? [];
            const isDraggingThisDay = activeDrag?.dayIndex === dayIndex;
            const dragStartMin = isDraggingThisDay
              ? Math.min(activeDrag.anchorMinute, activeDrag.currentMinute)
              : 0;
            const dragEndMin = isDraggingThisDay
              ? Math.max(activeDrag.anchorMinute, activeDrag.currentMinute) + slotStepMinutes
              : 0;

            return (
              <div
                key={day.dateKey}
                data-day-column={day.dateKey}
                onPointerDown={(e) => handleColumnPointerDown(dayIndex, day.dateKey, e)}
                onPointerMove={handleColumnPointerMove}
                onPointerUp={handleColumnPointerUp}
                onPointerCancel={handleColumnPointerCancel}
                className={`relative border-l border-white/[0.07] first:border-l-0 ${
                  day.isToday ? "bg-blue-500/[0.025]" : ""
                }`}
              >
                {isDraggingThisDay ? (
                  <div
                    data-slot-selection="true"
                    style={{
                      top: `${(dragStartMin / 60) * hourHeightPx}px`,
                      height: `${((dragEndMin - dragStartMin) / 60) * hourHeightPx}px`,
                    }}
                    className="pointer-events-none absolute right-1 left-1 z-10 rounded border border-blue-400/70 bg-blue-500/20 px-1.5 py-0.5 text-[10px] font-medium text-blue-200"
                  >
                    {formatCompactTime(
                      gridSlotToIso(day.dateKey, dragStartMin, range.timeZone),
                      range.timeZone
                    )}
                  </div>
                ) : null}

                {items.map((item) => (
                  <EventCard
                    key={item.sliceKey}
                    event={item.event}
                    timeZone={range.timeZone}
                    variant="timed"
                    heightPx={item.heightPx}
                    continuesBefore={item.continuesBefore}
                    continuesAfter={item.continuesAfter}
                    isSelected={selectedEventKey === item.event.mergeKey}
                    isFocused={focusedEventKey === item.event.mergeKey}
                    onClick={interactionMode === "default" ? onSelectEvent : undefined}
                    onDoubleClick={
                      interactionMode === "default" ? onEventDoubleClick : undefined
                    }
                    onPointerDown={
                      interactionMode === "default" ? onEventPointerDown : undefined
                    }
                    style={{
                      top: `${item.topPx}px`,
                      height: `${item.heightPx}px`,
                      left: `calc(${item.leftPct}% + 2px)`,
                      width: `calc(${item.widthPct}% - 4px)`,
                    }}
                  />
                ))}

                {renderDayOverlay ? renderDayOverlay(day, hourHeightPx) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
