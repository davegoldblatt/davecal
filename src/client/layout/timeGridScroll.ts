import type { MergedCalendarEvent, TimeSlotRange } from "../../types/calendar";
import {
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "../theme/variants";
import { resolveWallRangeToMs } from "../slots/timezones";
import {
  addMinutesToIso,
  type DateHorizonRange,
  gridSlotToIso,
  isoToWallClockMinutes,
} from "./dateGrid";
import { formatCompactTime } from "./safeLinks";

export const DEFAULT_FALLBACK_SCROLL_HOUR = 8;
export const CURRENT_TIME_VIEWPORT_ANCHOR_RATIO = 0.38;

export interface ScrollCurrentTimeRequest {
  seq: number;
  mode: "center" | "if-out-of-view";
}

export interface TimeGridScrollMetrics {
  currentTimeTopPx: number;
  hourHeightPx: number;
  totalGridHeightPx: number;
  clientHeightPx: number;
  stickyHeaderHeightPx: number;
  anchorRatio?: number;
}

export interface CurrentTimeVisibilityInput {
  currentTimeTopPx: number;
  scrollTopPx: number;
  hourHeightPx: number;
  totalGridHeightPx: number;
  clientHeightPx: number;
  stickyHeaderHeightPx: number;
  edgePaddingPx?: number;
}

export function resolveCurrentTimeTopPx(
  range: Pick<DateHorizonRange, "days" | "timeZone">,
  nowMs: number,
  hourHeightPx: number,
): { todayColIndex: number; currentTimeTopPx: number | null } {
  if (!Number.isFinite(nowMs)) {
    return { todayColIndex: -1, currentTimeTopPx: null };
  }
  const todayColIndex = range.days.findIndex(
    (day) => nowMs >= day.dayStartMs && nowMs < day.nextDayStartMs,
  );
  if (todayColIndex === -1) {
    return { todayColIndex: -1, currentTimeTopPx: null };
  }
  const minutes = isoToWallClockMinutes(nowMs, range.timeZone);
  return {
    todayColIndex,
    currentTimeTopPx: (minutes / 60) * hourHeightPx,
  };
}

export function computeCurrentTimeScrollTop(metrics: TimeGridScrollMetrics): number {
  const safeHeaderPx = Math.max(
    0,
    Number.isFinite(metrics.stickyHeaderHeightPx) ? metrics.stickyHeaderHeightPx : 0,
  );
  const safeClientHeightPx = Math.max(
    0,
    Number.isFinite(metrics.clientHeightPx) ? metrics.clientHeightPx : 0,
  );
  const visibleBodyHeightPx = Math.max(0, safeClientHeightPx - safeHeaderPx);
  if (visibleBodyHeightPx <= 0) {
    return Math.max(
      0,
      Math.min(
        metrics.totalGridHeightPx,
        Math.round(metrics.currentTimeTopPx - 2 * metrics.hourHeightPx),
      ),
    );
  }

  const anchorRatio = metrics.anchorRatio ?? CURRENT_TIME_VIEWPORT_ANCHOR_RATIO;
  const maxScrollTop = Math.max(0, metrics.totalGridHeightPx - visibleBodyHeightPx);
  const desiredOffsetBelowHeader = visibleBodyHeightPx * anchorRatio;
  const rawScrollTop = metrics.currentTimeTopPx - desiredOffsetBelowHeader;
  return Math.max(0, Math.min(maxScrollTop, Math.round(rawScrollTop)));
}

export function isCurrentTimeLineInView(input: CurrentTimeVisibilityInput): boolean {
  const safeHeaderPx = Math.max(
    0,
    Number.isFinite(input.stickyHeaderHeightPx) ? input.stickyHeaderHeightPx : 0,
  );
  const safeClientHeightPx = Math.max(
    0,
    Number.isFinite(input.clientHeightPx) ? input.clientHeightPx : 0,
  );
  const visibleBodyHeightPx = safeClientHeightPx - safeHeaderPx;
  if (visibleBodyHeightPx <= 0) {
    return false;
  }

  const maxScrollTop = Math.max(0, input.totalGridHeightPx - visibleBodyHeightPx);
  const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, input.scrollTopPx));
  const offsetBelowHeader = input.currentTimeTopPx - clampedScrollTop;
  const padding =
    input.edgePaddingPx ??
    Math.min(input.hourHeightPx * 0.75, visibleBodyHeightPx * 0.2);

  const minVisibleOffset = clampedScrollTop <= 1 ? 0 : padding;
  const maxVisibleOffset =
    clampedScrollTop >= maxScrollTop - 1
      ? visibleBodyHeightPx
      : visibleBodyHeightPx - padding;

  return offsetBelowHeader >= minVisibleOffset && offsetBelowHeader <= maxVisibleOffset;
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
 * Resolves a TimeGrid empty-slot tap or vertical drag into a UTC `TimeSlotRange`,
 * using `resolveWallRangeToMs` for range drags so Fall-Back repeated DST boundaries
 * (e.g. `01:45–02:00` on Fall-Back Sunday) remain 15 minutes rather than inflating to 75 minutes.
 */
