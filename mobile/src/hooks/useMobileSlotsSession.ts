import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Share } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { normalizeTimeZones } from "@/client/slots/timezones";
import type { MergedCalendarEvent, TimeSlotRange } from "@/types/calendar";
import {
  buildRangesFromDrag,
  buildThirtyMinuteTapSlotRange,
  type ClipboardCopyStatus,
  computeEffectiveAndPreviewSlots,
  copySlotsText,
  createInitialSlotsState,
  detectFallBackDayInHorizon,
  evaluateSlotsSyncCoverage,
  extractBusyIntervals,
  formatSlots,
  mergeSlotRanges,
  MOBILE_SLOT_STEP_MINUTES,
  type SlotsSyncCoverageCheck,
  slotsReducer,
  subtractSlotRange,
  trimSlotsAgainstBusyIntervals,
} from "../state/slotsHelpers";

export interface UseMobileSlotsSessionOptions {
  active: boolean;
  connectionEpoch: number;
  invalidatedReason: string | null;
  hasActiveConnection: boolean;
  viewMode: string;
  anchorDateKey: string;
  nDays: number;
  days: readonly string[];
  primaryTimeZone: string;
  displayTimeZones: readonly string[];
  allMergedEvents: readonly MergedCalendarEvent[];
  syncedWindowStartMs: number | null;
  syncedWindowEndMs: number | null;
  onExit: () => void;
  onFeedback?: (message: string, isError?: boolean) => void;
}

export interface MobileSlotsSession {
  readonly active: boolean;
  readonly days: readonly string[];
  readonly primaryTimeZone: string;
  readonly displayTimeZones: readonly string[];
  readonly fallBackOccurrence: "earlier" | "later";
  readonly setFallBackOccurrence: (occ: "earlier" | "later") => void;
  readonly hasFallBackDay: boolean;
  readonly autoCopyEnabled: boolean;
  readonly setAutoCopyEnabled: (enabled: boolean) => void;
  readonly effectiveSlots: readonly TimeSlotRange[];
  readonly previewSlots: readonly TimeSlotRange[];
  readonly formattedText: string;
  readonly clipboardStatus: ClipboardCopyStatus;
  readonly syncCoverage: SlotsSyncCoverageCheck;
  readonly isSweeping: boolean;
  readonly tapColumnAtMinute: (dateKey: string, rawMinute: number) => void;
  readonly beginSweep: (columnIndex: number, minutes: number) => void;
  readonly updateSweep: (columnIndex: number, minutes: number) => void;
  readonly finishSweep: (columnIndex: number, minutes: number) => void;
  readonly cancelSweep: () => void;
  readonly removeSlot: (range: TimeSlotRange) => void;
  readonly clearSlots: () => void;
  readonly copyNow: () => Promise<boolean>;
  readonly shareNow: () => Promise<boolean>;
  readonly exit: () => void;
}

