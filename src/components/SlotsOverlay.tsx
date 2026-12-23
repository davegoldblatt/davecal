"use client";

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { MergedCalendarEvent, TimeSlotRange } from "../types/calendar";
import {
  type ClipboardCopyStatus,
  type DragSelectionPreview,
  type SlotsSelectionState,
  type TrimSlotsOptions,
  buildRangesFromDrag,
  copySlotsText,
  createInitialSlotsState,
  extractBusyIntervals,
  formatSlots,
  getDerivedClipboardStatus,
  getDragPreviewRawRanges,
  mergeSlotRanges,
  resolveSlotsEscapeAction,
  slotsReducer,
  snapGridMinutes,
  subtractSlotRange,
  subtractSlotRanges,
  trimSlotsAgainstBusyIntervals,
} from "../client/slots/formatSlots";

import {
  getTimeZoneOffsetMs,
  getTimezoneAbbreviation,
  getZonedDayBoundsMs,
  getZonedParts,
  normalizeTimeZones,
} from "../client/slots/timezones";
import { DEFAULT_HOUR_HEIGHT_PX } from "../client/layout";

const EMPTY_EVENTS: readonly MergedCalendarEvent[] = [];
const EMPTY_DAYS: readonly string[] = [];
const NOOP = () => {};

export interface UseSlotsSessionOptions extends TrimSlotsOptions {
  active: boolean;
  days: readonly string[];
  primaryTimeZone: string;
  displayTimeZones?: readonly string[];
  events: readonly MergedCalendarEvent[];
  snapMinutes?: number;
  bulletPrefix?: string;
  defaultFallBackOccurrence?: "earlier" | "later";
  onExit: () => void;
  onSlotsChange?: (slots: TimeSlotRange[], formattedText: string) => void;
  onCopy?: (formattedText: string, ok: boolean) => void;
  copyToClipboard?: (text: string) => Promise<void>;
}

export interface SlotsSession {
  active: boolean;
  days: readonly string[];
  primaryTimeZone: string;
  displayTimeZones: string[];
  events: readonly MergedCalendarEvent[];
  snapMinutes: number;
  fallBackOccurrence: "earlier" | "later";
  setFallBackOccurrence: (occ: "earlier" | "later") => void;
  hasFallBackDay: boolean;
  state: SlotsSelectionState;
  effectiveSlots: TimeSlotRange[];
  previewSlots: TimeSlotRange[];
  formattedText: string;
  clipboardStatus: ClipboardCopyStatus;
  beginPointerDrag: (
    pointerId: number,
    columnIndex: number,
    minutes: number,
    disambiguate?: "earlier" | "later"
  ) => void;
  updatePointerDrag: (pointerId: number, columnIndex: number, minutes: number) => void;
  finishPointerDrag: (pointerId: number, columnIndex: number, minutes: number) => void;
  cancelPointerDrag: (pointerId?: number) => void;
  addRanges: (ranges: readonly TimeSlotRange[]) => void;
  removeSlot: (range: TimeSlotRange) => void;
  clearSlots: () => void;
  copyNow: () => Promise<boolean>;
  exit: () => void;
  hasActiveDrag: () => boolean;
}

export interface SlotsDayColumnOverlayProps {
  session: SlotsSession;
  dateKey: string;
  hourHeightPx?: number;
  className?: string;
}

export interface SlotsOverlayProps extends Partial<UseSlotsSessionOptions> {
  session?: SlotsSession;
  mode?: "full" | "hud-only";
  hourHeightPx?: number;
  onToggleTimeZone?: (timeZone: string) => void;
  className?: string;
}

function formatSliceTime(epochMs: number, timeZone: string): string {
  const parts = getZonedParts(epochMs, timeZone);
  const period = parts.hour >= 12 ? "p" : "a";
  const h12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  return `${h12}:${String(parts.minute).padStart(2, "0")}${period}`;
}

interface DaySliceGeometry {
  range: TimeSlotRange;
  topPx: number;
  heightPx: number;
  label: string;
}

