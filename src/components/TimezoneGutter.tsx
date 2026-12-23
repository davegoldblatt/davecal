"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  COMMON_TIMEZONES,
  DEFAULT_WORKING_HOURS,
  MAX_DISPLAY_TIMEZONES,
  type WorkingHourOverlapResult,
  type WorkingHoursConfig,
  addTimeZone,
  computeWorkingHourOverlap,
  formatDateKeyLabel,
  getTimeZoneOffsetMs,
  getTimezoneAbbreviation,
  isValidIanaTimeZone,
  normalizeTimeZones,
  removeTimeZone,
  toggleTimeZone,
  formatUtcOffsetLabel,
} from "../client/slots/timezones";
import { DEFAULT_HOUR_HEIGHT_PX } from "../client/layout";

export const GUTTER_SECONDARY_COL_WIDTH_PX = 48;
export const GUTTER_PRIMARY_COL_WIDTH_PX = 64;

export interface TimezoneGutterSharedProps {
  timeZones: readonly string[];
  referenceDateYmd: string;
  workingHours?: Partial<WorkingHoursConfig>;
  overlap?: WorkingHourOverlapResult;
}

export interface TimezoneGutterHeaderProps extends TimezoneGutterSharedProps {
  onChangeTimeZones?: (nextTimeZones: string[]) => void;
  pickerOpen?: boolean;
  onTogglePicker?: (open: boolean) => void;
  className?: string;
}

export interface TimezoneGutterBodyProps extends TimezoneGutterSharedProps {
  hourHeightPx?: number;
  className?: string;
}

export interface TimezoneGutterProps
  extends TimezoneGutterHeaderProps,
    TimezoneGutterBodyProps {
  showHeader?: boolean;
}