export function useMobileSlotsSession(
  options: UseMobileSlotsSessionOptions,
): MobileSlotsSession {
  const {
    active,
    connectionEpoch,
    invalidatedReason,
    hasActiveConnection,
    viewMode,
    anchorDateKey,
    nDays,
    days,
    primaryTimeZone,
    displayTimeZones,
    allMergedEvents,
    syncedWindowStartMs,
    syncedWindowEndMs,
    onExit,
    onFeedback,
  } = options;

  const [state, dispatch] = useReducer(
    slotsReducer,
    active,
    (init) => createInitialSlotsState(init),
  );
  const [fallBackOccurrence, setFallBackOccurrence] = useState<"earlier" | "later">(
    "earlier",
  );
  const [autoCopyEnabled, setAutoCopyEnabled] = useState(true);

  const sweepActiveRef = useRef(false);
  const sweepAnchorRef = useRef<{
    columnIndex: number;
    minutes: number;
    disambiguate: "earlier" | "later";
  } | null>(null);
  const committedRangesRef = useRef<TimeSlotRange[]>(state.committedRanges);
  committedRangesRef.current = state.committedRanges;
  const latestFormattedRef = useRef("");

  const normalizedZones = useMemo(
    () => normalizeTimeZones(displayTimeZones, primaryTimeZone),
    [displayTimeZones, primaryTimeZone],
  );

  const hasFallBackDay = useMemo(
    () => detectFallBackDayInHorizon(days, primaryTimeZone),
    [days, primaryTimeZone],
  );

  // Enter / exit reducer sync
  useEffect(() => {
    if (active) {
      dispatch({ type: "enter" });
    } else {
      sweepActiveRef.current = false;
      sweepAnchorRef.current = null;
      dispatch({ type: "exit" });
    }
  }, [active]);

  // Exit and clear committed selections if connection resets, invalidates, or switches to Month view.
  const prevEpochRef = useRef(connectionEpoch);
  useEffect(() => {
    const epochChanged = prevEpochRef.current !== connectionEpoch;
    prevEpochRef.current = connectionEpoch;
    if (
      epochChanged ||
      !hasActiveConnection ||
      invalidatedReason !== null ||
      (active && viewMode === "month")
    ) {
      sweepActiveRef.current = false;
      sweepAnchorRef.current = null;
      committedRangesRef.current = [];
      dispatch({ type: "exit" });
      if (active) {
        onExit();
      }
    }
  }, [
    active,
    connectionEpoch,
    hasActiveConnection,
    invalidatedReason,
    onExit,
    viewMode,
  ]);

  // Cancel any in-progress drag sweep if the visible horizon shifts mid-gesture.
  useEffect(() => {
    if (sweepActiveRef.current) {
      sweepActiveRef.current = false;
      sweepAnchorRef.current = null;
      dispatch({ type: "cancel-drag" });
    }
  }, [anchorDateKey, nDays, viewMode]);

  const derived = useMemo(
    () =>
      computeEffectiveAndPreviewSlots({
        state,
        allMergedEvents,
        days,
        primaryTimeZone,
        displayTimeZones: normalizedZones,
        snapMinutes: MOBILE_SLOT_STEP_MINUTES,
      }),
    [allMergedEvents, days, normalizedZones, primaryTimeZone, state],
  );

  latestFormattedRef.current = derived.formattedText;

  const syncCoverage = useMemo(
    () =>
      evaluateSlotsSyncCoverage({
        rangesToCheck:
          derived.effectiveSlots.length > 0
            ? derived.effectiveSlots
            : state.committedRanges,
        syncedWindowStartMs,
        syncedWindowEndMs,
      }),
    [
      derived.effectiveSlots,
      state.committedRanges,
      syncedWindowEndMs,
      syncedWindowStartMs,
    ],
  );

  const writeClipboard = useCallback(
    async (textToCopy: string, isAuto: boolean): Promise<boolean> => {
      if (!textToCopy.trim()) {
        return false;
      }
      if (!syncCoverage.verified) {
        if (!isAuto && syncCoverage.reason) {
          onFeedback?.(syncCoverage.reason, true);
        }
        return false;
      }

      const res = await copySlotsText(textToCopy, async (val) => {
        await Clipboard.setStringAsync(val);
      });
      if (!res.attempted) {
        return false;
      }
      dispatch({
        type: "clipboard-result",
        submittedText: textToCopy,
        currentText: latestFormattedRef.current,
        ok: res.ok,
      });
      if (res.ok && !isAuto) {
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success,
        ).catch(() => {});
        onFeedback?.("Copied availability slots to clipboard.");
      } else if (!res.ok && !isAuto) {
        onFeedback?.("Failed copying availability slots.", true);
      }
      return res.ok;
    },
    [onFeedback, syncCoverage],
  );

  const maybeAutoCopyNextRanges = useCallback(
    (nextCommitted: readonly TimeSlotRange[]) => {
      if (!autoCopyEnabled || nextCommitted.length === 0) {
        return;
      }
      const busy = extractBusyIntervals(allMergedEvents, {
        includeAllDayBusy: false,
        includeTentativeBusy: true,
        includeMutedBusy: true,
      });
      const nextEffective = trimSlotsAgainstBusyIntervals(nextCommitted, busy, {
        minSlotMinutes: 15,
      });
      const cov = evaluateSlotsSyncCoverage({
        rangesToCheck: nextEffective.length > 0 ? nextEffective : nextCommitted,
        syncedWindowStartMs,
        syncedWindowEndMs,
      });
      if (!cov.verified) {
        return;
      }
      const nextText = formatSlots(nextEffective, { timeZones: normalizedZones });
      if (nextText) {
        latestFormattedRef.current = nextText;
        void copySlotsText(nextText, async (val) => {
          await Clipboard.setStringAsync(val);
        }).then((res) => {
          if (res.attempted) {
            dispatch({
              type: "clipboard-result",
              submittedText: nextText,
              currentText: latestFormattedRef.current,
              ok: res.ok,
            });
          }
        });
      }
    },
    [
      allMergedEvents,
      autoCopyEnabled,
      normalizedZones,
      syncedWindowEndMs,
      syncedWindowStartMs,
    ],
  );

  const tapColumnAtMinute = useCallback(
    (dateKey: string, rawMinute: number) => {
      if (!active) return;
      const built = buildThirtyMinuteTapSlotRange({
        dateKey,
        rawMinute,
        timeZone: primaryTimeZone,
        fallBackOccurrence,
      });
      if (!built.ok) {
        if (built.reason === "nonexistent-dst-time") {
          onFeedback?.("Skipped nonexistent daylight-saving gap hour.", true);
        }
        return;
      }
      void Haptics.selectionAsync().catch(() => {});
      const nextCommitted = mergeSlotRanges([
        ...committedRangesRef.current,
        built.range,
      ]);
      committedRangesRef.current = nextCommitted;
      dispatch({ type: "add-ranges", ranges: [built.range] });
      maybeAutoCopyNextRanges(nextCommitted);
    },
    [
      active,
      fallBackOccurrence,
      maybeAutoCopyNextRanges,
      onFeedback,
      primaryTimeZone,
    ],
  );

  const beginSweep = useCallback(
    (columnIndex: number, minutes: number) => {
      if (!active || sweepActiveRef.current) return;
      sweepActiveRef.current = true;
      sweepAnchorRef.current = {
        columnIndex,
        minutes,
        disambiguate: fallBackOccurrence,
      };
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      dispatch({
        type: "start-drag",
        pointerId: 1,
        columnIndex,
        minutes,
        disambiguate: fallBackOccurrence,
      });
    },
    [active, fallBackOccurrence],
  );

  const updateSweep = useCallback((columnIndex: number, minutes: number) => {
    if (!sweepActiveRef.current) return;
    dispatch({ type: "update-drag", columnIndex, minutes });
  }, []);

  const finishSweep = useCallback(
    (columnIndex: number, minutes: number) => {
      const anchor = sweepAnchorRef.current;
      if (!sweepActiveRef.current || !anchor) return;
      sweepActiveRef.current = false;
      sweepAnchorRef.current = null;

      const dragRanges = buildRangesFromDrag({
        days,
        anchorColumnIndex: anchor.columnIndex,
        currentColumnIndex: columnIndex,
        anchorMinutes: anchor.minutes,
        currentMinutes: minutes,
        timeZone: primaryTimeZone,
        snapMinutes: MOBILE_SLOT_STEP_MINUTES,
        disambiguate: anchor.disambiguate,
      });

      dispatch({
        type: "commit-drag",
        days,
        timeZone: primaryTimeZone,
        columnIndex,
        minutes,
        snapMinutes: MOBILE_SLOT_STEP_MINUTES,
      });

      if (dragRanges.length === 0) return;
      const nextCommitted = mergeSlotRanges([
        ...committedRangesRef.current,
        ...dragRanges,
      ]);
      committedRangesRef.current = nextCommitted;
      maybeAutoCopyNextRanges(nextCommitted);
    },
    [days, maybeAutoCopyNextRanges, primaryTimeZone],
  );

  const cancelSweep = useCallback(() => {
    if (!sweepActiveRef.current) return;
    sweepActiveRef.current = false;
    sweepAnchorRef.current = null;
    dispatch({ type: "cancel-drag" });
  }, []);

  const removeSlot = useCallback(
    (range: TimeSlotRange) => {
      void Haptics.selectionAsync().catch(() => {});
      const nextCommitted = subtractSlotRange(committedRangesRef.current, range);
      committedRangesRef.current = nextCommitted;
      dispatch({ type: "remove-effective-slot", range });
      maybeAutoCopyNextRanges(nextCommitted);
    },
    [maybeAutoCopyNextRanges],
  );

  const clearSlots = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    sweepActiveRef.current = false;
    sweepAnchorRef.current = null;
    committedRangesRef.current = [];
    latestFormattedRef.current = "";
    dispatch({ type: "clear-slots" });
  }, []);

  const copyNow = useCallback(async () => {
    return writeClipboard(latestFormattedRef.current, false);
  }, [writeClipboard]);

  const shareNow = useCallback(async (): Promise<boolean> => {
    const text = latestFormattedRef.current;
    if (!text.trim()) {
      return false;
    }
    if (!syncCoverage.verified) {
      if (syncCoverage.reason) {
        onFeedback?.(syncCoverage.reason, true);
      }
      return false;
    }
    try {
      await Share.share({ message: text });
      return true;
    } catch {
      onFeedback?.("Unable to open iOS Share sheet.", true);
      return false;
    }
  }, [onFeedback, syncCoverage]);

  const exit = useCallback(() => {
    sweepActiveRef.current = false;
    sweepAnchorRef.current = null;
    committedRangesRef.current = [];
    latestFormattedRef.current = "";
    dispatch({ type: "exit" });
    onExit();
  }, [onExit]);

  return {
    active,
    days,
    primaryTimeZone,
    displayTimeZones: normalizedZones,
    fallBackOccurrence,
    setFallBackOccurrence,
    hasFallBackDay,
    autoCopyEnabled,
    setAutoCopyEnabled,
    effectiveSlots: derived.effectiveSlots,
    previewSlots: derived.previewSlots,
    formattedText: derived.formattedText,
    clipboardStatus: derived.clipboardStatus,
    syncCoverage,
    isSweeping: Boolean(state.activeDrag),
    tapColumnAtMinute,
    beginSweep,
    updateSweep,
    finishSweep,
    cancelSweep,
    removeSlot,
    clearSlots,
    copyNow,
    shareNow,
    exit,
  };
}