function computeDaySlices(
  slots: readonly TimeSlotRange[],
  dateKey: string,
  timeZone: string,
  hourHeightPx: number
): DaySliceGeometry[] {
  const { dayStartMs, dayEndMs } = getZonedDayBoundsMs(dateKey, timeZone);
  const slices: DaySliceGeometry[] = [];

  for (const slot of slots) {
    const startMs = Date.parse(slot.startIso);
    const endMs = Date.parse(slot.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

    const clippedStart = Math.max(startMs, dayStartMs);
    const clippedEnd = Math.min(endMs, dayEndMs);
    if (clippedEnd <= clippedStart) continue;

    const startParts = getZonedParts(clippedStart, timeZone);
    const startMin = startParts.hour * 60 + startParts.minute;
    const elapsedMin = Math.round((clippedEnd - clippedStart) / 60_000);
    const endMin =
      clippedEnd >= dayEndMs
        ? 1440
        : (() => {
            const p = getZonedParts(clippedEnd, timeZone);
            return p.hour * 60 + p.minute;
          })();
    const startOffset = getTimeZoneOffsetMs(clippedStart, timeZone);
    const endOffset = getTimeZoneOffsetMs(clippedEnd, timeZone);
    const rawSpanMin =
      endMin > startMin && startOffset === endOffset ? endMin - startMin : elapsedMin;
    const visualDurationMin = Math.max(15, Math.min(1440 - startMin, rawSpanMin));
    const label =
      startOffset !== endOffset
        ? `${formatSliceTime(clippedStart, timeZone)} ${getTimezoneAbbreviation(
            timeZone,
            clippedStart,
            "instant"
          )} – ${formatSliceTime(clippedEnd, timeZone)} ${getTimezoneAbbreviation(
            timeZone,
            clippedEnd,
            "instant"
          )}`
        : `${formatSliceTime(clippedStart, timeZone)} – ${formatSliceTime(clippedEnd, timeZone)}`;

    slices.push({
      range: slot,
      topPx: (startMin / 60) * hourHeightPx,
      heightPx: Math.max(14, (visualDurationMin / 60) * hourHeightPx),
      label,
    });
  }
  return slices;
}

function hasUserTextSelection(): boolean {
  if (typeof window === "undefined") return false;
  const activeEl = document.activeElement;
  if (
    activeEl instanceof HTMLTextAreaElement ||
    activeEl instanceof HTMLInputElement
  ) {
    const start = activeEl.selectionStart ?? 0;
    const end = activeEl.selectionEnd ?? 0;
    if (end > start) return true;
  }
  const sel = window.getSelection();
  return Boolean(sel && sel.toString().length > 0);
}

export function useSlotsSession({
  active,
  days,
  primaryTimeZone,
  displayTimeZones,
  events,
  snapMinutes = 15,
  minSlotMinutes = 15,
  includeAllDayBusy = false,
  includeTentativeBusy = true,
  includeMutedBusy = true,
  bulletPrefix = "",
  defaultFallBackOccurrence = "earlier",
  onExit,
  onSlotsChange,
  onCopy,
  copyToClipboard,
}: UseSlotsSessionOptions): SlotsSession {
  const [state, dispatch] = useReducer(
    slotsReducer,
    active,
    (initial) => createInitialSlotsState(initial)
  );
  const [fallBackOccurrence, setFallBackOccurrence] = useState<"earlier" | "later">(
    defaultFallBackOccurrence
  );

  const activeDragRef = useRef<DragSelectionPreview | null>(null);
  const committedRangesRef = useRef<TimeSlotRange[]>(state.committedRanges);
  committedRangesRef.current = state.committedRanges;
  const latestFormattedTextRef = useRef<string>("");
  const lastNotifiedKeyRef = useRef<string | null>(null);

  const normalizedZones = useMemo(
    () => normalizeTimeZones(displayTimeZones ?? [primaryTimeZone], primaryTimeZone),
    [displayTimeZones, primaryTimeZone]
  );

  const hasFallBackDay = useMemo(
    () =>
      days.some((d) => {
        try {
          return getZonedDayBoundsMs(d, primaryTimeZone).dayDurationMinutes > 1440;
        } catch {
          return false;
        }
      }),
    [days, primaryTimeZone]
  );

  const trimOptions: TrimSlotsOptions = useMemo(
    () => ({
      minSlotMinutes,
      includeAllDayBusy,
      includeTentativeBusy,
      includeMutedBusy,
    }),
    [minSlotMinutes, includeAllDayBusy, includeTentativeBusy, includeMutedBusy]
  );

  useEffect(() => {
    if (active) {
      dispatch({ type: "enter" });
    } else {
      activeDragRef.current = null;
      lastNotifiedKeyRef.current = null;
      dispatch({ type: "exit" });
    }
  }, [active]);

  const busyIntervals = useMemo(
    () => (active ? extractBusyIntervals(events, trimOptions) : []),
    [active, events, trimOptions]
  );

  const effectiveSlots = useMemo(
    () =>
      active
        ? trimSlotsAgainstBusyIntervals(state.committedRanges, busyIntervals, trimOptions)
        : [],
    [active, state.committedRanges, busyIntervals, trimOptions]
  );

  const previewSlots = useMemo(() => {
    if (!active || !state.activeDrag) return [];
    const rawPreview = getDragPreviewRawRanges(
      state.activeDrag,
      days,
      primaryTimeZone,
      snapMinutes
    );
    if (rawPreview.length === 0) return [];
    const combinedTrimmed = trimSlotsAgainstBusyIntervals(
      [...state.committedRanges, ...rawPreview],
      busyIntervals,
      trimOptions
    );
    return subtractSlotRanges(combinedTrimmed, effectiveSlots);
  }, [
    active,
    state.activeDrag,
    state.committedRanges,
    days,
    primaryTimeZone,
    snapMinutes,
    busyIntervals,
    trimOptions,
    effectiveSlots,
  ]);

  const formattedText = useMemo(
    () =>
      formatSlots(effectiveSlots, {
        timeZones: normalizedZones,
        bulletPrefix,
      }),
    [effectiveSlots, normalizedZones, bulletPrefix]
  );

  const clipboardStatus = useMemo(
    () => getDerivedClipboardStatus(state, formattedText),
    [state, formattedText]
  );

  latestFormattedTextRef.current = formattedText;

  useEffect(() => {
    if (!active) return;
    const key = `${formattedText}::${effectiveSlots.map((s) => `${s.startIso}-${s.endIso}`).join(",")}`;
    if (lastNotifiedKeyRef.current === key) return;
    lastNotifiedKeyRef.current = key;
    onSlotsChange?.(effectiveSlots, formattedText);
  }, [active, effectiveSlots, formattedText, onSlotsChange]);

  const performCopy = useCallback(
    async (textToCopy: string): Promise<boolean> => {
      const result = await copySlotsText(textToCopy, copyToClipboard);
      if (!result.attempted) return false;
      dispatch({
        type: "clipboard-result",
        submittedText: textToCopy,
        currentText: latestFormattedTextRef.current,
        ok: result.ok,
      });
      onCopy?.(textToCopy, result.ok);
      return result.ok;
    },
    [copyToClipboard, onCopy]
  );

  const beginPointerDrag = useCallback(
    (
      pointerId: number,
      columnIndex: number,
      minutes: number,
      disambiguate: "earlier" | "later" = fallBackOccurrence
    ) => {
      // Keep the first active pointer in sole control until release, cancel, or Escape.
      if (!active || activeDragRef.current !== null) return;
      const preview: DragSelectionPreview = {
        pointerId,
        anchorColumnIndex: columnIndex,
        currentColumnIndex: columnIndex,
        anchorMinutes: minutes,
        currentMinutes: minutes,
        disambiguate,
      };
      activeDragRef.current = preview;
      dispatch({
        type: "start-drag",
        pointerId,
        columnIndex,
        minutes,
        disambiguate,
      });
    },
    [active, fallBackOccurrence]
  );

  const updatePointerDrag = useCallback(
    (pointerId: number, columnIndex: number, minutes: number) => {
      const current = activeDragRef.current;
      if (!current || current.pointerId !== pointerId) return;
      if (current.currentColumnIndex === columnIndex && current.currentMinutes === minutes) {
        return;
      }
      activeDragRef.current = {
        ...current,
        currentColumnIndex: columnIndex,
        currentMinutes: minutes,
      };
      dispatch({ type: "update-drag", columnIndex, minutes });
    },
    []
  );

  const finishPointerDrag = useCallback(
    (pointerId: number, columnIndex: number, minutes: number) => {
      const current = activeDragRef.current;
      if (!current || current.pointerId !== pointerId) return;
      activeDragRef.current = null;

      const dragRanges = buildRangesFromDrag({
        days,
        anchorColumnIndex: current.anchorColumnIndex,
        currentColumnIndex: columnIndex,
        anchorMinutes: current.anchorMinutes,
        currentMinutes: minutes,
        timeZone: primaryTimeZone,
        snapMinutes,
        disambiguate: current.disambiguate,
      });

      dispatch({
        type: "commit-drag",
        days,
        timeZone: primaryTimeZone,
        columnIndex,
        minutes,
        snapMinutes,
      });

      if (dragRanges.length === 0) return;

      const nextCommitted = mergeSlotRanges([...committedRangesRef.current, ...dragRanges]);
      committedRangesRef.current = nextCommitted;
      const nextEffective = trimSlotsAgainstBusyIntervals(
        nextCommitted,
        busyIntervals,
        trimOptions
      );
      const nextText = formatSlots(nextEffective, {
        timeZones: normalizedZones,
        bulletPrefix,
      });
      latestFormattedTextRef.current = nextText;

      if (nextText) {
        // Trigger clipboard write synchronously from pointerup to preserve browser user activation.
        void performCopy(nextText);
      }
    },
    [
      days,
      primaryTimeZone,
      snapMinutes,
      busyIntervals,
      trimOptions,
      normalizedZones,
      bulletPrefix,
      performCopy,
    ]
  );

  const cancelPointerDrag = useCallback((pointerId?: number) => {
    const current = activeDragRef.current;
    if (!current) return;
    if (pointerId !== undefined && current.pointerId !== pointerId) return;
    activeDragRef.current = null;
    dispatch({ type: "cancel-drag" });
  }, []);

  const addRanges = useCallback((ranges: readonly TimeSlotRange[]) => {
    committedRangesRef.current = mergeSlotRanges([...committedRangesRef.current, ...ranges]);
    dispatch({ type: "add-ranges", ranges });
  }, []);

  const removeSlot = useCallback((range: TimeSlotRange) => {
    committedRangesRef.current = subtractSlotRange(committedRangesRef.current, range);
    dispatch({ type: "remove-effective-slot", range });
  }, []);

  const clearSlots = useCallback(() => {
    activeDragRef.current = null;
    committedRangesRef.current = [];
    latestFormattedTextRef.current = "";
    dispatch({ type: "clear-slots" });
  }, []);

  const copyNow = useCallback(async () => {
    return performCopy(latestFormattedTextRef.current);
  }, [performCopy]);

  const exit = useCallback(() => {
    activeDragRef.current = null;
    committedRangesRef.current = [];
    latestFormattedTextRef.current = "";
    dispatch({ type: "exit" });
    onExit();
  }, [onExit]);

  useEffect(() => {
    if (!active) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const hasBlockingDialog =
        typeof document !== "undefined" &&
        Boolean(
          document.querySelector(
            '[data-timezone-picker="true"], [data-keyboard-modal="true"], [aria-modal="true"]'
          )
        );

      if (e.key === "Escape") {
        const action = resolveSlotsEscapeAction({
          pickerOpen: hasBlockingDialog,
          hasActiveDrag: activeDragRef.current !== null,
          isSlotsActive: true,
        });
        if (action === "close-picker") {
          return;
        }
        if (action === "cancel-drag") {
          e.preventDefault();
          e.stopImmediatePropagation();
          cancelPointerDrag();
          return;
        }
        if (action === "exit-slots") {
          e.preventDefault();
          e.stopImmediatePropagation();
          exit();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
        if (hasBlockingDialog || hasUserTextSelection()) return;
        const text = latestFormattedTextRef.current;
        if (!text) return;
        e.preventDefault();
        void performCopy(text);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [active, cancelPointerDrag, exit, performCopy]);

  return {
    active,
    days,
    primaryTimeZone,
    displayTimeZones: normalizedZones,
    events,
    snapMinutes,
    fallBackOccurrence,
    setFallBackOccurrence,
    hasFallBackDay,
    state,
    effectiveSlots,
    previewSlots,
    formattedText,
    clipboardStatus,
    beginPointerDrag,
    updatePointerDrag,
    finishPointerDrag,
    cancelPointerDrag,
    addRanges,
    removeSlot,
    clearSlots,
    copyNow,
    exit,
    hasActiveDrag: () => activeDragRef.current !== null,
  };
}

function resolvePointerGridCoords(
  clientX: number,
  clientY: number,
  gridLeft: number,
  gridTop: number,
  gridWidth: number,
  dayCount: number,
  hourHeightPx: number,
  snapMinutes: number
): { columnIndex: number; minutes: number } {
  const safeWidth = Math.max(1, gridWidth);
  const rawCol = Math.floor(((clientX - gridLeft) / safeWidth) * dayCount);
  const columnIndex = Math.max(0, Math.min(dayCount - 1, rawCol));
  const rawMinutes = ((clientY - gridTop) / Math.max(1, hourHeightPx)) * 60;
  const minutes = snapGridMinutes(rawMinutes, snapMinutes);
  return { columnIndex, minutes };
}

function createSlotsPointerHandlers(
  session: SlotsSession,
  hourHeightPx: number,
  getGridBounds: (el: HTMLDivElement) => { gridLeft: number; gridTop: number; gridWidth: number }
) {
  const resolveEvent = (e: React.PointerEvent<HTMLDivElement>) => {
    const { gridLeft, gridTop, gridWidth } = getGridBounds(e.currentTarget);
    return resolvePointerGridCoords(
      e.clientX,
      e.clientY,
      gridLeft,
      gridTop,
      gridWidth,
      session.days.length,
      hourHeightPx,
      session.snapMinutes
    );
  };

  return {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || session.hasActiveDrag()) return;
      if ((e.target as HTMLElement).closest('[data-slot-remove="true"]')) return;
      e.preventDefault();
      e.stopPropagation();

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture may be unavailable in headless or test environments.
      }
      const { columnIndex, minutes } = resolveEvent(e);
      session.beginPointerDrag(e.pointerId, columnIndex, minutes, session.fallBackOccurrence);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!session.hasActiveDrag()) return;
      const { columnIndex, minutes } = resolveEvent(e);
      session.updatePointerDrag(e.pointerId, columnIndex, minutes);
    },
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!session.hasActiveDrag()) return;
      const { columnIndex, minutes } = resolveEvent(e);
      session.finishPointerDrag(e.pointerId, columnIndex, minutes);
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors after pointer ends.
      }
    },
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => {
      session.cancelPointerDrag(e.pointerId);
    },
    onLostPointerCapture: (e: React.PointerEvent<HTMLDivElement>) => {
      session.cancelPointerDrag(e.pointerId);
    },
  };
}