function formatOverlapBadge(overlap: WorkingHourOverlapResult): string {
  if (!overlap.hasFullOverlap) return "0h overlap";
  const hours = Math.floor(overlap.totalOverlapMinutes / 60);
  const mins = overlap.totalOverlapMinutes % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m overlap`;
  if (hours > 0) return `${hours}h overlap`;
  return `${mins}m overlap`;
}

function formatShortRefDate(dateKey: string): string {
  const full = formatDateKeyLabel(dateKey);
  const commaIdx = full.indexOf(", ");
  return commaIdx >= 0 ? full.slice(commaIdx + 2) : full;
}

function formatDeltaBadge(dayDelta: number): string {
  if (dayDelta > 0) return `+${dayDelta}`;
  return String(dayDelta);
}

export function TimezoneGutterHeader({
  timeZones: rawTimeZones,
  referenceDateYmd,
  workingHours,
  overlap: providedOverlap,
  onChangeTimeZones,
  pickerOpen: controlledPickerOpen,
  onTogglePicker,
  className = "",
}: TimezoneGutterHeaderProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [customZoneInput, setCustomZoneInput] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const isPickerOpen = controlledPickerOpen ?? uncontrolledOpen;
  const onTogglePickerRef = useRef(onTogglePicker);
  onTogglePickerRef.current = onTogglePicker;
  const setPickerOpen = useCallback(
    (next: boolean) => {
      if (controlledPickerOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onTogglePickerRef.current?.(next);
    },
    [controlledPickerOpen]
  );

  const overlap = useMemo(
    () =>
      providedOverlap ??
      computeWorkingHourOverlap(rawTimeZones, referenceDateYmd, workingHours),
    [providedOverlap, rawTimeZones, referenceDateYmd, workingHours]
  );

  const activeZones = overlap.timeZones;
  const primaryIndex = 0;
  const orderedForDisplay = useMemo(() => {
    // Secondary zones sit left of the primary zone, matching standard multi-TZ gutter layout.
    const secondaries = activeZones.slice(1).map((tz, i) => ({
      timeZone: tz,
      isPrimary: false,
      zoneIndex: i + 1,
    }));
    return [
      ...secondaries,
      { timeZone: activeZones[primaryIndex], isPrimary: true, zoneIndex: 0 },
    ];
  }, [activeZones]);

  useEffect(() => {
    if (!isPickerOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector(
          '[data-keyboard-modal="true"], [aria-modal="true"]:not([data-timezone-picker="true"])'
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      setPickerOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isPickerOpen, setPickerOpen]);

  const handleToggleZone = (tz: string) => {
    if (!onChangeTimeZones) return;
    onChangeTimeZones(toggleTimeZone(activeZones, tz));
  };

  const handleRemoveZone = (tz: string) => {
    if (!onChangeTimeZones) return;
    onChangeTimeZones(removeTimeZone(activeZones, tz));
  };

  const handleAddCustomZone = (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = customZoneInput.trim();
    if (!candidate) return;
    if (!isValidIanaTimeZone(candidate)) {
      setCustomError("Enter a valid IANA zone (e.g. Europe/Berlin)");
      return;
    }
    if (activeZones.length >= MAX_DISPLAY_TIMEZONES && !activeZones.includes(candidate)) {
      setCustomError(`Max ${MAX_DISPLAY_TIMEZONES} timezones active`);
      return;
    }
    setCustomError(null);
    onChangeTimeZones?.(addTimeZone(activeZones, candidate));
    setCustomZoneInput("");
  };

  const isAtCapacity = activeZones.length >= MAX_DISPLAY_TIMEZONES;
  const overlapText = formatOverlapBadge(overlap);

  return (
    <div
      data-timezone-gutter-header="true"
      className={`relative flex flex-col justify-end select-none ${className}`}
    >
      <div className="flex items-center justify-between gap-1 px-1.5 pt-1 pb-0.5 text-[9px] font-medium tracking-wide text-[var(--dc-dayhdr-muted)]">
        <span
          data-timezone-ref-date={referenceDateYmd}
          className="truncate text-[var(--dc-dayhdr-muted)]"
          title={`Offsets & overlap for ${referenceDateYmd}`}
        >
          {formatShortRefDate(referenceDateYmd)}
        </span>
        {activeZones.length > 1 ? (
          <span
            data-timezone-overlap-badge="true"
            className={`rounded px-1 py-0.5 text-[9px] font-semibold ${
              overlap.hasFullOverlap
                ? "border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] text-[var(--dc-slot-ink)]"
                : "border border-current/20 text-[var(--dc-dayhdr-muted)]"
            }`}
          >
            {overlapText}
          </span>
        ) : null}
        {onChangeTimeZones ? (
          <button
            type="button"
            data-timezone-picker-trigger="true"
            onClick={() => setPickerOpen(!isPickerOpen)}
            aria-expanded={isPickerOpen}
            aria-label="Configure secondary timezones"
            className="dc-focusable rounded border border-current/25 px-1 py-0.5 text-[9px] font-semibold text-[var(--dc-dayhdr-ink)] hover:opacity-100"
          >
            + TZ
          </button>
        ) : null}
      </div>

      <div className="flex items-end pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-dayhdr-muted)]">
        {orderedForDisplay.map(({ timeZone, isPrimary }) => {
          const dayEndInstantMs = Math.max(overlap.dayStartMs, overlap.dayEndMs - 1);
          const startAbbr = getTimezoneAbbreviation(timeZone, overlap.dayStartMs, "generic");
          const endAbbr = getTimezoneAbbreviation(timeZone, dayEndInstantMs, "generic");
          const abbr = startAbbr === endAbbr ? startAbbr : `${startAbbr}/${endAbbr}`;
          const startOffsetLabel = formatUtcOffsetLabel(
            getTimeZoneOffsetMs(overlap.dayStartMs, timeZone)
          );
          const endOffsetLabel = formatUtcOffsetLabel(
            getTimeZoneOffsetMs(dayEndInstantMs, timeZone)
          );
          const offsetLabel =
            startOffsetLabel === endOffsetLabel
              ? startOffsetLabel
              : `${startOffsetLabel} -> ${endOffsetLabel}`;
          const widthPx = isPrimary
            ? GUTTER_PRIMARY_COL_WIDTH_PX
            : GUTTER_SECONDARY_COL_WIDTH_PX;
          return (
            <div
              key={timeZone}
              style={{ width: `${widthPx}px` }}
              title={`${timeZone} (${offsetLabel})`}
              className={`group flex shrink-0 items-center justify-end gap-0.5 px-1 text-right ${
                isPrimary ? "text-[var(--dc-dayhdr-ink)]" : "text-[var(--dc-dayhdr-muted)]"
              }`}
            >
              <span className="truncate">{abbr}</span>
              {!isPrimary && onChangeTimeZones ? (
                <button
                  type="button"
                  onClick={() => handleRemoveZone(timeZone)}
                  aria-label={`Remove ${timeZone}`}
                  className="dc-focusable rounded px-0.5 text-[9px] text-[var(--dc-dayhdr-muted)] opacity-75 hover:text-[var(--dc-dayhdr-ink)] group-hover:opacity-100"
                >
                  ×
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {isPickerOpen && onChangeTimeZones ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Secondary timezones"
          data-timezone-picker="true"
          className="absolute top-full left-1 z-50 mt-1 w-64 rounded-lg border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-2.5 text-left text-xs text-[var(--dc-panel-ink)] shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[var(--dc-panel-ink)]">
              Timezones ({activeZones.length}/{MAX_DISPLAY_TIMEZONES})
            </span>
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              className="dc-focusable rounded px-1.5 py-0.5 text-[10px] text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
            >
              Esc
            </button>
          </div>

          <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
            {COMMON_TIMEZONES.map((option) => {
              const isPrimary = activeZones[0] === option.timeZone;
              const isSelected = activeZones.includes(option.timeZone);
              const disabled = isPrimary || (!isSelected && isAtCapacity);
              return (
                <button
                  key={option.timeZone}
                  type="button"
                  disabled={disabled}
                  onClick={() => handleToggleZone(option.timeZone)}
                  className={`dc-focusable flex w-full items-center justify-between rounded px-2 py-1 text-left text-[11px] transition ${
                    isSelected
                      ? "bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                      : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                  } ${disabled && !isSelected ? "cursor-not-allowed opacity-40" : ""}`}
                >
                  <span className="truncate">
                    <span className="font-semibold">{option.label}</span>{" "}
                    <span className="opacity-75">{option.region}</span>
                  </span>
                  <span className="ml-2 shrink-0 text-[10px] opacity-80">
                    {isPrimary ? "Primary" : isSelected ? "Active" : "+"}
                  </span>
                </button>
              );
            })}
          </div>

          <form onSubmit={handleAddCustomZone} className="mt-2 border-t border-[var(--dc-subtle-border)] pt-2">
            <div className="flex gap-1">
              <input
                type="text"
                value={customZoneInput}
                onChange={(e) => {
                  setCustomZoneInput(e.target.value);
                  if (customError) setCustomError(null);
                }}
                placeholder="IANA (e.g. Asia/Seoul)"
                aria-label="Custom IANA timezone"
                className="dc-themed-input min-w-0 flex-1 rounded border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2 py-1 text-[11px] text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={isAtCapacity}
                className="dc-focusable rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)] disabled:opacity-40"
              >
                Add
              </button>
            </div>
            {customError ? (
              <p className="mt-1 text-[10px] text-rose-500">{customError}</p>
            ) : null}
          </form>
        </div>
      ) : null}
    </div>
  );
}

