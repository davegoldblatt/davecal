import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  formatDateKeyLabel,
  getTimeZoneOffsetMs,
  getTimezoneAbbreviation,
  getZonedParts,
  isAmbiguousLocalTime,
  normalizeTimeZones,
  resolveWallRangeToMs,
} from "./timezones";

export interface BusyFilterOptions {
  includeAllDayBusy?: boolean;
  includeTentativeBusy?: boolean;
  includeMutedBusy?: boolean;
}

export interface TrimSlotsOptions extends BusyFilterOptions {
  minSlotMinutes?: number;
}

export interface FormatSlotsOptions {
  timeZones: readonly string[];
  bulletPrefix?: string;
}

export interface MsRange {
  startMs: number;
  endMs: number;
}

export interface DragSelectionPreview {
  pointerId: number;
  anchorColumnIndex: number;
  currentColumnIndex: number;
  anchorMinutes: number;
  currentMinutes: number;
  disambiguate: "earlier" | "later";
}

export type ClipboardCopyStatus = "idle" | "copied" | "failed";

export interface SlotsSelectionState {
  isActive: boolean;
  committedRanges: TimeSlotRange[];
  activeDrag: DragSelectionPreview | null;
  lastCopiedText: string;
  lastFailedText: string;
  clipboardStatus: ClipboardCopyStatus;
}

export type SlotsAction =
  | { type: "enter" }
  | { type: "exit" }
  | {
      type: "start-drag";
      pointerId: number;
      columnIndex: number;
      minutes: number;
      disambiguate?: "earlier" | "later";
    }
  | { type: "update-drag"; columnIndex: number; minutes: number }
  | {
      type: "commit-drag";
      days: readonly string[];
      timeZone: string;
      columnIndex: number;
      minutes: number;
      snapMinutes?: number;
    }
  | { type: "cancel-drag" }
  | { type: "add-ranges"; ranges: readonly TimeSlotRange[] }
  | { type: "remove-effective-slot"; range: TimeSlotRange }
  | { type: "clear-slots" }
  | {
      type: "clipboard-result";
      submittedText: string;
      currentText: string;
      ok: boolean;
    };

export function createInitialSlotsState(isActive = false): SlotsSelectionState {
  return {
    isActive,
    committedRanges: [],
    activeDrag: null,
    lastCopiedText: "",
    lastFailedText: "",
    clipboardStatus: "idle",
  };
}