export function resolveTimeGridGesture(
  input: TimeGridGestureInput,
): { kind: "range" | "click"; slot: TimeSlotRange } {
  const step = Math.max(1, Math.trunc(input.slotStepMinutes) || 15);
  const isRange = input.moved || input.releaseMinute !== input.anchorMinute;
  if (isRange) {
    const startMin = Math.max(0, Math.min(input.anchorMinute, input.releaseMinute));
    const endMinExclusive = Math.min(
      1440,
      Math.max(input.anchorMinute, input.releaseMinute) + step,
    );
    const resolvedRange = resolveWallRangeToMs(
      input.dateKey,
      startMin,
      endMinExclusive,
      input.timeZone,
      "earlier",
    );
    if (resolvedRange) {
      return {
        kind: "range",
        slot: {
          startIso: new Date(resolvedRange.startMs).toISOString(),
          endIso: new Date(resolvedRange.endMs).toISOString(),
        },
      };
    }
    const startIso = gridSlotToIso(input.dateKey, startMin, input.timeZone);
    const endIso = addMinutesToIso(startIso, Math.max(step, endMinExclusive - startMin));
    return { kind: "range", slot: { startIso, endIso } };
  }

  const startIso = gridSlotToIso(input.dateKey, input.anchorMinute, input.timeZone);
  const endIso = addMinutesToIso(startIso, input.defaultSlotDurationMinutes);
  return { kind: "click", slot: { startIso, endIso } };
}

export function formatVariantEventTime(
  iso: string,
  timeZone: string,
  use24Hour: boolean,
): string {
  if (!use24Hour) {
    return formatCompactTime(iso, timeZone);
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const totalMin = Math.floor(isoToWallClockMinutes(ms, timeZone));
  const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, "0");
  const mm = String(totalMin % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function resolveDiurnalPipColor(
  iso: string,
  timeZone: string,
): { color: string; label: string } {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { color: "#F5A65B", label: "Day" };
  const hour = Math.floor(isoToWallClockMinutes(ms, timeZone) / 60);
  if (hour >= 6 && hour < 11) return { color: "#E87A48", label: "Dawn" };
  if (hour >= 11 && hour < 16) return { color: "#1E8C68", label: "Noon" };
  if (hour >= 16 && hour < 20) return { color: "#C43C68", label: "Dusk" };
  return { color: "#4A5899", label: "Night" };
}

export interface DistinctAccountDot {
  accountId: string;
  coreBg: string;
  ringColor: string;
  shortLabel: string;
  email: string;
}

/**
 * Deduplicates participations strictly by `accountId` so two sub-calendar copies on the
 * same account never masquerade as a multi-account shared meeting.
 */
export function getDistinctAccountDots(
  event: MergedCalendarEvent,
  spec: VariantSpec,
  surfaceBgHex: string,
  accountColorById?: ReadonlyMap<string, string>,
): DistinctAccountDot[] {
  const seenAccounts = new Set<string>();
  const out: DistinctAccountDot[] = [];
  for (const p of event.participations) {
    if (seenAccounts.has(p.accountId)) continue;
    seenAccounts.add(p.accountId);
    const liveHex = accountColorById?.get(p.accountId) ?? p.colorHex;
    const ind = resolveAccountIndicatorColors(spec, liveHex, surfaceBgHex);
    out.push({
      accountId: p.accountId,
      coreBg: ind.coreBg,
      ringColor: ind.ringColor,
      shortLabel: p.shortLabel,
      email: p.email,
    });
  }
  return out;
}

const MONTH_FULL_NAMES: Readonly<Record<string, string>> = {
  Jan: "January",
  Feb: "February",
  Mar: "March",
  Apr: "April",
  May: "May",
  Jun: "June",
  Jul: "July",
  Aug: "August",
  Sep: "September",
  Oct: "October",
  Nov: "November",
  Dec: "December",
};

/**
 * Formats an active `DateHorizonRange` into a concise human-readable header title
 * across `day`, `nday`, `week`, and `month` views.
 */
export function formatHorizonRangeTitle(range: DateHorizonRange | null): string {
  if (!range || range.days.length === 0) return "";
  if (range.mode === "month") {
    const midDay = range.days.find((d) => d.isCurrentMonth) ?? range.days[0];
    const fullMonth = MONTH_FULL_NAMES[midDay.monthShort] ?? midDay.monthShort;
    return `${fullMonth} ${midDay.dateKey.slice(0, 4)}`;
  }
  const first = range.days[0];
  const last = range.days[range.days.length - 1];
  const firstYear = first.dateKey.slice(0, 4);
  const lastYear = last.dateKey.slice(0, 4);
  if (first.dateKey === last.dateKey) {
    return `${first.fullLabel}, ${firstYear}`;
  }
  if (firstYear !== lastYear) {
    return `${first.monthShort} ${first.dayNumber}, ${firstYear} – ${last.monthShort} ${last.dayNumber}, ${lastYear}`;
  }
  if (first.monthShort === last.monthShort) {
    return `${first.monthShort} ${first.dayNumber} – ${last.dayNumber}, ${lastYear}`;
  }
  return `${first.monthShort} ${first.dayNumber} – ${last.monthShort} ${last.dayNumber}, ${lastYear}`;
}