export function TimezoneGutterBody({
  timeZones: rawTimeZones,
  referenceDateYmd,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  workingHours,
  overlap: providedOverlap,
  className = "",
}: TimezoneGutterBodyProps) {
  const overlap = useMemo(
    () =>
      providedOverlap ??
      computeWorkingHourOverlap(rawTimeZones, referenceDateYmd, workingHours),
    [providedOverlap, rawTimeZones, referenceDateYmd, workingHours]
  );

  const activeZones = overlap.timeZones;
  const totalHeightPx = 24 * hourHeightPx;
  const showOverlapHighlight = activeZones.length > 1;

  // Order columns with secondary zones on the left and primary zone nearest the calendar grid.
  const columnOrder = useMemo(() => {
    const secondaries = activeZones.slice(1).map((_, idx) => idx + 1);
    return [...secondaries, 0];
  }, [activeZones]);

  return (
    <div
      data-timezone-gutter="true"
      data-timezone-count={activeZones.length}
      data-has-overlap={overlap.hasFullOverlap ? "true" : "false"}
      className={`relative flex shrink-0 select-none bg-[var(--dc-gutter-bg)] ${className}`}
      style={{ height: `${totalHeightPx}px` }}
    >
      {columnOrder.map((zoneIndex) => {
        const isPrimary = zoneIndex === 0;
        const tz = activeZones[zoneIndex];
        const widthPx = isPrimary
          ? GUTTER_PRIMARY_COL_WIDTH_PX
          : GUTTER_SECONDARY_COL_WIDTH_PX;

        return (
          <div
            key={tz}
            data-timezone-col={tz}
            style={{ width: `${widthPx}px` }}
            className={`relative shrink-0 ${
              isPrimary ? "" : "border-r border-[var(--dc-gutter-border)]"
            }`}
          >
            {overlap.hourlyRows.map((row) => {
              const cell = row.zones[zoneIndex];
              if (!cell) return null;
              const rowTopPx = row.rowIndex * hourHeightPx;

              return (
                <React.Fragment key={row.rowIndex}>
                  {cell.workingFractions.map((frac, fIdx) => (
                    <div
                      key={`${row.rowIndex}-wk-${fIdx}`}
                      style={{
                        top: `${rowTopPx + frac.start * hourHeightPx}px`,
                        height: `${Math.max(1, (frac.end - frac.start) * hourHeightPx)}px`,
                      }}
                      className={`pointer-events-none absolute inset-x-0 ${
                        isPrimary ? "bg-current/[0.025]" : "bg-current/[0.045]"
                      }`}
                    />
                  ))}

                  {cell.localLabel ? (
                    <div
                      style={{ top: row.rowIndex === 0 ? "4px" : `${rowTopPx}px` }}
                      className={`pointer-events-none absolute right-1.5 flex items-baseline gap-0.5 font-mono text-[10px] leading-none ${
                        row.rowIndex === 0 ? "" : "-translate-y-1/2"
                      } ${
                        cell.isWorkingHour
                          ? "font-medium text-[var(--dc-gutter-ink)]"
                          : "text-[var(--dc-gutter-muted)]"
                      }`}
                    >
                      <span>{cell.localLabel}</span>
                      {!isPrimary && cell.dayDelta !== 0 ? (
                        <sup className="text-[8px] font-sans text-[var(--dc-gutter-muted)]">
                          {formatDeltaBadge(cell.dayDelta)}
                        </sup>
                      ) : null}
                    </div>
                  ) : null}
                </React.Fragment>
              );
            })}
          </div>
        );
      })}

      {/* Exact overlapping 9am-6pm working-hours band rendered at proportional minute precision */}
      {showOverlapHighlight ? (
        <div
          aria-hidden="true"
          data-timezone-overlap-strip="true"
          className="pointer-events-none absolute top-0 right-0 bottom-0 w-1.5"
        >
          {overlap.hourlyRows.map((row) =>
            row.overlapFractions.map((frac, fIdx) => (
              <div
                key={`ov-${row.rowIndex}-${fIdx}`}
                data-overlap-row={row.rowIndex}
                style={{
                  top: `${(row.rowIndex + frac.start) * hourHeightPx}px`,
                  height: `${Math.max(2, (frac.end - frac.start) * hourHeightPx)}px`,
                }}
                className="absolute right-0 left-0 bg-[var(--dc-slot-border)] opacity-85"
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Standalone composite multi-timezone left gutter (sticky header + 24h ruler + working-hour overlap).
 * When integrating into `TimeGrid`, use `TimezoneGutterHeader` and `TimezoneGutterBody`
 * in `timezoneGutterHeaderSlot` and `timezoneGutterSlot`.
 */
export function TimezoneGutter({
  timeZones,
  referenceDateYmd,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  workingHours = DEFAULT_WORKING_HOURS,
  onChangeTimeZones,
  pickerOpen,
  onTogglePicker,
  showHeader = true,
  className = "",
}: TimezoneGutterProps) {
  const normalizedZones = useMemo(() => normalizeTimeZones(timeZones), [timeZones]);
  const overlap = useMemo(
    () => computeWorkingHourOverlap(normalizedZones, referenceDateYmd, workingHours),
    [normalizedZones, referenceDateYmd, workingHours]
  );

  return (
    <aside
      data-timezone-gutter-root="true"
      className={`flex shrink-0 flex-col border-r border-[var(--dc-gutter-border)] bg-[var(--dc-gutter-bg)] ${className}`}
    >
      {showHeader ? (
        <div className="sticky top-0 z-30 border-b border-[var(--dc-gutter-border)] bg-[var(--dc-dayhdr-bg)] backdrop-blur-sm">
          <TimezoneGutterHeader
            timeZones={normalizedZones}
            referenceDateYmd={referenceDateYmd}
            workingHours={workingHours}
            overlap={overlap}
            onChangeTimeZones={onChangeTimeZones}
            pickerOpen={pickerOpen}
            onTogglePicker={onTogglePicker}
          />
        </div>
      ) : null}
      <TimezoneGutterBody
        timeZones={normalizedZones}
        referenceDateYmd={referenceDateYmd}
        hourHeightPx={hourHeightPx}
        workingHours={workingHours}
        overlap={overlap}
      />
    </aside>
  );
}

export default TimezoneGutter;