function SlotsColumnSlices({
  session,
  dateKey,
  hourHeightPx,
}: {
  session: SlotsSession;
  dateKey: string;
  hourHeightPx: number;
}) {
  const committedSlices = useMemo(
    () =>
      computeDaySlices(
        session.effectiveSlots,
        dateKey,
        session.primaryTimeZone,
        hourHeightPx
      ),
    [session.effectiveSlots, dateKey, session.primaryTimeZone, hourHeightPx]
  );

  const previewSlices = useMemo(
    () =>
      computeDaySlices(
        session.previewSlots,
        dateKey,
        session.primaryTimeZone,
        hourHeightPx
      ),
    [session.previewSlots, dateKey, session.primaryTimeZone, hourHeightPx]
  );

  return (
    <>
      {committedSlices.map((slice) => (
        <div
          key={`${slice.range.startIso}-${slice.range.endIso}`}
          data-slots-pocket="true"
          style={{ top: `${slice.topPx}px`, height: `${slice.heightPx}px` }}
          className="group absolute right-1 left-1 flex items-start justify-between gap-1 overflow-hidden rounded-[var(--dc-card-radius)] border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--dc-slot-ink)] shadow-sm"
        >
          <span className="truncate leading-tight">{slice.label}</span>
          <button
            type="button"
            data-slot-remove="true"
            aria-label={`Remove slot ${slice.label}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              session.removeSlot(slice.range);
            }}
            className="dc-focusable shrink-0 rounded px-1 text-[10px] leading-tight text-[var(--dc-slot-ink)] opacity-80 hover:bg-black/15 hover:opacity-100"
          >
            ×
          </button>
        </div>
      ))}

      {previewSlices.map((slice) => (
        <div
          key={`preview-${slice.range.startIso}-${slice.range.endIso}`}
          data-slots-preview="true"
          style={{ top: `${slice.topPx}px`, height: `${slice.heightPx}px` }}
          className="pointer-events-none absolute right-1 left-1 rounded-[var(--dc-card-radius)] border border-dashed border-[var(--dc-slot-preview-border)] bg-[var(--dc-slot-preview-fill)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--dc-slot-preview-ink)]"
        >
          <span className="truncate leading-tight">{slice.label}</span>
        </div>
      ))}
    </>
  );
}

/**
 * Per-day-column overlay mounted inside `TimeGrid.renderDayOverlay(day, hourHeightPx)`.
 * Shares one `SlotsSession` across all visible columns, supporting cross-day dragging and live conflict trimming.
 */
export function SlotsDayColumnOverlay({
  session,
  dateKey,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  className = "",
}: SlotsDayColumnOverlayProps) {
  const colIndex = session.days.indexOf(dateKey);
  if (!session.active || colIndex < 0) return null;

  const handlers = createSlotsPointerHandlers(session, hourHeightPx, (el) => {
    const rect = el.getBoundingClientRect();
    return {
      gridLeft: rect.left - colIndex * rect.width,
      gridTop: rect.top,
      gridWidth: rect.width * session.days.length,
    };
  });

  return (
    <div
      data-slots-column={dateKey}
      {...handlers}
      className={`absolute inset-0 z-20 cursor-crosshair touch-none ${className}`}
    >
      <SlotsColumnSlices session={session} dateKey={dateKey} hourHeightPx={hourHeightPx} />
    </div>
  );
}

function SlotsGridColumnsOverlay({
  session,
  hourHeightPx,
}: {
  session: SlotsSession;
  hourHeightPx: number;
}) {
  if (!session.active || session.days.length === 0) return null;

  const handlers = createSlotsPointerHandlers(session, hourHeightPx, (el) => {
    const rect = el.getBoundingClientRect();
    return { gridLeft: rect.left, gridTop: rect.top, gridWidth: rect.width };
  });

  return (
    <div
      data-slots-grid-overlay="true"
      {...handlers}
      style={{
        height: `${24 * hourHeightPx}px`,
        gridTemplateColumns: `repeat(${session.days.length}, minmax(0, 1fr))`,
      }}
      className="absolute inset-x-0 top-0 z-20 grid cursor-crosshair touch-none"
    >
      {session.days.map((dateKey) => (
        <div key={dateKey} data-slots-column={dateKey} className="relative h-full">
          <SlotsColumnSlices session={session} dateKey={dateKey} hourHeightPx={hourHeightPx} />
        </div>
      ))}
    </div>
  );
}

/**
 * Plain-text Slots HUD & optional full-grid overlay (`a`).
 * Use `mode="hud-only"` when pairing with `SlotsDayColumnOverlay` inside `TimeGrid.renderDayOverlay`.
 */
export function SlotsOverlay({
  session: externalSession,
  mode = "full",
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  onToggleTimeZone,
  className = "",
  active = false,
  days = EMPTY_DAYS,
  primaryTimeZone = "UTC",
  displayTimeZones,
  events = EMPTY_EVENTS,
  snapMinutes = 15,
  minSlotMinutes = 15,
  includeAllDayBusy = false,
  includeTentativeBusy = true,
  includeMutedBusy = true,
  bulletPrefix = "",
  defaultFallBackOccurrence = "earlier",
  onExit = NOOP,
  onSlotsChange,
  onCopy,
  copyToClipboard,
}: SlotsOverlayProps) {
  const internalSession = useSlotsSession({
    active: externalSession ? false : active,
    days,
    primaryTimeZone,
    displayTimeZones,
    events,
    snapMinutes,
    minSlotMinutes,
    includeAllDayBusy,
    includeTentativeBusy,
    includeMutedBusy,
    bulletPrefix,
    defaultFallBackOccurrence,
    onExit,
    onSlotsChange,
    onCopy,
    copyToClipboard,
  });

  const session = externalSession ?? internalSession;
  if (!session.active) return null;

  const refInstantMs = session.effectiveSlots[0]
    ? Date.parse(session.effectiveSlots[0].startIso)
    : Date.now();
  const hasSlots = session.effectiveSlots.length > 0 && session.formattedText.length > 0;
  const lineCount = hasSlots ? session.formattedText.split("\n").length : 2;

  const statusLabel =
    session.clipboardStatus === "copied"
      ? "Copied to clipboard"
      : session.clipboardStatus === "failed"
        ? "Clipboard blocked — select text below"
        : hasSlots
          ? "Ready to copy"
          : "Drag across open times";

  return (
    <>
      {mode === "full" ? (
        <SlotsGridColumnsOverlay session={session} hourHeightPx={hourHeightPx} />
      ) : null}

      <div
        role="region"
        aria-label="Slots plain-text availability"
        data-slots-hud="true"
        className={`fixed bottom-4 left-1/2 z-50 w-[min(92vw,36rem)] -translate-x-1/2 rounded-xl border border-[var(--dc-slot-hud-border)] bg-[var(--dc-slot-hud-bg)] p-3 text-[var(--dc-slot-hud-ink)] shadow-2xl backdrop-blur-md ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="rounded bg-[var(--dc-slot-hud-accent-bg)] px-2 py-0.5 text-[11px] font-semibold tracking-wide text-[var(--dc-slot-hud-accent-ink)]">
              Slots
            </span>
            <span className="text-xs text-[var(--dc-slot-hud-ink)]">
              {session.effectiveSlots.length}{" "}
              {session.effectiveSlots.length === 1 ? "pocket" : "pockets"}
            </span>
            <span
              data-slots-clipboard-status={session.clipboardStatus}
              className={`text-[11px] ${
                session.clipboardStatus === "copied"
                  ? "text-emerald-300"
                  : session.clipboardStatus === "failed"
                    ? "text-amber-300"
                    : "text-[var(--dc-slot-hud-muted)]"
              }`}
            >
              · {statusLabel}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {session.hasFallBackDay ? (
              <button
                type="button"
                data-slots-fallback-toggle="true"
                onClick={() =>
                  session.setFallBackOccurrence(
                    session.fallBackOccurrence === "earlier" ? "later" : "earlier"
                  )
                }
                title="Choose whether dragging the repeated DST 1am hour picks the 1st or 2nd occurrence"
                className="rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 hover:bg-amber-500/25"
              >
                {session.fallBackOccurrence === "earlier" ? "1st 1am" : "2nd 1am"}
              </button>
            ) : null}
            {session.displayTimeZones.map((tz, idx) => {
              const abbr = getTimezoneAbbreviation(tz, refInstantMs, "generic");
              return (
                <button
                  key={tz}
                  type="button"
                  disabled={idx === 0 || !onToggleTimeZone}
                  onClick={() => idx > 0 && onToggleTimeZone?.(tz)}
                  title={idx === 0 ? `Primary: ${tz}` : `Toggle ${tz}`}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    idx === 0
                      ? "bg-white/10 text-[var(--dc-slot-hud-ink)]"
                      : "bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30"
                  } ${idx === 0 || !onToggleTimeZone ? "cursor-default" : ""}`}
                >
                  {abbr}
                </button>
              );
            })}
          </div>
        </div>

        <textarea
          readOnly
          aria-label="Formatted availability slots"
          data-slots-preview-text="true"
          rows={Math.min(6, Math.max(2, lineCount))}
          value={session.formattedText}
          placeholder="Drag across open hours on the calendar grid (busy meetings are trimmed automatically)..."
          className="mt-2 w-full resize-none rounded-lg border border-white/15 bg-black/40 px-2.5 py-2 font-mono text-xs leading-relaxed text-[var(--dc-slot-hud-ink)] select-text placeholder:text-[var(--dc-slot-hud-muted)] focus:border-emerald-400/60 focus:outline-none"
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-[var(--dc-slot-hud-muted)]">
            {session.days.length === 0
              ? "Switch to Day, N-Day, or Week view to drag time blocks."
              : "Drag multiple blocks · Click × on a pocket to remove · Esc to exit"}
          </span>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={session.state.committedRanges.length === 0}
              onClick={session.clearSlots}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--dc-slot-hud-ink)] hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={!hasSlots}
              onClick={() => void session.copyNow()}
              className="rounded-md bg-[var(--dc-slot-hud-accent-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--dc-slot-hud-accent-ink)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Copy
            </button>
            <button
              type="button"
              onClick={session.exit}
              className="rounded-md border border-white/20 bg-white/5 px-2.5 py-1 text-xs font-medium text-[var(--dc-slot-hud-ink)] hover:bg-white/10"
            >
              Done (Esc)
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export default SlotsOverlay;