function parseMsRange(range: TimeSlotRange): MsRange | null {
  const startMs = Date.parse(range.startIso);
  const endMs = Date.parse(range.endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  return { startMs, endMs };
}

export function mergeMsRanges(ranges: readonly MsRange[]): MsRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: MsRange[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, curr.endMs);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

export function mergeSlotRanges(ranges: readonly TimeSlotRange[]): TimeSlotRange[] {
  const parsed: MsRange[] = [];
  for (const range of ranges) {
    const msRange = parseMsRange(range);
    if (msRange) parsed.push(msRange);
  }
  return mergeMsRanges(parsed).map((r) => ({
    startIso: new Date(r.startMs).toISOString(),
    endIso: new Date(r.endMs).toISOString(),
  }));
}

export function subtractMsRange(
  ranges: readonly MsRange[],
  removal: MsRange
): MsRange[] {
  const out: MsRange[] = [];
  for (const r of ranges) {
    if (removal.endMs <= r.startMs || removal.startMs >= r.endMs) {
      out.push(r);
      continue;
    }
    if (removal.startMs > r.startMs) {
      out.push({ startMs: r.startMs, endMs: removal.startMs });
    }
    if (removal.endMs < r.endMs) {
      out.push({ startMs: removal.endMs, endMs: r.endMs });
    }
  }
  return out;
}

export function subtractSlotRange(
  slots: readonly TimeSlotRange[],
  rangeToRemove: TimeSlotRange
): TimeSlotRange[] {
  return subtractSlotRanges(slots, [rangeToRemove]);
}

export function subtractSlotRanges(
  slots: readonly TimeSlotRange[],
  rangesToRemove: readonly TimeSlotRange[]
): TimeSlotRange[] {
  let current = slots
    .map(parseMsRange)
    .filter((item): item is MsRange => item !== null);
  current = mergeMsRanges(current);
  for (const rem of rangesToRemove) {
    const parsedRem = parseMsRange(rem);
    if (!parsedRem) continue;
    current = subtractMsRange(current, parsedRem);
  }
  return current.map((r) => ({
    startIso: new Date(r.startMs).toISOString(),
    endIso: new Date(r.endMs).toISOString(),
  }));
}

/**
 * Extracts merged busy intervals `[startMs, endMs)` across visible `MergedCalendarEvent[]`.
 * By default skips cancelled, declined-by-all, and all-day events while treating visible timed events
 * (including tentative and muted calendars) as busy.
 */
export function extractBusyIntervals(
  events: readonly MergedCalendarEvent[],
  options: BusyFilterOptions = {}
): MsRange[] {
  const includeAllDayBusy = options.includeAllDayBusy ?? false;
  const includeTentativeBusy = options.includeTentativeBusy ?? true;
  const includeMutedBusy = options.includeMutedBusy ?? true;

  const busy: MsRange[] = [];
  for (const event of events) {
    if (event.status === "cancelled") continue;
    if (event.isDeclinedAll) continue;
    if (!includeAllDayBusy && event.isAllDay) continue;
    if (!includeTentativeBusy && (event.isTentativeOnly || event.status === "tentative")) continue;
    if (!includeMutedBusy && event.isMutedOnly) continue;

    const startMs = Date.parse(event.startIso);
    const endMs = Date.parse(event.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      continue;
    }
    busy.push({ startMs, endMs });
  }
  return mergeMsRanges(busy);
}

function pushSafeTrimmedSlot(
  out: TimeSlotRange[],
  startMs: number,
  endMs: number,
  minSlotMs: number
) {
  const safeStart = Math.ceil(startMs / 60_000) * 60_000;
  const safeEnd = Math.floor(endMs / 60_000) * 60_000;
  if (safeEnd > safeStart && safeEnd - safeStart >= minSlotMs) {
    out.push({
      startIso: new Date(safeStart).toISOString(),
      endIso: new Date(safeEnd).toISOString(),
    });
  }
}

/**
 * Combines overlapping or adjacent selected ranges first, subtracts pre-merged busy intervals
 * (`[startMs, endMs)` half-open), rounds inward to whole minutes, and filters fragments < `minSlotMinutes`.
 */
export function trimSlotsAgainstBusyIntervals(
  slots: readonly TimeSlotRange[],
  busyIntervals: readonly MsRange[],
  options: Pick<TrimSlotsOptions, "minSlotMinutes"> = {}
): TimeSlotRange[] {
  const minSlotMinutes = Math.max(0, options.minSlotMinutes ?? 15);
  const minSlotMs = minSlotMinutes * 60_000;

  const parsedSlots: MsRange[] = [];
  for (const slot of slots) {
    const parsed = parseMsRange(slot);
    if (parsed) parsedSlots.push(parsed);
  }
  if (parsedSlots.length === 0) return [];

  const mergedSelections = mergeMsRanges(parsedSlots);
  const trimmed: TimeSlotRange[] = [];

  for (const selection of mergedSelections) {
    let cursor = selection.startMs;
    for (const busy of busyIntervals) {
      if (busy.endMs <= cursor) continue;
      if (busy.startMs >= selection.endMs) break;
      if (busy.startMs > cursor) {
        const pieceEnd = Math.min(busy.startMs, selection.endMs);
        pushSafeTrimmedSlot(trimmed, cursor, pieceEnd, minSlotMs);
      }
      cursor = Math.max(cursor, busy.endMs);
      if (cursor >= selection.endMs) break;
    }

    if (cursor < selection.endMs) {
      pushSafeTrimmedSlot(trimmed, cursor, selection.endMs, minSlotMs);
    }
  }

  return trimmed;
}

/**
 * Combines overlapping or adjacent selected ranges first, subtracts merged busy intervals
 * (`[startMs, endMs)` half-open), rounds inward to whole minutes, and filters fragments < `minSlotMinutes`.
 */
export function trimSlotsAgainstEvents(
  slots: readonly TimeSlotRange[],
  events: readonly MergedCalendarEvent[],
  options: TrimSlotsOptions = {}
): TimeSlotRange[] {
  if (slots.length === 0) return [];
  const busyIntervals = extractBusyIntervals(events, options);
  return trimSlotsAgainstBusyIntervals(slots, busyIntervals, options);
}

export function snapGridMinutes(rawMinutes: number, snapMinutes = 15): number {
  const step = Math.max(1, snapMinutes);
  const clamped = Math.max(0, Math.min(1440, rawMinutes));
  const snapped = Math.round(clamped / step) * step;
  return Math.max(0, Math.min(1440, snapped));
}

export interface BuildDragRangesParams {
  days: readonly string[];
  anchorColumnIndex: number;
  currentColumnIndex: number;
  anchorMinutes: number;
  currentMinutes: number;
  timeZone: string;
  snapMinutes?: number;
  disambiguate?: "earlier" | "later";
}

/**
 * Converts a drag gesture across 1 or more day columns into raw `TimeSlotRange[]`.
 * Cross-column drags produce a daily band across each crossed column (avoiding unintended overnight spans).
 */
export function buildRangesFromDrag({
  days,
  anchorColumnIndex,
  currentColumnIndex,
  anchorMinutes,
  currentMinutes,
  timeZone,
  snapMinutes = 15,
  disambiguate = "earlier",
}: BuildDragRangesParams): TimeSlotRange[] {
  if (days.length === 0) return [];
  const step = Math.max(1, snapMinutes);
  const minCol = Math.max(0, Math.min(days.length - 1, Math.min(anchorColumnIndex, currentColumnIndex)));
  const maxCol = Math.max(0, Math.min(days.length - 1, Math.max(anchorColumnIndex, currentColumnIndex)));

  const snappedAnchor = snapGridMinutes(anchorMinutes, step);
  const snappedCurrent = snapGridMinutes(currentMinutes, step);
  const startMin = Math.min(snappedAnchor, snappedCurrent);
  const endMin = Math.max(snappedAnchor, snappedCurrent);

  if (endMin <= startMin) {
    return [];
  }

  const ranges: TimeSlotRange[] = [];
  for (let col = minCol; col <= maxCol; col += 1) {
    const dateKey = days[col];
    if (!dateKey) continue;
    const resolved = resolveWallRangeToMs(dateKey, startMin, endMin, timeZone, disambiguate);
    if (resolved) {
      ranges.push({
        startIso: new Date(resolved.startMs).toISOString(),
        endIso: new Date(resolved.endMs).toISOString(),
      });
    }
  }
  return ranges;
}

export function getDragPreviewRawRanges(
  drag: DragSelectionPreview | null,
  days: readonly string[],
  timeZone: string,
  snapMinutes = 15
): TimeSlotRange[] {
  if (!drag) return [];
  return buildRangesFromDrag({
    days,
    anchorColumnIndex: drag.anchorColumnIndex,
    currentColumnIndex: drag.currentColumnIndex,
    anchorMinutes: drag.anchorMinutes,
    currentMinutes: drag.currentMinutes,
    timeZone,
    snapMinutes,
    disambiguate: drag.disambiguate,
  });
}

export function getEffectiveSlots(
  committedRanges: readonly TimeSlotRange[],
  events: readonly MergedCalendarEvent[],
  options: TrimSlotsOptions = {}
): TimeSlotRange[] {
  return trimSlotsAgainstEvents(committedRanges, events, options);
}

export function slotsReducer(
  state: SlotsSelectionState,
  action: SlotsAction
): SlotsSelectionState {
  switch (action.type) {
    case "enter":
      return {
        ...state,
        isActive: true,
        activeDrag: null,
      };
    case "exit":
      return createInitialSlotsState(false);
    case "start-drag":
      return {
        ...state,
        activeDrag: {
          pointerId: action.pointerId,
          anchorColumnIndex: action.columnIndex,
          currentColumnIndex: action.columnIndex,
          anchorMinutes: action.minutes,
          currentMinutes: action.minutes,
          disambiguate: action.disambiguate ?? "earlier",
        },
      };
    case "update-drag":
      if (!state.activeDrag) return state;
      return {
        ...state,
        activeDrag: {
          ...state.activeDrag,
          currentColumnIndex: action.columnIndex,
          currentMinutes: action.minutes,
        },
      };
    case "commit-drag": {
      if (!state.activeDrag) return state;
      const dragRanges = buildRangesFromDrag({
        days: action.days,
        anchorColumnIndex: state.activeDrag.anchorColumnIndex,
        currentColumnIndex: action.columnIndex,
        anchorMinutes: state.activeDrag.anchorMinutes,
        currentMinutes: action.minutes,
        timeZone: action.timeZone,
        snapMinutes: action.snapMinutes,
        disambiguate: state.activeDrag.disambiguate,
      });
      if (dragRanges.length === 0) {
        return {
          ...state,
          activeDrag: null,
        };
      }
      return {
        ...state,
        committedRanges: mergeSlotRanges([...state.committedRanges, ...dragRanges]),
        activeDrag: null,
      };
    }
    case "cancel-drag":
      if (!state.activeDrag) return state;
      return {
        ...state,
        activeDrag: null,
      };
    case "add-ranges":
      return {
        ...state,
        committedRanges: mergeSlotRanges([...state.committedRanges, ...action.ranges]),
      };
    case "remove-effective-slot":
      return {
        ...state,
        committedRanges: subtractSlotRange(state.committedRanges, action.range),
      };
    case "clear-slots":
      return {
        ...state,
        committedRanges: [],
        activeDrag: null,
        lastCopiedText: "",
        lastFailedText: "",
        clipboardStatus: "idle",
      };
    case "clipboard-result":
      if (action.submittedText !== action.currentText) {
        return state;
      }
      return {
        ...state,
        lastCopiedText: action.ok ? action.submittedText : state.lastCopiedText,
        lastFailedText: action.ok ? "" : action.submittedText,
        clipboardStatus: action.ok ? "copied" : "failed",
      };
    default:
      return state;
  }
}

export function getDerivedClipboardStatus(
  state: Pick<SlotsSelectionState, "clipboardStatus" | "lastCopiedText" | "lastFailedText">,
  currentFormattedText: string
): ClipboardCopyStatus {
  if (!currentFormattedText) return "idle";
  if (state.clipboardStatus === "copied") {
    return currentFormattedText === state.lastCopiedText ? "copied" : "idle";
  }
  if (state.clipboardStatus === "failed") {
    return currentFormattedText === state.lastFailedText ? "failed" : "idle";
  }
  return "idle";
}

function formatClock12(epochMs: number, timeZone: string): string {
  const parts = getZonedParts(epochMs, timeZone);
  const period = parts.hour >= 12 ? "pm" : "am";
  const h12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  return `${h12}:${String(parts.minute).padStart(2, "0")}${period}`;
}

interface FormattedSlotSegment {
  text: string;
  hasExplicitTz: boolean;
  startDateKey: string;
  genericLabel: string;
}

function formatRangeInZone(range: MsRange, timeZone: string): FormattedSlotSegment {
  const startParts = getZonedParts(range.startMs, timeZone);
  const endParts = getZonedParts(range.endMs, timeZone);
  const endInclusiveDateKey = getZonedParts(range.endMs - 1, timeZone).dateKey;

  const startOffset = getTimeZoneOffsetMs(range.startMs, timeZone);
  const endOffset = getTimeZoneOffsetMs(range.endMs, timeZone);
  const startAmbiguous = isAmbiguousLocalTime(range.startMs, timeZone);
  const endAmbiguous = isAmbiguousLocalTime(Math.max(range.startMs, range.endMs - 1), timeZone);

  const genericLabel = getTimezoneAbbreviation(timeZone, range.startMs, "generic");
  const startInstantLabel = getTimezoneAbbreviation(timeZone, range.startMs, "instant");
  const endInstantLabel = getTimezoneAbbreviation(timeZone, range.endMs, "instant");

  const startTime = formatClock12(range.startMs, timeZone);
  const endTime = formatClock12(range.endMs, timeZone);
  const needsEndDate =
    endInclusiveDateKey !== startParts.dateKey ||
    (endParts.dateKey !== startParts.dateKey && startTime === endTime);
  const endDatePrefix = needsEndDate ? `${formatDateKeyLabel(endParts.dateKey)} ` : "";

  if (startOffset !== endOffset || startInstantLabel !== endInstantLabel) {
    return {
      text: `${startTime} ${startInstantLabel} – ${endDatePrefix}${endTime} ${endInstantLabel}`,
      hasExplicitTz: true,
      startDateKey: startParts.dateKey,
      genericLabel,
    };
  }

  if (startAmbiguous || endAmbiguous) {
    return {
      text: `${startTime} – ${endDatePrefix}${endTime} ${startInstantLabel}`,
      hasExplicitTz: true,
      startDateKey: startParts.dateKey,
      genericLabel,
    };
  }

  return {
    text: `${startTime} – ${endDatePrefix}${endTime}`,
    hasExplicitTz: false,
    startDateKey: startParts.dateKey,
    genericLabel,
  };
}

function formatPrimaryGroupSegments(segments: readonly FormattedSlotSegment[]): string {
  const plainSegments = segments.filter((s) => !s.hasExplicitTz);
  if (plainSegments.length === 0) {
    return segments.map((s) => s.text).join(", ");
  }
  const uniqueLabels = [...new Set(plainSegments.map((s) => s.genericLabel))];
  if (uniqueLabels.length === 1) {
    return `${segments.map((s) => s.text).join(", ")} ${uniqueLabels[0]}`;
  }
  return segments
    .map((s) => (s.hasExplicitTz ? s.text : `${s.text} ${s.genericLabel}`))
    .join(", ");
}

function formatSecondaryGroupSegments(
  segments: readonly FormattedSlotSegment[],
  primaryDateKey: string
): string {
  const uniqueDates = [...new Set(segments.map((s) => s.startDateKey))];
  const plainSegments = segments.filter((s) => !s.hasExplicitTz);
  const uniqueLabels = [...new Set(plainSegments.map((s) => s.genericLabel))];
  const hasSingleLabel = plainSegments.length > 0 && uniqueLabels.length === 1;
  const trailingLabel = hasSingleLabel ? ` ${uniqueLabels[0]}` : "";
  const formatSegText = (seg: FormattedSlotSegment) =>
    !seg.hasExplicitTz && plainSegments.length > 0 && uniqueLabels.length > 1
      ? `${seg.text} ${seg.genericLabel}`
      : seg.text;

  if (uniqueDates.length === 1) {
    const onlyDate = uniqueDates[0];
    const timesJoined = segments.map(formatSegText).join(", ");
    if (onlyDate === primaryDateKey) {
      return `${timesJoined}${trailingLabel}`;
    }
    return `${formatDateKeyLabel(onlyDate)}: ${timesJoined}${trailingLabel}`;
  }

  // Multiple local dates in this secondary zone for one primary day: annotate date shifts cleanly.
  let lastShownDate = primaryDateKey;
  const parts = segments.map((seg) => {
    const text = formatSegText(seg);
    if (seg.startDateKey !== lastShownDate) {
      lastShownDate = seg.startDateKey;
      return `${formatDateKeyLabel(seg.startDateKey)} ${text}`;
    }
    return text;
  });
  return `${parts.join(", ")}${trailingLabel}`;
}

/**
 * Formats pre-trimmed `TimeSlotRange[]` into clean plain-text availability grouped by primary local date,
 * supporting 1 to 5 display timezones without mutating or filtering calendar events.
 */
export function formatSlots(
  slots: readonly TimeSlotRange[],
  options: FormatSlotsOptions
): string {
  const timeZones = normalizeTimeZones(options.timeZones);
  const primaryTz = timeZones[0];
  const secondaryTzs = timeZones.slice(1);
  const bulletPrefix = options.bulletPrefix ?? "";

  // Round start up and end down to whole minutes so truncated seconds never expose busy time.
  const roundedMsRanges: MsRange[] = [];
  for (const slot of slots) {
    const parsed = parseMsRange(slot);
    if (!parsed) continue;
    const startMs = Math.ceil(parsed.startMs / 60_000) * 60_000;
    const endMs = Math.floor(parsed.endMs / 60_000) * 60_000;
    if (endMs > startMs) {
      roundedMsRanges.push({ startMs, endMs });
    }
  }
  if (roundedMsRanges.length === 0) return "";

  const merged = mergeMsRanges(roundedMsRanges);
  const groups = new Map<string, MsRange[]>();

  for (const range of merged) {
    const dateKey = getZonedParts(range.startMs, primaryTz).dateKey;
    const list = groups.get(dateKey);
    if (list) {
      list.push(range);
    } else {
      groups.set(dateKey, [range]);
    }
  }

  const lines: string[] = [];
  for (const [primaryDateKey, dayRanges] of groups.entries()) {
    const dateHeader = formatDateKeyLabel(primaryDateKey);
    const primarySegments = dayRanges.map((r) => formatRangeInZone(r, primaryTz));
    const primaryLine = formatPrimaryGroupSegments(primarySegments);

    if (secondaryTzs.length === 0) {
      lines.push(`${bulletPrefix}${dateHeader}: ${primaryLine}`);
      continue;
    }

    const secondaryParts = secondaryTzs.map((tz) => {
      const segs = dayRanges.map((r) => formatRangeInZone(r, tz));
      return formatSecondaryGroupSegments(segs, primaryDateKey);
    });
    lines.push(`${bulletPrefix}${dateHeader}: ${primaryLine} (${secondaryParts.join("; ")})`);
  }

  return lines.join("\n");
}

/**
 * Copies non-empty formatted Slots text directly inside a user gesture handler.
 * Never overwrites the clipboard when `text` is empty.
 */
export async function copySlotsText(
  text: string,
  writeText?: (value: string) => Promise<void | boolean>
): Promise<{ ok: boolean; attempted: boolean }> {
  if (!text.trim()) {
    return { ok: false, attempted: false };
  }
  try {
    if (writeText) {
      const result = await writeText(text);
      return { ok: result !== false, attempted: true };
    }
    const nav = (
      globalThis as unknown as {
        navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } };
      }
    ).navigator;
    if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
      await nav.clipboard.writeText(text);
      return { ok: true, attempted: true };
    }
    return { ok: false, attempted: true };
  } catch {
    return { ok: false, attempted: true };
  }
}

export function resolveSlotsEscapeAction(params: {
  pickerOpen?: boolean;
  hasActiveDrag: boolean;
  isSlotsActive: boolean;
}): "close-picker" | "cancel-drag" | "exit-slots" | "none" {
  if (params.pickerOpen) return "close-picker";
  if (params.hasActiveDrag) return "cancel-drag";
  if (params.isSlotsActive) return "exit-slots";
  return "none";
}
