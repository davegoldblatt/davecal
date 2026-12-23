"use client";

import React, { useEffect, useMemo, useState } from "react";
import type {
  AccountRecord,
  CalendarViewMode,
  MergedCalendarEvent,
  TimeSlotRange,
} from "../../types/calendar";
import {
  type CalendarDayColumn,
  DEFAULT_HOUR_HEIGHT_PX,
  type DateHorizonRange,
  type EventDragBaseline,
  type EventDragDropPayload,
  type EventDragStartCheckResult,
  buildDateRange,
  getDefaultTimeZone,
} from "../../client/layout";
import { MonthGrid } from "./MonthGrid";
import { type ScrollCurrentTimeRequest, TimeGrid } from "./TimeGrid";

export interface CalendarGridProps {
  viewMode: CalendarViewMode;
  anchorDate: Date | string;
  events: readonly MergedCalendarEvent[];
  accounts?: readonly AccountRecord[];
  nDays?: number;
  weekStartsOn?: 0 | 1;
  timeZone?: string;
  todayKey?: string;
  nowIso?: string;
  hourHeightPx?: number;
  secondaryTimeZones?: readonly string[];
  timezoneGutterSlot?: React.ReactNode;
  timezoneGutterHeaderSlot?: React.ReactNode;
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
  onDayOverflowClick?: (dateKey: string, events: readonly MergedCalendarEvent[]) => void;
  interactionMode?: "default" | "slots" | "disabled";
  slotStepMinutes?: number;
  defaultSlotDurationMinutes?: number;
  allDayExpanded?: boolean;
  onToggleAllDayExpanded?: (expanded: boolean) => void;
  renderDayOverlay?: (day: CalendarDayColumn, hourHeightPx: number) => React.ReactNode;
  scrollToHour?: number;
  scrollCurrentTimeRequest?: ScrollCurrentTimeRequest;
  maxMonthEventsPerCell?: number;
  className?: string;
  range?: DateHorizonRange;
  onRangeChange?: (range: DateHorizonRange) => void;
}

/**
 * Unified calendar grid orchestrating Day, N-Day (2-7), Week, and Month views across merged Google accounts.
 */
export function CalendarGrid({
  viewMode,
  anchorDate,
  events,
  nDays = 4,
  weekStartsOn = 0,
  timeZone,
  todayKey,
  nowIso,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  secondaryTimeZones,
  timezoneGutterSlot,
  timezoneGutterHeaderSlot,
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
  onDayOverflowClick,
  interactionMode = "default",
  slotStepMinutes = 15,
  defaultSlotDurationMinutes = 30,
  allDayExpanded,
  onToggleAllDayExpanded,
  renderDayOverlay,
  scrollToHour,
  scrollCurrentTimeRequest,
  maxMonthEventsPerCell = 4,
  className = "",
  range: externalRange,
  onRangeChange,
}: CalendarGridProps) {
  // Keep initial SSR + first client hydration deterministic in UTC unless caller passes timeZone explicitly.
  const [hydratedTimeZone, setHydratedTimeZone] = useState<string>("UTC");
  useEffect(() => {
    if (!timeZone && !externalRange) {
      setHydratedTimeZone(getDefaultTimeZone());
    }
  }, [externalRange, timeZone]);

  const effectiveTimeZone = timeZone ?? externalRange?.timeZone ?? hydratedTimeZone;

  const range = useMemo(
    () =>
      externalRange ??
      buildDateRange({
        mode: viewMode,
        anchorDate,
        nDays,
        weekStartsOn,
        timeZone: effectiveTimeZone,
        todayKey,
      }),
    [anchorDate, effectiveTimeZone, externalRange, nDays, todayKey, viewMode, weekStartsOn]
  );

  useEffect(() => {
    onRangeChange?.(range);
  }, [onRangeChange, range]);

  return (
    <section
      aria-label="Unified calendar grid"
      className={`flex h-full min-h-0 w-full flex-col overflow-hidden bg-[#0b0d12] ${className}`}
    >
      {viewMode === "month" ? (
        <MonthGrid
          range={range}
          events={events}
          selectedEventKey={selectedEventKey}
          focusedEventKey={focusedEventKey}
          onSelectEvent={onSelectEvent}
          onEventDoubleClick={onEventDoubleClick}
          onEventPointerDown={onEventPointerDown}
          canStartEventDrag={canStartEventDrag}
          onEventDragRejected={onEventDragRejected}
          onEventDragActiveChange={onEventDragActiveChange}
          onEventDrop={onEventDrop}
          registerCancelEventDrag={registerCancelEventDrag}
          onDayClick={onSlotClick}
          onDayOverflowClick={onDayOverflowClick}
          interactionMode={interactionMode}
          maxEventsPerCell={maxMonthEventsPerCell}
        />
      ) : (
        <TimeGrid
          range={range}
          events={events}
          hourHeightPx={hourHeightPx}
          secondaryTimeZones={secondaryTimeZones}
          timezoneGutterSlot={timezoneGutterSlot}
          timezoneGutterHeaderSlot={timezoneGutterHeaderSlot}
          nowIso={nowIso}
          selectedEventKey={selectedEventKey}
          focusedEventKey={focusedEventKey}
          onSelectEvent={onSelectEvent}
          onEventDoubleClick={onEventDoubleClick}
          onEventPointerDown={onEventPointerDown}
          canStartEventDrag={canStartEventDrag}
          onEventDragRejected={onEventDragRejected}
          onEventDragActiveChange={onEventDragActiveChange}
          onEventDrop={onEventDrop}
          registerCancelEventDrag={registerCancelEventDrag}
          onSlotClick={onSlotClick}
          onSlotRangeSelect={onSlotRangeSelect}
          interactionMode={interactionMode}
          slotStepMinutes={slotStepMinutes}
          defaultSlotDurationMinutes={defaultSlotDurationMinutes}
          allDayExpanded={allDayExpanded}
          onToggleAllDayExpanded={onToggleAllDayExpanded}
          renderDayOverlay={renderDayOverlay}
          scrollToHour={scrollToHour}
          scrollCurrentTimeRequest={scrollCurrentTimeRequest}
        />
      )}
    </section>
  );
}
