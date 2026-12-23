"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
  CalendarEventRecord,
  CalendarViewMode,
  CreateEventRequest,
  MergedAccountParticipation,
  MergedCalendarEvent,
  TimeSlotRange,
} from "../types/calendar";
import { useCalendarCache } from "../client/cache";
import {
  mergeCrossAccountEvents,
  useAccountControls,
} from "../client/accounts";
import {
  DEFAULT_HOUR_HEIGHT_PX,
  type DateHorizonRange,
  type EventDragBaseline,
  type EventDragDropPayload,
  type EventDragStartCheckResult,
  buildDateRange,
  detectConferenceProvider,
  formatDateKeyInTimeZone,
  getDefaultTimeZone,
  normalizeHttpsConferenceUrl,
} from "../client/layout";
import {
  DEFAULT_VIDEO_CALL_PREFERENCES,
  loadVideoCallPreferences,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
  type VideoCallPreferences,
} from "../client/video";
import {
  openExternalMeetingUrl,
  useVimcalKeyboard,
  type ActiveOverlay,
} from "../client/keyboard";
import { stepAnchorDate } from "../client/keyboard/dates";
import { resolveJoinableMeeting } from "../client/keyboard/events";
import {
  buildAttendeeSuggestions,
  filterAttendeeSuggestions,
} from "../client/nlp";
import {
  computeWorkingHourOverlap,
  normalizeTimeZones,
  toggleTimeZone,
} from "../client/slots/timezones";
import {
  addEditFormAttendees,
  buildChangedUpdatePayload,
  buildOptimisticEditedAttendees,
  canReleaseUnreconciledMoveGuard,
  collectRecurringSeriesLockKeys,
  createClientIdempotencyKey,
  createEditFormState,
  filterEventsForActiveHorizon,
  findSiblingCachedEventRecords,
  parseAttendeeEmailTokens,
  projectMergedEventsForDesktopIpc,
  removeEditFormAttendee,
  resolveDefaultWriteAccountId,
  resolveEventAnchorDate,
  resolveEventDragTarget,
  resolveSurvivingSelectionMergeKey,
  resolveTargetParticipationFailClosed,
  setEditFormVideoCallMode,
  shouldAdvanceHorizonOnDayRollover,
  shouldScrollCurrentTimeOnAppView,
  shouldTriggerIdleBuildReload,
  toggleEditFormAllDay,
  updateEditFormCustomConferenceUrl,
  updateEditFormEndLocal,
  updateEditFormStartLocal,
  validateEventDragCommit,
  type DragTargetBaselineSnapshot,
  type EditEventFormState,
  type UnreconciledMoveLockGuard,
} from "../client/workspace/workspaceHelpers";
import { AccountBar } from "./AccountBar";
import { CalendarGrid } from "./grid/CalendarGrid";
import type { ScrollCurrentTimeRequest } from "./grid/TimeGrid";
import {
  EventPopover,
  getParticipationKey,
  isWritableParticipationRole,
  type RsvpResponseChoice,
} from "./EventPopover";
import { CommandCenter } from "./CommandCenter";
import { ShortcutHud } from "./ShortcutHud";
import { SearchModal } from "./SearchModal";
import {
  QuickCreateBar,
  type QuickCreateGhostDraft,
} from "./QuickCreateBar";
import {
  SlotsDayColumnOverlay,
  SlotsOverlay,
  useSlotsSession,
} from "./SlotsOverlay";
import {
  TimezoneGutterBody,
  TimezoneGutterHeader,
} from "./TimezoneGutter";
import { ThemeGalleryModal } from "./ThemeGalleryModal";
import {
  getVariantSpec,
  resolveAccountIndicatorColors,
  useThemePreference,
} from "../client/theme";

interface DavecalDesktopBridge {
  syncState?: (payload: unknown) => void;
  setTheme?: (themeId: string) => void;
  getInitialThemeId?: () => string;
  openExternalMeeting?: (url: string) => Promise<{ ok?: boolean; error?: string } | unknown>;
  startGoogleOAuth?: (startPath: string) => Promise<{ ok?: boolean; error?: string } | unknown>;
  onFocusEvent?: (callback: (eventId: string) => void) => () => void;
  onRefreshRequested?: (callback: (options?: { pullOnly?: boolean }) => void) => () => void;
  onWindowShown?: (callback: () => void) => () => void;
}

declare global {
  interface Window {
    davecalDesktop?: DavecalDesktopBridge;
  }
}

const GHOST_MERGE_KEY = "__quick_create_ghost__";
// Deterministic SSR anchor date updated immediately on client mount to avoid build-week SSR hydration drift.
const SSR_FALLBACK_ANCHOR = new Date("2026-01-01T12:00:00.000Z");
const CLIENT_BUILD_ID = process.env.NEXT_PUBLIC_DAVECAL_BUILD_ID?.trim() || "dev";
const AUTO_RELOAD_BUILD_STORAGE_KEY = "davecal:auto-reloaded-build-id";

function runAtomicUiCommit<T>(fn: () => T): T {
  if (typeof window === "undefined") {
    return fn();
  }
  return flushSync(fn);
}

export function DavecalWorkspace() {
  const theme = useThemePreference();
  const cache = useCalendarCache({ autoInit: true });
  const [toast, setToast] = useState<{ message: string; priority: "normal" | "error" } | null>(null);

  const showToast = useCallback((msg: string, priority: "normal" | "error" = "normal") => {
    setToast((prev) => {
      if (prev?.priority === "error" && priority === "normal") {
        return prev;
      }
      return { message: msg, priority };
    });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.priority === "error" ? 6000 : 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const controls = useAccountControls({
    accounts: cache.accounts,
    calendars: cache.calendars,
    onPatchError: (_accountId, message) => showToast(message),
  });

  const [isClientMounted, setIsClientMounted] = useState<boolean>(false);
  const [primaryTimeZone, setPrimaryTimeZone] = useState<string>("UTC");
  const [todayKey, setTodayKey] = useState<string>("2026-01-01");
  const [viewMode, setViewModeState] = useState<CalendarViewMode>("week");
  const [nDays, setNDays] = useState<number>(4);
  const [anchorDate, setAnchorDate] = useState<Date>(SSR_FALLBACK_ANCHOR);
  const [allDayExpanded, setAllDayExpanded] = useState<boolean>(false);
  const [scrollCurrentTimeRequest, setScrollCurrentTimeRequest] = useState<
    ScrollCurrentTimeRequest | undefined
  >(undefined);
  const didMountInitRef = useRef<boolean>(false);
  const prevTodayKeyRef = useRef<string>("2026-01-01");
  const isGridPointerDownRef = useRef<boolean>(false);

  const requestScrollToCurrentTime = useCallback(
    (mode: ScrollCurrentTimeRequest["mode"]) => {
      setScrollCurrentTimeRequest((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        mode,
      }));
    },
    [],
  );

  const bootstrapCache = cache.bootstrap;
  useEffect(() => {
    if (didMountInitRef.current) {
      return;
    }
    didMountInitRef.current = true;

    const detectedTz = getDefaultTimeZone();
    const now = new Date();
    const initialTodayKey = formatDateKeyInTimeZone(now.getTime(), detectedTz);
    prevTodayKeyRef.current = initialTodayKey;
    setPrimaryTimeZone(detectedTz);
    setTodayKey(initialTodayKey);
    setAnchorDate(now);
    setIsClientMounted(true);

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      const oauthErr = url.searchParams.get("oauth_error");
      const connected = url.searchParams.get("connected");
      if (oauthErr) {
        showToast(`Google connection error: ${oauthErr}`);
        url.searchParams.delete("oauth_error");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
      } else if (connected) {
        showToast("Google Calendar account connected");
        url.searchParams.delete("connected");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        void bootstrapCache();
      }
    }
  }, [bootstrapCache, showToast]);

  const activeRange: DateHorizonRange = useMemo(
    () =>
      buildDateRange({
        mode: viewMode,
        anchorDate,
        nDays,
        timeZone: primaryTimeZone,
        todayKey: isClientMounted ? todayKey : "2026-01-01",
      }),
    [anchorDate, isClientMounted, nDays, primaryTimeZone, todayKey, viewMode],
  );

  // Selection & Popover state
  const [focusedMergeKey, setFocusedMergeKey] = useState<string | null>(null);
  const [selectedMergeKey, setSelectedMergeKey] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);
  const [popoverTriggerEl, setPopoverTriggerEl] = useState<HTMLElement | null>(null);
  const [popoverAnchorRect, setPopoverAnchorRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);
  const [activeParticipation, setActiveParticipation] =
    useState<MergedAccountParticipation | null>(null);
  const [pinnedParticipationKey, setPinnedParticipationKey] = useState<string | null>(null);
  const [isExplicitParticipationPin, setIsExplicitParticipationPin] =
    useState<boolean>(false);
  const [isEventDragActive, setIsEventDragActive] = useState<boolean>(false);
  const cancelActiveGridDragRef = useRef<(() => void) | null>(null);
  const inFlightMutationEventIdsRef = useRef<Set<string>>(new Set());
  const inFlightSeriesKeysRef = useRef<Set<string>>(new Set());
  const unreconciledGuardsRef = useRef<
    Array<UnreconciledMoveLockGuard & { release: () => void }>
  >([]);

  // Release held uncertain-outcome or pending-tombstone locks once the cache confirms deletion or completes a verified account sync.
  useEffect(() => {
    if (unreconciledGuardsRef.current.length === 0) return;
    const currentResetEpoch = cache.getResetEpoch();
    const liveSnap = cache.getLiveSnapshot();
    const remaining: typeof unreconciledGuardsRef.current = [];
    for (const guard of unreconciledGuardsRef.current) {
      if (
        canReleaseUnreconciledMoveGuard(guard, {
          currentResetEpoch,
          currentVerifiedSyncSeq: cache.getVerifiedAccountSyncSeq(guard.accountId),
          authRequired: liveSnap.authRequired,
          liveEvents: liveSnap.events,
        })
      ) {
        guard.release();
      } else {
        remaining.push(guard);
      }
    }
    unreconciledGuardsRef.current = remaining;
  }, [cache]);

  const hasInFlightConflictForRecords = useCallback(
    (records: readonly CalendarEventRecord[]): boolean => {
      for (const rec of records) {
        if (inFlightMutationEventIdsRef.current.has(rec.id)) {
          return true;
        }
      }
      const seriesKeys = collectRecurringSeriesLockKeys(records);
      return seriesKeys.some((key) => inFlightSeriesKeysRef.current.has(key));
    },
    [],
  );

  const acquireInFlightMutationLocks = useCallback(
    (eventIds: readonly string[], seriesKeys: readonly string[] = []): (() => void) => {
      const lockedIds = Array.from(new Set(eventIds));
      const lockedSeries = Array.from(new Set(seriesKeys));
      for (const id of lockedIds) {
        inFlightMutationEventIdsRef.current.add(id);
      }
      for (const key of lockedSeries) {
        inFlightSeriesKeysRef.current.add(key);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const id of lockedIds) {
          inFlightMutationEventIdsRef.current.delete(id);
        }
        for (const key of lockedSeries) {
          inFlightSeriesKeysRef.current.delete(key);
        }
      };
    },
    [],
  );

  // Overlays & Modes
  const [commandCenterOpen, setCommandCenterOpen] = useState<boolean>(false);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [shortcutHudOpen, setShortcutHudOpen] = useState<boolean>(false);
  const [themeGalleryOpen, setThemeGalleryOpen] = useState<boolean>(false);
  const [galleryReturnFocusEl, setGalleryReturnFocusEl] = useState<HTMLElement | null>(null);
  const [accountSettingsOpen, setAccountSettingsOpen] = useState<boolean>(false);
  const [monthOverflowOpen, setMonthOverflowOpen] = useState<boolean>(false);
  const [dismissPopoversSeq, setDismissPopoversSeq] = useState<number>(0);
  const themeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [quickCreateOpen, setQuickCreateOpen] = useState<boolean>(false);
  const [quickCreateSlot, setQuickCreateSlot] = useState<TimeSlotRange | null>(null);
  const [quickCreateAccountId, setQuickCreateAccountId] = useState<string | null>(null);
  const [quickCreateSubCalId, setQuickCreateSubCalId] = useState<string | null>(null);
  const [quickCreateSubmitting, setQuickCreateSubmitting] = useState<boolean>(false);
  const [quickCreateError, setQuickCreateError] = useState<string | null>(null);
  const [ghostDraft, setGhostDraft] = useState<QuickCreateGhostDraft | null>(null);
  const quickCreateEpochRef = useRef<number>(0);

  const [slotsActive, setSlotsActive] = useState<boolean>(false);
  const [timezoneGutterOpen, setTimezoneGutterOpen] = useState<boolean>(false);
  const [displayTimeZones, setDisplayTimeZones] = useState<string[]>(["UTC"]);
  const [tzPickerOpen, setTzPickerOpen] = useState<boolean>(false);

  const [editModal, setEditModal] = useState<EditEventFormState | null>(null);
  const [editVideoPrefs, setEditVideoPrefs] = useState<VideoCallPreferences>(
    DEFAULT_VIDEO_CALL_PREFERENCES,
  );
  const [editSubmitting, setEditSubmitting] = useState<boolean>(false);
  const [editAttendeeHighlight, setEditAttendeeHighlight] = useState<number>(0);
  const [editDismissedAttendeeQuery, setEditDismissedAttendeeQuery] = useState<string | null>(null);
  const editEpochRef = useRef<number>(0);
  const [pendingServerBuildId, setPendingServerBuildId] = useState<string | null>(null);

  const isWorkspaceBusyForAutoReload =
    quickCreateOpen ||
    quickCreateSubmitting ||
    editModal !== null ||
    editSubmitting ||
    popoverOpen ||
    commandCenterOpen ||
    searchOpen ||
    shortcutHudOpen ||
    themeGalleryOpen ||
    accountSettingsOpen ||
    monthOverflowOpen ||
    slotsActive ||
    tzPickerOpen ||
    isEventDragActive;

  // Poll /api/health in production builds so long-lived desktop/web windows auto-pick-up new deployments when idle
  useEffect(() => {
    if (!isClientMounted || typeof window === "undefined") return;
    if (!CLIENT_BUILD_ID || CLIENT_BUILD_ID === "dev") return;

    let cancelled = false;
    let inFlight = false;

    const checkServerBuild = async () => {
      if (cancelled || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const res = await window.fetch("/api/health", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const payload = (await res.json()) as { buildId?: unknown };
        if (typeof payload.buildId === "string" && payload.buildId.trim().length > 0 && !cancelled) {
          const nextId = payload.buildId.trim();
          if (nextId !== CLIENT_BUILD_ID && nextId !== "dev") {
            setPendingServerBuildId((prev) => (prev === nextId ? prev : nextId));
          }
        }
      } catch {
        // Ignore transient offline/network errors during background build check.
      } finally {
        inFlight = false;
      }
    };

    void checkServerBuild();
    const intervalId = window.setInterval(() => {
      void checkServerBuild();
    }, 60_000);
    const onVisibleOrFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void checkServerBuild();
      }
    };
    window.addEventListener("focus", onVisibleOrFocus);
    document.addEventListener("visibilitychange", onVisibleOrFocus);
    const unsubDesktopShown = window.davecalDesktop?.onWindowShown?.(() => {
      void checkServerBuild();
    });

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onVisibleOrFocus);
      document.removeEventListener("visibilitychange", onVisibleOrFocus);
      unsubDesktopShown?.();
    };
  }, [isClientMounted]);

  useEffect(() => {
    if (!pendingServerBuildId || typeof window === "undefined") return;
    const busyNow =
      isWorkspaceBusyForAutoReload ||
      isGridPointerDownRef.current ||
      inFlightMutationEventIdsRef.current.size > 0 ||
      inFlightSeriesKeysRef.current.size > 0;
    let alreadyReloaded: string | null = null;
    try {
      alreadyReloaded = window.sessionStorage.getItem(AUTO_RELOAD_BUILD_STORAGE_KEY);
    } catch {
      alreadyReloaded = null;
    }
    const decision = shouldTriggerIdleBuildReload({
      clientBuildId: CLIENT_BUILD_ID,
      serverBuildId: pendingServerBuildId,
      alreadyReloadedBuildId: alreadyReloaded,
      isBusy: busyNow,
    });
    if (decision.action === "reload") {
      try {
        window.sessionStorage.setItem(AUTO_RELOAD_BUILD_STORAGE_KEY, decision.targetBuildId);
      } catch {
        // Proceed with reload even if sessionStorage is restricted.
      }
      window.location.reload();
    } else if (decision.action === "none") {
      setPendingServerBuildId(null);
    }
  }, [pendingServerBuildId, isWorkspaceBusyForAutoReload, cache.events]);

  // Changing Solo account resets any stale manual Quick Create target override
  useEffect(() => {
    setQuickCreateAccountId(null);
    setQuickCreateSubCalId(null);
  }, [controls.effectiveSoloAccountId]);

  useEffect(() => {
    setDisplayTimeZones((prev) => normalizeTimeZones(prev, primaryTimeZone));
  }, [primaryTimeZone]);

  // Periodic background Google Calendar sync (every 3 min + on window focus when stale)
  const lastAutoSyncMsRef = useRef<number>(Date.now());
  const syncNowAction = cache.syncNow;
  useEffect(() => {
    if (cache.authRequired) return;

    const triggerBackgroundSync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      lastAutoSyncMsRef.current = Date.now();
      void syncNowAction(true);
    };

    const intervalId = window.setInterval(triggerBackgroundSync, 3 * 60_000);
    const onFocusOrVisible = () => {
      if (
        (typeof document === "undefined" || document.visibilityState === "visible") &&
        Date.now() - lastAutoSyncMsRef.current >= 2 * 60_000
      ) {
        triggerBackgroundSync();
      }
    };

    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [cache.authRequired, syncNowAction]);

  // Switching to Month view always exits Slots mode cleanly (Month view has no hourly drag surface)
  const setViewMode = useCallback(
    (nextMode: CalendarViewMode, nextNDays?: number) => {
      setViewModeState(nextMode);
      if (nextNDays !== undefined) {
        setNDays(nextNDays);
      }
      if (nextMode === "month") {
        setSlotsActive(false);
        setTzPickerOpen(false);
      } else {
        requestScrollToCurrentTime("if-out-of-view");
      }
    },
    [requestScrollToCurrentTime],
  );

  const handleJumpToToday = useCallback(() => {
    const now = new Date();
    const nextKey = formatDateKeyInTimeZone(now.getTime(), primaryTimeZone);
    prevTodayKeyRef.current = nextKey;
    setTodayKey(nextKey);
    setAnchorDate(now);
    requestScrollToCurrentTime("center");
  }, [primaryTimeZone, requestScrollToCurrentTime]);

  const closeQuickCreate = useCallback(() => {
    quickCreateEpochRef.current += 1;
    setQuickCreateOpen(false);
    setQuickCreateSubmitting(false);
    setGhostDraft(null);
    setQuickCreateSlot(null);
    setQuickCreateError(null);
    setQuickCreateAccountId(null);
    setQuickCreateSubCalId(null);
  }, []);

  const cancelThemePreviewAction = theme.cancelPreview;

  const closeThemeGalleryWithRevert = useCallback(() => {
    cancelThemePreviewAction();
    setThemeGalleryOpen(false);
  }, [cancelThemePreviewAction]);

  const openThemeGallery = useCallback(
    (returnFocus?: HTMLElement | null) => {
      setCommandCenterOpen(false);
      setSearchOpen(false);
      setShortcutHudOpen(false);
      setPopoverOpen(false);
      setTzPickerOpen(false);
      setDismissPopoversSeq((s) => s + 1);
      closeQuickCreate();
      setGalleryReturnFocusEl(
        returnFocus ??
          (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : themeButtonRef.current),
      );
      setThemeGalleryOpen(true);
    },
    [closeQuickCreate],
  );

  const closeTransientDialogs = useCallback(
    (options?: { keepQuickCreate?: boolean; keepThemeGallery?: boolean }) => {
      setCommandCenterOpen(false);
      setSearchOpen(false);
      setShortcutHudOpen(false);
      setPopoverOpen(false);
      setTzPickerOpen(false);
      setDismissPopoversSeq((s) => s + 1);
      if (!options?.keepThemeGallery) {
        cancelThemePreviewAction();
        setThemeGalleryOpen(false);
      }
      if (!options?.keepQuickCreate) {
        closeQuickCreate();
      }
    },
    [cancelThemePreviewAction, closeQuickCreate],
  );

  const mergedEvents = useMemo(
    () =>
      mergeCrossAccountEvents({
        events: cache.events,
        accounts: cache.accounts,
        calendars: cache.calendars,
        soloAccountId: controls.effectiveSoloAccountId,
      }),
    [
      cache.events,
      cache.accounts,
      cache.calendars,
      controls.effectiveSoloAccountId,
    ],
  );

  // Only the events visible inside the active rendered horizon (`Day`, `N-Day`, `Week`, `Month`)
  const horizonVisibleEvents = useMemo(
    () => filterEventsForActiveHorizon(mergedEvents, activeRange),
    [mergedEvents, activeRange],
  );

  const allAccountsVisible = useMemo(
    () =>
      controls.effectiveSoloAccountId === null &&
      cache.accounts.every((account) => account.enabled),
    [cache.accounts, controls.effectiveSoloAccountId],
  );

  const allMergedEvents = useMemo(() => {
    if (!searchOpen) {
      return allAccountsVisible ? mergedEvents : [];
    }
    if (allAccountsVisible) {
      return mergedEvents;
    }
    return mergeCrossAccountEvents({
      events: cache.events,
      accounts: cache.accounts.map((a) => ({ ...a, enabled: true })),
      calendars: cache.calendars,
      soloAccountId: null,
    });
  }, [allAccountsVisible, cache.accounts, cache.calendars, cache.events, mergedEvents, searchOpen]);

  const attendeeSuggestionsCacheRef = useRef<{
    events: readonly CalendarEventRecord[];
    accounts: readonly (typeof cache.accounts)[number][];
    suggestions: ReturnType<typeof buildAttendeeSuggestions>;
  } | null>(null);

  const needsAttendeeSuggestions = quickCreateOpen || editModal !== null;
  const knownAttendees = useMemo(() => {
    if (!needsAttendeeSuggestions) {
      return attendeeSuggestionsCacheRef.current?.suggestions ?? [];
    }
    const cached = attendeeSuggestionsCacheRef.current;
    if (cached && cached.events === cache.events && cached.accounts === cache.accounts) {
      return cached.suggestions;
    }
    const next = buildAttendeeSuggestions(cache.events, cache.accounts);
    attendeeSuggestionsCacheRef.current = {
      events: cache.events,
      accounts: cache.accounts,
      suggestions: next,
    };
    return next;
  }, [cache.accounts, cache.events, needsAttendeeSuggestions]);

  const editAttendeeQuery = editModal?.attendeeInput.trim() ?? "";
  const editAttendeeSuggestions = useMemo(() => {
    if (!editModal || !editAttendeeQuery) {
      return [];
    }
    if (editDismissedAttendeeQuery === editAttendeeQuery) {
      return [];
    }
    const excluded = [
      ...editModal.guestEmails,
      ...(editModal.organizerEmail ? [editModal.organizerEmail] : []),
    ];
    return filterAttendeeSuggestions(knownAttendees, editAttendeeQuery, excluded, 5);
  }, [editModal, editAttendeeQuery, editDismissedAttendeeQuery, knownAttendees]);

  useEffect(() => {
    setEditAttendeeHighlight(0);
  }, [editAttendeeQuery]);

  // Sync renderer state (including authRequired lock signal) to Electron before redirecting on 401
  const docIdRef = useRef<string>("");
  const revRef = useRef<number>(0);
  useEffect(() => {
    if (typeof window !== "undefined" && window.davecalDesktop?.syncState) {
      if (!docIdRef.current) {
        docIdRef.current = createClientIdempotencyKey();
      }
      revRef.current += 1;
      if (cache.authRequired) {
        window.davecalDesktop.syncState({
          documentId: docIdRef.current,
          revision: revRef.current,
          origin: window.location.origin,
          isHydrated: cache.isHydrated,
          authRequired: true,
          resetPending: false,
          serverCursor: null,
          soloAccountId: null,
          accounts: [],
          calendars: [],
          mergedEvents: [],
        });
      } else if (cache.isResetting) {
        window.davecalDesktop.syncState({
          documentId: docIdRef.current,
          revision: revRef.current,
          origin: window.location.origin,
          isHydrated: false,
          authRequired: false,
          resetPending: true,
          serverCursor: null,
          soloAccountId: controls.effectiveSoloAccountId,
          accounts: [],
          calendars: [],
          mergedEvents: [],
        });
      } else {
        window.davecalDesktop.syncState({
          documentId: docIdRef.current,
          revision: revRef.current,
          origin: window.location.origin,
          isHydrated: cache.isHydrated,
          authRequired: false,
          resetPending: false,
          serverCursor: cache.cursor,
          soloAccountId: controls.effectiveSoloAccountId,
          accounts: cache.accounts,
          calendars: cache.calendars,
          mergedEvents: cache.isHydrated
            ? projectMergedEventsForDesktopIpc(mergedEvents, Date.now(), cache.accounts)
            : undefined,
        });
      }
    }
    if (cache.authRequired && typeof window !== "undefined") {
      window.location.assign("/login");
    }
  }, [
    cache.isHydrated,
    cache.isResetting,
    cache.authRequired,
    cache.cursor,
    cache.accounts,
    cache.calendars,
    controls.effectiveSoloAccountId,
    mergedEvents,
  ]);

  const selectEventForInspection = useCallback(
    (ev: MergedCalendarEvent, anchorEl?: HTMLElement | null) => {
      setSelectedMergeKey((prev) => {
        if (prev !== ev.mergeKey) {
          setPinnedParticipationKey(null);
          setIsExplicitParticipationPin(false);
          setActiveParticipation(null);
        }
        return ev.mergeKey;
      });
      setFocusedMergeKey(ev.mergeKey);
      setPopoverTriggerEl(anchorEl ?? null);
      setPopoverAnchorRect(anchorEl ? anchorEl.getBoundingClientRect() : null);
      setCommandCenterOpen(false);
      setSearchOpen(false);
      setShortcutHudOpen(false);
      setDismissPopoversSeq((s) => s + 1);
      cancelThemePreviewAction();
      setThemeGalleryOpen(false);
      closeQuickCreate();
      setPopoverOpen(true);
    },
    [cancelThemePreviewAction, closeQuickCreate],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.davecalDesktop) {
      return;
    }
    const unsubRefresh = window.davecalDesktop.onRefreshRequested?.((options) => {
      if (options && typeof options === "object" && options.pullOnly === true) {
        void cache.pullDeltas();
      } else {
        void cache.syncNow(true);
      }
    });
    const unsubFocus = window.davecalDesktop.onFocusEvent?.((targetId) => {
      const matchesTarget = (ev: MergedCalendarEvent) =>
        ev.mergeKey === targetId ||
        ev.primaryEventId === targetId ||
        ev.participations.some((p) => p.eventId === targetId);

      let found = mergedEvents.find(matchesTarget);
      if (!found && !allAccountsVisible) {
        const unfilteredMerged = mergeCrossAccountEvents({
          events: cache.events,
          accounts: cache.accounts.map((a) => ({ ...a, enabled: true })),
          calendars: cache.calendars,
          soloAccountId: null,
        });
        found = unfilteredMerged.find(matchesTarget);
      }
      if (!found) return;

      // If hidden by Solo or disabled account, reveal so the focused event actually renders on the grid
      const visibleNow = mergedEvents.some((ev) => ev.mergeKey === found.mergeKey);
      if (!visibleNow) {
        if (controls.effectiveSoloAccountId) {
          controls.setSoloAccountId(null);
        }
        const primaryAcc = cache.accounts.find((a) => a.id === found.primaryAccountId);
        if (primaryAcc && !primaryAcc.enabled) {
          void controls.patchAccount(primaryAcc.id, { enabled: true }).catch(() => {});
        }
      }

      const jumpDate = resolveEventAnchorDate(found, primaryTimeZone);
      if (jumpDate) {
        setAnchorDate(jumpDate);
      }
      selectEventForInspection(found, null);
    });
    return () => {
      unsubRefresh?.();
      unsubFocus?.();
    };
  }, [allAccountsVisible, cache, controls, mergedEvents, primaryTimeZone, selectEventForInspection]);

  const handleOpenMeetingUrl = useCallback(
    async (url: string) => {
      if (typeof window !== "undefined" && window.davecalDesktop?.openExternalMeeting) {
        try {
          const result = (await window.davecalDesktop.openExternalMeeting(url)) as {
            ok?: boolean;
            error?: string;
          } | null;
          if (!result || result.ok === false) {
            showToast(result?.error || "Meeting link was blocked or unsupported");
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : "Failed to open meeting link");
        }
        return;
      }
      if (!openExternalMeetingUrl(url)) {
        showToast("Invalid or unsupported meeting link");
      }
    },
    [showToast],
  );

  const launchGoogleOAuth = useCallback(
    (startPath: string) => {
      if (typeof window !== "undefined" && window.davecalDesktop?.startGoogleOAuth) {
        void window.davecalDesktop
          .startGoogleOAuth(startPath)
          .then((res) => {
            const typed = res as { ok?: boolean; error?: string } | null;
            if (typed && typed.ok === false && typed.error) {
              showToast(typed.error);
            }
          })
          .catch(() => showToast("Failed to launch Google OAuth"));
        return;
      }
      if (typeof window !== "undefined") {
        window.location.assign(startPath);
      }
    },
    [showToast],
  );

  const handleAddAccount = useCallback(() => {
    launchGoogleOAuth("/api/accounts/oauth/start");
  }, [launchGoogleOAuth]);

  const handleReconnectAccount = useCallback(
    (email: string) => {
      launchGoogleOAuth(
        `/api/accounts/oauth/start?login_hint=${encodeURIComponent(email)}`,
      );
    },
    [launchGoogleOAuth],
  );

  const handleSyncNow = useCallback(async () => {
    await cache.syncNow(true);
  }, [cache]);

  const handleToggleTimezoneGutter = useCallback(() => {
    setTimezoneGutterOpen((prev) => {
      const next = !prev;
      if (!next) {
        setTzPickerOpen(false);
      } else {
        setDisplayTimeZones((zones) => {
          const normalized = normalizeTimeZones(zones, primaryTimeZone);
          if (normalized.length > 1) return normalized;
          const fallbackSecondary =
            primaryTimeZone === "America/New_York"
              ? "America/Los_Angeles"
              : "America/New_York";
          return normalizeTimeZones([primaryTimeZone, fallbackSecondary], primaryTimeZone);
        });
      }
      return next;
    });
  }, [primaryTimeZone]);

  const visibleDayKeys = useMemo(
    () =>
      viewMode === "month" || !activeRange
        ? []
        : activeRange.days.map((d) => d.dateKey),
    [activeRange, viewMode],
  );

  const activeZonesForSlots = useMemo(
    () =>
      timezoneGutterOpen
        ? normalizeTimeZones(displayTimeZones, primaryTimeZone)
        : [primaryTimeZone],
    [displayTimeZones, primaryTimeZone, timezoneGutterOpen],
  );

  const slotsSession = useSlotsSession({
    active: slotsActive,
    days: visibleDayKeys,
    primaryTimeZone,
    displayTimeZones: activeZonesForSlots,
    events: mergedEvents,
    onExit: () => {
      setSlotsActive(false);
      setTzPickerOpen(false);
    },
    onCopy: (_text, ok) => {
      if (ok) showToast("Copied availability slots to clipboard");
    },
  });

  // Synthesize ghost block onto the active horizon events when QuickCreateBar is open
  const gridEvents = useMemo(() => {
    if (!quickCreateOpen || !ghostDraft) {
      return horizonVisibleEvents;
    }
    const ghostEvent: MergedCalendarEvent = {
      mergeKey: GHOST_MERGE_KEY,
      iCalUid: null,
      primaryEventId: GHOST_MERGE_KEY,
      primaryAccountId: ghostDraft.accountId,
      primaryColorHex: ghostDraft.colorHex,
      primaryShortLabel: `${ghostDraft.shortLabel} · New`,
      title: ghostDraft.title || "New event",
      description: null,
      location: ghostDraft.location,
      htmlLink: null,
      conferenceUrl:
        ghostDraft.videoCallMode === "google_meet"
          ? "https://meet.google.com/new"
          : ghostDraft.videoCallMode === "custom_url" && ghostDraft.customConferenceUrl
            ? ghostDraft.customConferenceUrl
            : ghostDraft.createMeetLink
              ? "https://meet.google.com/new"
              : null,
      startIso: ghostDraft.startIso,
      endIso: ghostDraft.endIso,
      isAllDay: ghostDraft.isAllDay,
      timeZone: ghostDraft.timeZone,
      status: "tentative",
      organizerEmail: null,
      attendees: ghostDraft.attendeeEmails.map((email) => ({
        email,
        responseStatus: "needsAction",
      })),
      recurringEventId: null,
      isDeclinedAll: false,
      isTentativeOnly: true,
      isMutedOnly: false,
      participations: [
        {
          accountId: ghostDraft.accountId,
          subCalendarId: ghostDraft.subCalendarId ?? "primary",
          eventId: GHOST_MERGE_KEY,
          googleEventId: GHOST_MERGE_KEY,
          email: "",
          shortLabel: ghostDraft.shortLabel,
          colorHex: ghostDraft.colorHex,
          selfResponseStatus: "accepted",
          isMutedCalendar: false,
          accessRole: "owner",
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    return [...horizonVisibleEvents, ghostEvent];
  }, [ghostDraft, horizonVisibleEvents, quickCreateOpen]);

  const selectedEvent = useMemo(
    () =>
      selectedMergeKey
        ? horizonVisibleEvents.find((ev) => ev.mergeKey === selectedMergeKey) ?? null
        : null,
    [horizonVisibleEvents, selectedMergeKey],
  );

  // Close popover & clear stale selection whenever selected event leaves the visible horizon
  useEffect(() => {
    if (selectedMergeKey && activeRange && !selectedEvent) {
      setPopoverOpen(false);
      setSelectedMergeKey(null);
      setPinnedParticipationKey(null);
      setIsExplicitParticipationPin(false);
      setActiveParticipation(null);
    }
  }, [activeRange, selectedEvent, selectedMergeKey]);

  const defaultTargetAccountId = useMemo(
    () =>
      resolveDefaultWriteAccountId({
        soloAccountId: controls.effectiveSoloAccountId,
        manualAccountId: quickCreateAccountId,
        visibleAccounts: controls.visibleAccounts,
        orderedAccounts: controls.orderedAccounts,
      }),
    [
      controls.effectiveSoloAccountId,
      controls.orderedAccounts,
      controls.visibleAccounts,
      quickCreateAccountId,
    ],
  );

  const openQuickCreate = useCallback(
    (slotRange?: TimeSlotRange | null) => {
      quickCreateEpochRef.current += 1;
      closeTransientDialogs({ keepQuickCreate: true });
      setSlotsActive(false);
      setQuickCreateSubmitting(false);
      setQuickCreateError(null);
      setQuickCreateAccountId(null);
      setQuickCreateSubCalId(null);
      setQuickCreateSlot(slotRange ?? null);
      setQuickCreateOpen(true);
    },
    [closeTransientDialogs],
  );

  // Create Event handler: rethrows errors so QuickCreateBar retains draft & displays error
  const handleCreateSubmit = useCallback(
    async (
      request: CreateEventRequest,
      meta: { idempotencyKey: string },
    ) => {
      const submitEpoch = quickCreateEpochRef.current;
      setQuickCreateSubmitting(true);
      setQuickCreateError(null);

      const account = cache.accounts.find((a) => a.id === request.accountId);
      const subCal =
        cache.calendars.find((c) => c.id === request.subCalendarId) ??
        cache.calendars.find((c) => c.accountId === request.accountId && c.primary) ??
        cache.calendars.find((c) => c.accountId === request.accountId);

      const nowIso = new Date().toISOString();
      const tempId = `optimistic-${meta.idempotencyKey}`;
      const optimisticRecord: CalendarEventRecord = {
        id: tempId,
        accountId: request.accountId,
        subCalendarId: subCal?.id ?? request.subCalendarId ?? "primary",
        googleEventId: tempId,
        iCalUid: null,
        status: "confirmed",
        title: request.title,
        description: request.description ?? null,
        location:
          request.location ??
          (request.videoCallMode === "custom_url" && request.customConferenceUrl
            ? request.customConferenceUrl
            : null),
        htmlLink: null,
        conferenceUrl:
          request.videoCallMode === "custom_url" && request.customConferenceUrl
            ? request.customConferenceUrl
            : null,
        startIso: request.startIso,
        endIso: request.endIso,
        isAllDay: Boolean(request.isAllDay),
        timeZone: request.timeZone ?? primaryTimeZone,
        organizerEmail: account?.email ?? null,
        selfResponseStatus: "accepted",
        attendees: (request.attendeeEmails ?? []).map((email) => ({
          email,
          responseStatus: "needsAction",
        })),
        recurringEventId: null,
        etag: null,
        deletedAt: null,
        changeSeq: cache.cursor ?? "0",
        updatedAt: nowIso,
      };

      const mutation = cache.applyOptimisticEventUpsert(optimisticRecord);

      try {
        const res = await fetch("/api/events", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": meta.idempotencyKey,
          },
          body: JSON.stringify(request),
        });
        const data = (await res.json().catch(() => ({}))) as {
          event?: CalendarEventRecord;
          error?: string;
        };
        if (!res.ok || !data.event) {
          throw new Error(data.error || `Failed to create event (${res.status})`);
        }
        mutation.commit(data.event);
        showToast(`Created "${data.event.title}" on ${account?.shortLabel ?? "calendar"}`);
        void cache.pullDeltas();
        // Note: QuickCreateBar checks its own openEpochRef and invokes onClose() upon resolution.
      } catch (err) {
        mutation.rollback();
        const message = err instanceof Error ? err.message : "Failed to create event";
        if (quickCreateEpochRef.current === submitEpoch) {
          setQuickCreateError(message);
        } else {
          showToast(`Failed to create "${request.title || "event"}": ${message}`, "error");
        }
        // Rethrow so QuickCreateBar keeps the draft open and surfaces the error inline.
        throw err instanceof Error ? err : new Error(message);
      } finally {
        if (quickCreateEpochRef.current === submitEpoch) {
          setQuickCreateSubmitting(false);
        }
      }
    },
    [cache, primaryTimeZone, showToast],
  );

  // RSVP handler
  const handleRsvp = useCallback(
    async (
      eventId: string,
      accountId: string,
      responseStatus: RsvpResponseChoice,
    ) => {
      if (inFlightMutationEventIdsRef.current.has(eventId)) {
        showToast("Please wait for the current event update to finish");
        return;
      }
      const existing = cache.events.find((e) => e.id === eventId);
      const rsvpSiblings = existing
        ? findSiblingCachedEventRecords({
            targetRecord: existing,
            events: cache.events,
            calendars: cache.calendars,
            accounts: cache.accounts,
          })
        : [];
      const rsvpAffectedRecords = existing
        ? [existing, ...rsvpSiblings.map((s) => s.record)]
        : [];
      if (
        rsvpAffectedRecords.length > 0 &&
        hasInFlightConflictForRecords(rsvpAffectedRecords)
      ) {
        showToast("Please wait for the current event update to finish");
        return;
      }
      const releaseLocks = acquireInFlightMutationLocks([
        eventId,
        ...rsvpSiblings.map((s) => s.record.id),
      ]);
      const account = cache.accounts.find((a) => a.id === accountId);
      const mutation = existing
        ? cache.applyOptimisticEventUpsert({
            ...existing,
            selfResponseStatus: responseStatus,
            attendees: existing.attendees.map((att) =>
              att.self ||
              (account && att.email.toLowerCase() === account.email.toLowerCase())
                ? { ...att, responseStatus }
                : att,
            ),
            updatedAt: new Date().toISOString(),
          })
        : null;

      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (existing?.etag) {
          headers["If-Match"] = existing.etag;
        }
        const res = await fetch(`/api/events/${encodeURIComponent(eventId)}/rsvp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ accountId, responseStatus }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          event?: CalendarEventRecord;
          currentEvent?: CalendarEventRecord;
          error?: string;
        };
        if (!res.ok || !data.event) {
          if (data.currentEvent) {
            cache.applyOptimisticEventUpsert(data.currentEvent).commit(data.currentEvent);
          }
          throw new Error(data.error || `RSVP failed (${res.status})`);
        }
        mutation?.commit(data.event);
        const label =
          responseStatus === "accepted"
            ? "Yes"
            : responseStatus === "declined"
              ? "No"
              : "Maybe";
        showToast(`RSVP'd ${label}`);
        void cache.pullDeltas();
      } catch (err) {
        mutation?.rollback();
        showToast(err instanceof Error ? err.message : "Failed to update RSVP");
      } finally {
        releaseLocks();
      }
    },
    [acquireInFlightMutationLocks, cache, hasInFlightConflictForRecords, showToast],
  );

  // Open Edit Modal: loads only from target account's raw CalendarEventRecord, abort safely on disappeared copy
  const handleOpenEdit = useCallback(
    (
      event: MergedCalendarEvent,
      explicitParticipation?: MergedAccountParticipation | null,
      requirePinnedMatch = false,
    ) => {
      const target =
        explicitParticipation !== undefined
          ? explicitParticipation
          : resolveTargetParticipationFailClosed(
              event,
              requirePinnedMatch ? pinnedParticipationKey : null,
            );
      if (!target) {
        showToast("Selected calendar copy is no longer available");
        return;
      }
      if (!isWritableParticipationRole(target.accessRole)) {
        showToast("This calendar event is read-only");
        return;
      }
      const rawRecord = cache.events.find((e) => e.id === target.eventId);
      if (!rawRecord) {
        showToast("Selected calendar copy is no longer in local cache");
        return;
      }
      const editSiblings = findSiblingCachedEventRecords({
        targetRecord: rawRecord,
        events: cache.events,
        calendars: cache.calendars,
        accounts: cache.accounts,
      });
      if (
        hasInFlightConflictForRecords([
          rawRecord,
          ...editSiblings.map((s) => s.record),
        ])
      ) {
        showToast("Please wait for the current event update to finish");
        return;
      }
      editEpochRef.current += 1;
      const formState = createEditFormState({
        modalEpoch: editEpochRef.current,
        event,
        participation: target,
        rawRecord,
        timeZone: primaryTimeZone,
      });
      if (!formState) {
        showToast("This calendar event is read-only");
        return;
      }
      closeTransientDialogs();
      setEditVideoPrefs(loadVideoCallPreferences());
      setEditAttendeeHighlight(0);
      setEditDismissedAttendeeQuery(null);
      setEditModal(formState);
    },
    [
      cache.accounts,
      cache.calendars,
      cache.events,
      closeTransientDialogs,
      hasInFlightConflictForRecords,
      pinnedParticipationKey,
      primaryTimeZone,
      showToast,
    ],
  );

  const handleSaveEdit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!editModal) return;

      const diff = buildChangedUpdatePayload(editModal, primaryTimeZone);
      if ("error" in diff) {
        showToast(diff.error);
        return;
      }
      if (!diff.changed) {
        setEditModal(null);
        return;
      }

      const submitEpoch = editModal.modalEpoch;
      // Always read the latest cached record at submit time so retries after a 409 refresh carry the fresh etag.
      const liveExisting = cache.events.find((ev) => ev.id === editModal.eventId) ?? null;
      const siblingTargets =
        liveExisting && editModal.scope !== "following"
          ? findSiblingCachedEventRecords({
              targetRecord: liveExisting,
              events: cache.events,
              calendars: cache.calendars,
              accounts: cache.accounts,
            })
          : [];
      const editLockRecords = liveExisting
        ? [liveExisting, ...siblingTargets.map((s) => s.record)]
        : [];
      if (
        inFlightMutationEventIdsRef.current.has(editModal.eventId) ||
        (editLockRecords.length > 0 && hasInFlightConflictForRecords(editLockRecords))
      ) {
        showToast("Please wait for the current event update to finish");
        return;
      }

      const releaseLocks = acquireInFlightMutationLocks(
        [editModal.eventId, ...siblingTargets.map((s) => s.record.id)],
        collectRecurringSeriesLockKeys(editLockRecords),
      );
      setEditSubmitting(true);

      const nowIso = new Date().toISOString();
      const buildProjectedRecord = (
        base: CalendarEventRecord,
        accessRole?: string,
      ): CalendarEventRecord => {
        if (accessRole === "freeBusyReader") {
          return {
            ...base,
            title: "(No title)",
            startIso: diff.nextStartIso,
            endIso: diff.nextEndIso,
            isAllDay:
              diff.payload.isAllDay !== undefined ? diff.payload.isAllDay : base.isAllDay,
            updatedAt: nowIso,
          };
        }
        return {
          ...base,
          title: diff.payload.title ?? base.title,
          startIso: diff.nextStartIso,
          endIso: diff.nextEndIso,
          isAllDay:
            diff.payload.isAllDay !== undefined ? diff.payload.isAllDay : base.isAllDay,
          location:
            diff.payload.location !== undefined
              ? diff.payload.location || null
              : base.location,
          description:
            diff.payload.description !== undefined
              ? diff.payload.description || null
              : base.description,
          conferenceUrl:
            diff.payload.videoCallMode === "none"
              ? null
              : diff.payload.videoCallMode === "custom_url"
                ? (diff.payload.customConferenceUrl ?? null)
                : base.conferenceUrl,
          attendees:
            diff.payload.attendeeEmails !== undefined
              ? buildOptimisticEditedAttendees(
                  base,
                  diff.payload.attendeeEmails,
                  editModal.attendeeMetaByEmail,
                )
              : base.attendees,
          updatedAt: nowIso,
        };
      };

      const mutationGen = cache.getSyncGeneration();
      const mutationResetEpoch = cache.getResetEpoch();
      const { mutation, siblingMutations } = cache.batchMutations(() => ({
        mutation: liveExisting
          ? cache.applyOptimisticEventUpsert(buildProjectedRecord(liveExisting))
          : null,
        siblingMutations: siblingTargets.map(({ record, accessRole }) => ({
          id: record.id,
          handle: cache.applyOptimisticEventUpsert(buildProjectedRecord(record, accessRole)),
        })),
      }));

      let settledHandles = false;
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": editModal.idempotencyKey,
        };
        if (liveExisting?.etag) {
          headers["If-Match"] = liveExisting.etag;
        }
        const res = await fetch(
          `/api/events/${encodeURIComponent(editModal.eventId)}`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify(diff.payload),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          event?: CalendarEventRecord;
          updatedEvents?: CalendarEventRecord[];
          deletedEventIds?: string[];
          deletedChangeSeq?: string | null;
          currentEvent?: CalendarEventRecord;
          error?: string;
        };
        if (!res.ok || !data.event) {
          settledHandles = true;
          cache.batchMutations(() => {
            mutation?.rollback();
            for (const sib of siblingMutations) {
              sib.handle.rollback();
            }
            if (data.currentEvent) {
              cache.applyConfirmedServerChanges({
                expectedGeneration: mutationGen,
                expectedResetEpoch: mutationResetEpoch,
                upsertEvents: [data.currentEvent],
              });
            }
          });
          throw new Error(data.error || `Update failed (${res.status})`);
        }
        settledHandles = true;
        cache.batchMutations(() => {
          mutation?.commit(data.event);
          const returnedById = new Map(
            (data.updatedEvents ?? []).map((rec) => [rec.id, rec]),
          );
          const handledIds = new Set<string>();
          if (data.event) {
            handledIds.add(data.event.id);
          }
          for (const sib of siblingMutations) {
            const confirmedSibling = returnedById.get(sib.id);
            if (confirmedSibling) {
              sib.handle.commit(confirmedSibling);
              handledIds.add(sib.id);
            } else {
              sib.handle.rollback();
            }
          }
          const extraUpserts = (data.updatedEvents ?? []).filter(
            (rec) => !handledIds.has(rec.id),
          );
          const extraDeletes = data.deletedEventIds ?? [];
          if (extraUpserts.length > 0 || extraDeletes.length > 0) {
            cache.applyConfirmedServerChanges({
              expectedGeneration: mutationGen,
              expectedResetEpoch: mutationResetEpoch,
              upsertEvents: extraUpserts,
              deletedEventIds: extraDeletes,
              deletedChangeSeq: data.deletedChangeSeq ?? data.event?.changeSeq ?? null,
            });
          }
        });
        setEditModal((current) =>
          current && current.modalEpoch === submitEpoch ? null : current,
        );
        showToast("Event updated");
        void cache.pullDeltas();
      } catch (err) {
        if (!settledHandles) {
          cache.batchMutations(() => {
            mutation?.rollback();
            for (const sib of siblingMutations) {
              sib.handle.rollback();
            }
          });
        }
        showToast(err instanceof Error ? err.message : "Failed to update event");
      } finally {
        releaseLocks();
        if (editEpochRef.current === submitEpoch) {
          setEditSubmitting(false);
        }
      }
    },
    [
      acquireInFlightMutationLocks,
      cache,
      editModal,
      hasInFlightConflictForRecords,
      primaryTimeZone,
      showToast,
    ],
  );

  // Delete Event handler: abort safely if pinned participation copy disappeared on sync.
  const handleDeleteEvent = useCallback(
    async (
      event: MergedCalendarEvent,
      explicitParticipation?: MergedAccountParticipation | null,
      requirePinnedMatch = false,
    ) => {
      const target =
        explicitParticipation !== undefined
          ? explicitParticipation
          : resolveTargetParticipationFailClosed(
              event,
              requirePinnedMatch ? pinnedParticipationKey : null,
            );
      if (!target) {
        showToast("Selected calendar copy is no longer available");
        return;
      }
      if (!isWritableParticipationRole(target.accessRole)) {
        showToast("Cannot delete read-only calendar event");
        return;
      }
      const existing = cache.events.find((e) => e.id === target.eventId);
      const siblingDeleteTargets = existing
        ? findSiblingCachedEventRecords({
            targetRecord: existing,
            events: cache.events,
            calendars: cache.calendars,
            accounts: cache.accounts,
          })
        : [];
      const deleteLockRecords = existing
        ? [existing, ...siblingDeleteTargets.map((s) => s.record)]
        : [];
      if (
        inFlightMutationEventIdsRef.current.has(target.eventId) ||
        (deleteLockRecords.length > 0 && hasInFlightConflictForRecords(deleteLockRecords))
      ) {
        showToast("Please wait for the current event update to finish");
        return;
      }
      const releaseLocks = acquireInFlightMutationLocks(
        [target.eventId, ...siblingDeleteTargets.map((s) => s.record.id)],
        collectRecurringSeriesLockKeys(deleteLockRecords),
      );
      setPopoverOpen(false);
      if (selectedMergeKey === event.mergeKey) {
        setSelectedMergeKey(null);
        setPinnedParticipationKey(null);
        setIsExplicitParticipationPin(false);
        setActiveParticipation(null);
      }
      const mutationGen = cache.getSyncGeneration();
      const mutationResetEpoch = cache.getResetEpoch();
      const { mutation, siblingDeleteMutations } = cache.batchMutations(() => ({
        mutation: cache.applyOptimisticEventDelete(target.eventId),
        siblingDeleteMutations: siblingDeleteTargets.map(({ record }) => ({
          id: record.id,
          handle: cache.applyOptimisticEventDelete(record.id),
        })),
      }));
      let settledHandles = false;
      try {
        const headers: Record<string, string> = {};
        if (existing?.etag) {
          headers["If-Match"] = existing.etag;
        }
        const res = await fetch(
          `/api/events/${encodeURIComponent(target.eventId)}?scope=single`,
          {
            method: "DELETE",
            headers,
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          deletedEventIds?: string[];
          changeSeq?: string;
          currentEvent?: CalendarEventRecord;
        };
        if (!res.ok) {
          settledHandles = true;
          cache.batchMutations(() => {
            mutation.rollback();
            for (const sib of siblingDeleteMutations) {
              sib.handle.rollback();
            }
            if (data.currentEvent) {
              cache.applyConfirmedServerChanges({
                expectedGeneration: mutationGen,
                expectedResetEpoch: mutationResetEpoch,
                upsertEvents: [data.currentEvent],
              });
            }
          });
          throw new Error(data.error || `Delete failed (${res.status})`);
        }
        settledHandles = true;
        cache.batchMutations(() => {
          mutation.commit(data.changeSeq);
          const confirmedDeletedSet = new Set(data.deletedEventIds ?? [target.eventId]);
          const handledIds = new Set<string>([target.eventId]);
          for (const sib of siblingDeleteMutations) {
            if (confirmedDeletedSet.has(sib.id)) {
              sib.handle.commit(data.changeSeq);
              handledIds.add(sib.id);
            } else {
              sib.handle.rollback();
            }
          }
          const extraDeletedIds = (data.deletedEventIds ?? []).filter(
            (deletedId) => !handledIds.has(deletedId),
          );
          if (extraDeletedIds.length > 0) {
            cache.applyConfirmedServerChanges({
              expectedGeneration: mutationGen,
              expectedResetEpoch: mutationResetEpoch,
              deletedEventIds: extraDeletedIds,
              deletedChangeSeq: data.changeSeq ?? null,
            });
          }
        });
        showToast(`Deleted "${existing?.title ?? event.title}"`);
        void cache.pullDeltas();
      } catch (err) {
        if (!settledHandles) {
          cache.batchMutations(() => {
            mutation.rollback();
            for (const sib of siblingDeleteMutations) {
              sib.handle.rollback();
            }
          });
        }
        showToast(err instanceof Error ? err.message : "Failed to delete event");
      } finally {
        releaseLocks();
      }
    },
    [
      acquireInFlightMutationLocks,
      cache,
      hasInFlightConflictForRecords,
      pinnedParticipationKey,
      selectedMergeKey,
      showToast,
    ],
  );

  // Drag-and-drop start gate: resolves authoritative target copy & baseline snapshot once pointer passes 5px threshold
  const handleCanStartEventDrag = useCallback(
    (
      event: MergedCalendarEvent,
      timeGridSurface?: "timed" | "banner",
    ): EventDragStartCheckResult<EventDragBaseline> => {
      const targetResult = resolveEventDragTarget({
        event,
        expectedTimeGridSurface: timeGridSurface,
        events: cache.events,
        accounts: cache.accounts,
        calendars: cache.calendars,
        selectedMergeKey,
        pinnedParticipationKey,
        isExplicitParticipationPin,
        inFlightEventIds: inFlightMutationEventIdsRef.current,
        inFlightSeriesKeys: inFlightSeriesKeysRef.current,
        ghostMergeKey: GHOST_MERGE_KEY,
      });
      if (!targetResult.ok) {
        return {
          ok: false,
          silent: targetResult.silent,
          message: targetResult.message,
        };
      }
      return {
        ok: true,
        baseline: targetResult.baseline,
      };
    },
    [
      cache.accounts,
      cache.calendars,
      cache.events,
      isExplicitParticipationPin,
      pinnedParticipationKey,
      selectedMergeKey,
    ],
  );

  const handleEventDragActiveChange = useCallback((active: boolean) => {
    setIsEventDragActive(active);
    if (active) {
      setPopoverOpen(false);
    }
  }, []);

  const handleCancelEventDrag = useCallback(() => {
    cancelActiveGridDragRef.current?.();
    setIsEventDragActive(false);
  }, []);

  // Drag-and-drop drop commit: validates live record ETag/timing & recurring collision, applies atomic optimistic move + selection sync, and settles PATCH
  const handleEventDrop = useCallback(
    async (payload: EventDragDropPayload<EventDragBaseline>) => {
      const baseline = payload.baseline as DragTargetBaselineSnapshot;
      const validation = validateEventDragCommit({
        baseline,
        nextStartIso: payload.nextStartIso,
        nextEndIso: payload.nextEndIso,
        events: cache.events,
        accounts: cache.accounts,
        calendars: cache.calendars,
        inFlightEventIds: inFlightMutationEventIdsRef.current,
        inFlightSeriesKeys: inFlightSeriesKeysRef.current,
      });
      if (!validation.ok) {
        showToast(validation.message);
        return;
      }

      const { liveRecord, siblings, affectedIds, seriesKeys } = validation;
      if (
        payload.nextStartIso === liveRecord.startIso &&
        payload.nextEndIso === liveRecord.endIso
      ) {
        return;
      }

      const releaseLocks = acquireInFlightMutationLocks(affectedIds, seriesKeys);
      let retainedGuard: UnreconciledMoveLockGuard | null = null;
      const nowIso = new Date().toISOString();
      const idempotencyKey = createClientIdempotencyKey();
      const mutationGen = cache.getSyncGeneration();
      const mutationResetEpoch = cache.getResetEpoch();

      const buildMovedRecord = (
        base: CalendarEventRecord,
        accessRole?: string,
      ): CalendarEventRecord => {
        if (accessRole === "freeBusyReader") {
          return {
            ...base,
            title: "(No title)",
            startIso: payload.nextStartIso,
            endIso: payload.nextEndIso,
            updatedAt: nowIso,
          };
        }
        return {
          ...base,
          startIso: payload.nextStartIso,
          endIso: payload.nextEndIso,
          updatedAt: nowIso,
        };
      };

      const originalMergeKey = resolveSurvivingSelectionMergeKey(liveRecord);
      const optimisticRecord = buildMovedRecord(liveRecord);
      const optimisticMergeKey = resolveSurvivingSelectionMergeKey(optimisticRecord);
      const movedParticipation = baseline.participation;

      const { mutation, siblingMutations } = runAtomicUiCommit(() =>
        cache.batchMutations(() => {
          const primaryHandle = cache.applyOptimisticEventUpsert(optimisticRecord);
          const siblingHandles = siblings.map(({ record, accessRole }) => ({
            id: record.id,
            handle: cache.applyOptimisticEventUpsert(
              buildMovedRecord(record, accessRole),
            ),
          }));
          setPopoverOpen(false);
          setSelectedMergeKey(optimisticMergeKey);
          setFocusedMergeKey(optimisticMergeKey);
          setActiveParticipation(movedParticipation);
          setPinnedParticipationKey(baseline.participationKey);
          setIsExplicitParticipationPin(baseline.isExplicitPin);
          return {
            mutation: primaryHandle,
            siblingMutations: siblingHandles,
          };
        }),
      );

      const transitionSelectionFromOptimistic = (nextKey: string | null) => {
        if (!optimisticMergeKey) return;
        setSelectedMergeKey((curr) => {
          if (curr !== optimisticMergeKey) return curr;
          if (nextKey === null) {
            setPopoverOpen(false);
            setPinnedParticipationKey(null);
            setIsExplicitParticipationPin(false);
            setActiveParticipation(null);
          }
          return nextKey;
        });
        setFocusedMergeKey((curr) => (curr === optimisticMergeKey ? nextKey : curr));
      };

      let settledHandles = false;
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        };
        if (liveRecord.etag) {
          headers["If-Match"] = liveRecord.etag;
        }
        const patchBody: {
          startIso: string;
          endIso: string;
          scope?: "single";
        } = {
          startIso: payload.nextStartIso,
          endIso: payload.nextEndIso,
          ...(liveRecord.recurringEventId ? { scope: "single" } : {}),
        };

        const res = await fetch(
          `/api/events/${encodeURIComponent(liveRecord.id)}`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify(patchBody),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          event?: CalendarEventRecord;
          updatedEvents?: CalendarEventRecord[];
          deletedEventIds?: string[];
          deletedChangeSeq?: string | null;
          currentEvent?: CalendarEventRecord;
          error?: string;
        };

        if (!res.ok || !data.event) {
          settledHandles = true;
          const deletedConflict =
            res.status === 404 || (res.status === 409 && !data.currentEvent);
          const survivingMergeKey = data.currentEvent
            ? resolveSurvivingSelectionMergeKey(data.currentEvent)
            : deletedConflict
              ? null
              : originalMergeKey;

          runAtomicUiCommit(() => {
            cache.batchMutations(() => {
              mutation.rollback();
              for (const sib of siblingMutations) {
                sib.handle.rollback();
              }
              if (data.currentEvent) {
                cache.applyConfirmedServerChanges({
                  expectedGeneration: mutationGen,
                  expectedResetEpoch: mutationResetEpoch,
                  upsertEvents: [data.currentEvent],
                });
              }
              transitionSelectionFromOptimistic(survivingMergeKey);
            });
          });

          if (res.status === 409 && !data.currentEvent) {
            const deltas = await cache.pullDeltas();
            const tombstoneApplied =
              deltas !== null &&
              !cache.getLiveSnapshot().events.some((e) => e.id === liveRecord.id);
            if (!tombstoneApplied) {
              retainedGuard = {
                kind: "pending-tombstone",
                accountId: liveRecord.accountId,
                eventId: liveRecord.id,
                postFailureVerifiedSyncSeq: cache.getVerifiedAccountSyncSeq(
                  liveRecord.accountId,
                ),
                resetEpoch: mutationResetEpoch,
              };
            }
          } else if (res.status === 404 || res.status >= 500 || res.ok) {
            const reconciled = await cache.reconcileAccount(liveRecord.accountId);
            if (!reconciled) {
              retainedGuard = {
                kind: "uncertain-sync",
                accountId: liveRecord.accountId,
                eventId: liveRecord.id,
                postFailureVerifiedSyncSeq: cache.getVerifiedAccountSyncSeq(
                  liveRecord.accountId,
                ),
                resetEpoch: mutationResetEpoch,
              };
            }
          }

          throw new Error(data.error || `Failed to move event (${res.status})`);
        }

        settledHandles = true;
        const confirmedEvent = data.event;
        const confirmedMergeKey = resolveSurvivingSelectionMergeKey(confirmedEvent);

        runAtomicUiCommit(() => {
          cache.batchMutations(() => {
            mutation.commit(confirmedEvent);
            const returnedById = new Map(
              (data.updatedEvents ?? []).map((rec) => [rec.id, rec]),
            );
            const handledIds = new Set<string>([confirmedEvent.id]);
            for (const sib of siblingMutations) {
              const confirmedSibling = returnedById.get(sib.id);
              if (confirmedSibling) {
                sib.handle.commit(confirmedSibling);
                handledIds.add(sib.id);
              } else {
                sib.handle.rollback();
              }
            }
            const extraUpserts = (data.updatedEvents ?? []).filter(
              (rec) => !handledIds.has(rec.id),
            );
            const extraDeletes = data.deletedEventIds ?? [];
            if (extraUpserts.length > 0 || extraDeletes.length > 0) {
              cache.applyConfirmedServerChanges({
                expectedGeneration: mutationGen,
                expectedResetEpoch: mutationResetEpoch,
                upsertEvents: extraUpserts,
                deletedEventIds: extraDeletes,
                deletedChangeSeq:
                  data.deletedChangeSeq ?? confirmedEvent.changeSeq ?? null,
              });
            }
            if (confirmedMergeKey !== optimisticMergeKey) {
              transitionSelectionFromOptimistic(confirmedMergeKey);
            }
          });
        });

        showToast(`Moved "${confirmedEvent.title || payload.event.title || "event"}"`);
        void cache.pullDeltas();
      } catch (err) {
        if (!settledHandles) {
          runAtomicUiCommit(() => {
            cache.batchMutations(() => {
              mutation.rollback();
              for (const sib of siblingMutations) {
                sib.handle.rollback();
              }
              transitionSelectionFromOptimistic(originalMergeKey);
            });
          });
          // Provider acceptance is uncertain when a network error occurs mid-request; hold locks through verified account sync.
          const reconciled = await cache.reconcileAccount(liveRecord.accountId);
          if (!reconciled) {
            retainedGuard = {
              kind: "uncertain-sync",
              accountId: liveRecord.accountId,
              eventId: liveRecord.id,
              postFailureVerifiedSyncSeq: cache.getVerifiedAccountSyncSeq(
                liveRecord.accountId,
              ),
              resetEpoch: mutationResetEpoch,
            };
          }
        }
        showToast(
          err instanceof Error ? err.message : "Failed to move event",
          "error",
        );
      } finally {
        if (retainedGuard) {
          unreconciledGuardsRef.current.push({
            ...retainedGuard,
            release: releaseLocks,
          });
        } else {
          releaseLocks();
        }
      }
    },
    [acquireInFlightMutationLocks, cache, showToast],
  );

  // Active overlay priority for Vimcal keyboard controller
  const activeOverlay: ActiveOverlay = useMemo(() => {
    if (editModal || tzPickerOpen || accountSettingsOpen || monthOverflowOpen) {
      return "external-modal";
    }
    if (commandCenterOpen) return "command-center";
    if (themeGalleryOpen) return "theme-gallery";
    if (searchOpen) return "search";
    if (shortcutHudOpen) return "shortcut-hud";
    if (quickCreateOpen) return "quick-create";
    if (popoverOpen && selectedEvent) return "event-popover";
    if (slotsActive) return "slots";
    return "none";
  }, [
    accountSettingsOpen,
    commandCenterOpen,
    editModal,
    monthOverflowOpen,
    popoverOpen,
    quickCreateOpen,
    searchOpen,
    selectedEvent,
    shortcutHudOpen,
    slotsActive,
    themeGalleryOpen,
    tzPickerOpen,
  ]);

  const latestViewContextRef = useRef({
    isClientMounted,
    viewMode,
    activeRange,
    activeOverlay,
    selectedMergeKey,
    isEventDragActive,
  });
  latestViewContextRef.current = {
    isClientMounted,
    viewMode,
    activeRange,
    activeOverlay,
    selectedMergeKey,
    isEventDragActive,
  };

  const syncTodayKeyAndRollover = useCallback(() => {
    const nowMs = Date.now();
    const nextKey = formatDateKeyInTimeZone(nowMs, primaryTimeZone);
    const prevKey = prevTodayKeyRef.current;
    if (prevKey === nextKey) {
      return;
    }
    prevTodayKeyRef.current = nextKey;
    setTodayKey(nextKey);

    const ctx = latestViewContextRef.current;
    if (
      shouldAdvanceHorizonOnDayRollover({
        prevTodayKey: prevKey,
        nextTodayKey: nextKey,
        activeRange: ctx.activeRange,
        hasActiveOverlay: ctx.activeOverlay !== "none",
      })
    ) {
      setAnchorDate(new Date(nowMs));
    }
    if (ctx.activeOverlay === "none" && ctx.viewMode !== "month") {
      requestScrollToCurrentTime("if-out-of-view");
    }
  }, [primaryTimeZone, requestScrollToCurrentTime]);

  useEffect(() => {
    if (!isClientMounted) return;
    syncTodayKeyAndRollover();
    const timer = window.setInterval(syncTodayKeyAndRollover, 60_000);
    return () => window.clearInterval(timer);
  }, [isClientMounted, syncTodayKeyAndRollover]);

  useEffect(() => {
    if (!isClientMounted || typeof window === "undefined") return;

    const clearGridPointerDown = () => {
      isGridPointerDownRef.current = false;
    };

    let pendingRafId: number | null = null;
    const cancelPendingRaf = () => {
      if (pendingRafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(pendingRafId);
        pendingRafId = null;
      }
    };

    const runAppViewedCheck = () => {
      syncTodayKeyAndRollover();
      const ctx = latestViewContextRef.current;
      if (
        shouldScrollCurrentTimeOnAppView({
          isClientMounted: ctx.isClientMounted,
          viewMode: ctx.viewMode,
          activeOverlay: ctx.activeOverlay,
          selectedMergeKey: ctx.selectedMergeKey,
          isGridPointerDown: isGridPointerDownRef.current || ctx.isEventDragActive,
        })
      ) {
        requestScrollToCurrentTime("if-out-of-view");
      }
    };

    const scheduleDeferredAppViewedCheck = () => {
      cancelPendingRaf();
      if (typeof window.requestAnimationFrame === "function") {
        pendingRafId = window.requestAnimationFrame(() => {
          pendingRafId = null;
          runAppViewedCheck();
        });
      } else {
        runAppViewedCheck();
      }
    };

    const onVisibilityChange = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        scheduleDeferredAppViewedCheck();
      }
    };

    window.addEventListener("pointerup", clearGridPointerDown, true);
    window.addEventListener("pointercancel", clearGridPointerDown, true);
    window.addEventListener("blur", clearGridPointerDown);
    window.addEventListener("focus", scheduleDeferredAppViewedCheck);
    window.addEventListener("pageshow", scheduleDeferredAppViewedCheck);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unsubDesktopShown = window.davecalDesktop?.onWindowShown?.(() => {
      scheduleDeferredAppViewedCheck();
    });

    return () => {
      cancelPendingRaf();
      window.removeEventListener("pointerup", clearGridPointerDown, true);
      window.removeEventListener("pointercancel", clearGridPointerDown, true);
      window.removeEventListener("blur", clearGridPointerDown);
      window.removeEventListener("focus", scheduleDeferredAppViewedCheck);
      window.removeEventListener("pageshow", scheduleDeferredAppViewedCheck);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubDesktopShown?.();
    };
  }, [isClientMounted, requestScrollToCurrentTime, syncTodayKeyAndRollover]);

  useVimcalKeyboard({
    enabled: isClientMounted,
    viewMode,
    nDays,
    anchorDate,
    timeZone: primaryTimeZone,
    // Only pass events visible in the active grid horizon so j/k/y/n/m/Delete never hit off-screen weeks.
    visibleEvents: horizonVisibleEvents,
    accounts: controls.orderedAccounts,
    focusedMergeKey,
    selectedMergeKey,
    preferredRsvpAccountId: activeParticipation?.accountId ?? null,
    preferredRsvpEventId: activeParticipation?.eventId ?? null,
    preferredRsvpSubCalendarId: activeParticipation?.subCalendarId ?? null,
    activeOverlay,
    isModalOpen: Boolean(
      editModal || tzPickerOpen || accountSettingsOpen || monthOverflowOpen,
    ),
    isSlotsActive: slotsActive,
    isEventDragActive,
    isPointerGestureActive: () => isGridPointerDownRef.current,
    onCancelEventDrag: handleCancelEventDrag,
    onStepPeriod: (nextDate) => setAnchorDate(nextDate),
    onFocusEvent: (ev) => {
      setFocusedMergeKey(ev.mergeKey);
      setSelectedMergeKey((prev) => {
        if (prev !== ev.mergeKey) {
          setPinnedParticipationKey(null);
          setIsExplicitParticipationPin(false);
          setActiveParticipation(null);
        }
        return ev.mergeKey;
      });
    },
    onToday: handleJumpToToday,
    onSetView: (mode, nextNDays) => setViewMode(mode, nextNDays),
    onOpenQuickCreate: () => openQuickCreate(null),
    onToggleSlots: () => {
      closeTransientDialogs();
      if (viewMode === "month") {
        setViewModeState("week");
      }
      setSlotsActive((prev) => !prev);
    },
    onExitSlots: () => {
      if (tzPickerOpen) {
        setTzPickerOpen(false);
        return;
      }
      if (slotsSession.hasActiveDrag()) {
        slotsSession.cancelPointerDrag();
        return;
      }
      slotsSession.exit();
    },
    onToggleTimezoneGutter: handleToggleTimezoneGutter,
    onOpenSearch: () => {
      closeTransientDialogs();
      setSearchOpen(true);
    },
    onCloseSearch: () => setSearchOpen(false),
    onJoinMeeting: ({ url }) => void handleOpenMeetingUrl(url),
    onNoMeetingLink: () => {
      // Fallback: check active/upcoming meetings across all visible accounts (outside current scrolled horizon)
      const fallback = resolveJoinableMeeting(mergedEvents, selectedEvent);
      if (fallback) {
        void handleOpenMeetingUrl(fallback.url);
      } else {
        showToast("No upcoming video call link found");
      }
    },
    onRsvpEvent: ({ mergeKey, accountId, eventId, responseStatus }) => {
      const targetEv = horizonVisibleEvents.find((e) => e.mergeKey === mergeKey);
      if (!targetEv) return;
      if (
        pinnedParticipationKey !== null &&
        !resolveTargetParticipationFailClosed(targetEv, pinnedParticipationKey)
      ) {
        showToast("Selected calendar copy is no longer available");
        return;
      }
      void handleRsvp(eventId, accountId, responseStatus);
    },
    onOpenEvent: (ev) => selectEventForInspection(ev, null),
    onEditEvent: (ev) => handleOpenEdit(ev, undefined, true),
    onDeleteEvent: (ev) => void handleDeleteEvent(ev, undefined, true),
    onToggleShortcutHud: () => {
      const next = !shortcutHudOpen;
      closeTransientDialogs();
      setShortcutHudOpen(next);
    },
    onCloseShortcutHud: () => setShortcutHudOpen(false),
    onToggleThemeGallery: () => {
      if (themeGalleryOpen) {
        closeThemeGalleryWithRevert();
      } else {
        openThemeGallery(
          typeof document !== "undefined" && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : themeButtonRef.current,
        );
      }
    },
    onCloseThemeGallery: closeThemeGalleryWithRevert,
    onToggleCommandCenter: () => {
      const next = !commandCenterOpen;
      closeTransientDialogs();
      setCommandCenterOpen(next);
    },
    onCloseCommandCenter: () => setCommandCenterOpen(false),
    onClearSelection: () => {
      setPopoverOpen(false);
      setSelectedMergeKey(null);
      setPinnedParticipationKey(null);
      setIsExplicitParticipationPin(false);
      setActiveParticipation(null);
    },
    onClearFocus: () => setFocusedMergeKey(null),
    onToggleAccount: (accountId) => controls.toggleAccount(accountId),
    onSoloAccount: (accountId) => controls.soloAccount(accountId),
    onShowAllAccounts: () => void controls.showAllAccounts(),
    onSync: () => void handleSyncNow(),
  });

  const referenceDateYmd =
    activeRange?.anchorDateKey ?? SSR_FALLBACK_ANCHOR.toISOString().slice(0, 10);
  const activeRangeLabel = useMemo(() => {
    if (!isClientMounted || !activeRange || activeRange.days.length === 0) return "";
    if (activeRange.mode === "month") {
      const midDay = activeRange.days.find((d) => d.isCurrentMonth) ?? activeRange.days[0];
      return `${midDay.monthShort} ${midDay.dateKey.slice(0, 4)}`;
    }
    const first = activeRange.days[0];
    const last = activeRange.days[activeRange.days.length - 1];
    if (first.dateKey === last.dateKey) {
      return `${first.fullLabel}, ${first.dateKey.slice(0, 4)}`;
    }
    if (first.monthShort === last.monthShort) {
      return `${first.monthShort} ${first.dayNumber} – ${last.dayNumber}, ${last.dateKey.slice(0, 4)}`;
    }
    return `${first.monthShort} ${first.dayNumber} – ${last.monthShort} ${last.dayNumber}, ${last.dateKey.slice(0, 4)}`;
  }, [activeRange, isClientMounted]);

  const gutterOverlap = useMemo(
    () =>
      timezoneGutterOpen
        ? computeWorkingHourOverlap(activeZonesForSlots, referenceDateYmd)
        : undefined,
    [activeZonesForSlots, referenceDateYmd, timezoneGutterOpen],
  );

  const editAccountColorHex = editModal
    ? controls.orderedAccounts.find((a) => a.id === editModal.participation.accountId)
        ?.colorHex ?? editModal.participation.colorHex
    : null;
  const editAccountIndicator =
    editModal && editAccountColorHex
      ? resolveAccountIndicatorColors(
          theme.activeSpec,
          editAccountColorHex,
          theme.activeSpec.canvas.panelBg,
        )
      : null;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--dc-app-bg)] text-[var(--dc-app-ink)]">
      {/* Top Toolbar: macOS traffic-light safe inset + Horizon Nav + Quick Actions */}
      <header className="flex shrink-0 flex-col border-b border-[var(--dc-header-border)] bg-[var(--dc-header-bg)] text-[var(--dc-header-ink)]">
        <div className="app-drag-region flex items-center justify-between gap-2 px-4 pt-2.5 pb-2 pl-20">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="hidden shrink-0 text-sm font-semibold tracking-tight text-[var(--dc-header-ink)] lg:inline">
              davecal
            </span>
            <div className="app-no-drag flex shrink-0 items-center rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] p-0.5">
              <button
                type="button"
                onClick={() =>
                  setAnchorDate((d) =>
                    stepAnchorDate(d, viewMode, -1, { nDays, timeZone: primaryTimeZone }),
                  )
                }
                title="Previous period (h)"
                className="dc-header-focusable rounded px-2 py-1 text-xs text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
              >
                ←
              </button>
              <button
                type="button"
                onClick={handleJumpToToday}
                title="Jump to Today (t)"
                className="dc-header-focusable rounded px-2.5 py-1 text-xs font-medium text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() =>
                  setAnchorDate((d) =>
                    stepAnchorDate(d, viewMode, 1, { nDays, timeZone: primaryTimeZone }),
                  )
                }
                title="Next period (l)"
                className="dc-header-focusable rounded px-2 py-1 text-xs text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
              >
                →
              </button>
            </div>
            <h1
              title={activeRangeLabel}
              className="min-w-0 truncate text-sm font-semibold text-[var(--dc-header-ink)]"
            >
              {activeRangeLabel}
            </h1>
          </div>

          <div className="app-no-drag flex shrink-0 items-center gap-1 whitespace-nowrap xl:gap-2">
            {/* View Switcher */}
            <div className="flex items-center rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] p-0.5 text-xs">
              {(
                [
                  { label: "Day", mode: "day", keyHint: "D" },
                  { label: `${nDays}D`, mode: "nday", keyHint: String(nDays) },
                  { label: "Week", mode: "week", keyHint: "W" },
                  { label: "Month", mode: "month", keyHint: "M" },
                ] as const
              ).map((item) => {
                const active = viewMode === item.mode;
                return (
                  <button
                    key={item.mode}
                    type="button"
                    onClick={() => setViewMode(item.mode)}
                    title={`${item.label} view (${item.keyHint})`}
                    className={`dc-header-focusable rounded-md px-2 py-1 font-medium transition xl:px-2.5 ${
                      active
                        ? "bg-[var(--dc-tab-active-bg)] text-[var(--dc-tab-active-ink)] shadow-sm"
                        : "text-[var(--dc-header-ink)] opacity-85 hover:bg-[var(--dc-header-ctrl-hover-bg)] hover:opacity-100"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => openQuickCreate(null)}
              title="Quick create event (c)"
              className="dc-header-focusable inline-flex items-center gap-1 rounded-lg bg-[var(--dc-cta-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--dc-cta-ink)] transition hover:opacity-90"
            >
              <span>+ Event</span>
              <kbd className="hidden rounded bg-black/20 px-1 font-mono text-[10px] opacity-90 xl:inline">
                C
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => {
                closeTransientDialogs();
                if (viewMode === "month") setViewModeState("week");
                setSlotsActive((s) => !s);
              }}
              title="Drag-to-copy availability Slots (a)"
              className={`dc-header-focusable inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition xl:px-2.5 ${
                slotsActive
                  ? "border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] text-[var(--dc-slot-ink)]"
                  : "border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
              }`}
            >
              <span>Slots</span>
              <kbd className="hidden font-mono text-[10px] opacity-75 xl:inline">A</kbd>
            </button>

            <button
              type="button"
              onClick={handleToggleTimezoneGutter}
              title="Toggle multi-timezone gutter (z)"
              className={`dc-header-focusable inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition xl:px-2.5 ${
                timezoneGutterOpen
                  ? "border-[var(--dc-header-ctrl-border)] bg-[var(--dc-tab-active-bg)] text-[var(--dc-tab-active-ink)]"
                  : "border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
              }`}
            >
              <span>TZ</span>
              <kbd className="hidden font-mono text-[10px] opacity-75 xl:inline">Z</kbd>
            </button>

            <button
              type="button"
              aria-label="Search events"
              onClick={() => {
                closeTransientDialogs();
                setSearchOpen(true);
              }}
              title="Instant search (s or /)"
              className="dc-header-focusable inline-flex items-center gap-1 rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] px-2 py-1 text-xs font-medium text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)] xl:px-2.5"
            >
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                className="h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
              >
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" strokeLinecap="round" />
              </svg>
              <span className="hidden lg:inline">Search</span>
              <kbd className="hidden font-mono text-[10px] opacity-75 xl:inline">S</kbd>
            </button>

            <button
              ref={themeButtonRef}
              type="button"
              data-testid="theme-gallery-trigger"
              aria-label={
                theme.isHydrated
                  ? `Color edition (${theme.activeSpec.code} · ${theme.activeSpec.name})`
                  : "Color edition gallery"
              }
              aria-haspopup="dialog"
              aria-expanded={themeGalleryOpen}
              onClick={(e) => {
                if (e.altKey) {
                  const swapped = theme.swapPinnedTheme();
                  const nextSpec = getVariantSpec(swapped.nextActive);
                  showToast(`Switched to ${nextSpec.code} · ${nextSpec.name}`);
                  return;
                }
                if (themeGalleryOpen) {
                  closeThemeGalleryWithRevert();
                } else {
                  openThemeGallery(e.currentTarget);
                }
              }}
              title={
                theme.isHydrated
                  ? `Theme Gallery: ${theme.activeSpec.code} · ${theme.activeSpec.name} (⇧T) · Option-click to swap with ${theme.pinnedSpec.code}`
                  : "Theme Gallery (⇧T) · Option-click to swap pinned theme"
              }
              className="dc-header-focusable inline-flex items-center gap-1.5 rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] px-2 py-1 text-xs font-semibold text-[var(--dc-header-ink)] transition hover:bg-[var(--dc-header-ctrl-hover-bg)]"
            >
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full border"
                style={{
                  backgroundColor: "var(--dc-theme-swatch-core)",
                  borderColor: "var(--dc-theme-swatch-ring)",
                }}
              />
              <span className="dc-theme-code-label font-mono text-[11px] leading-none" />
            </button>

            <button
              type="button"
              onClick={() => {
                closeTransientDialogs();
                setCommandCenterOpen(true);
              }}
              title="Command Center (⌘K)"
              className="dc-header-focusable inline-flex items-center gap-1 rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] px-2 py-1 text-xs font-medium text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)] xl:px-2.5"
            >
              <span>⌘K</span>
            </button>

            <button
              type="button"
              onClick={() => {
                closeTransientDialogs();
                setShortcutHudOpen(true);
              }}
              title="Keyboard shortcuts cheat sheet (F)"
              className="dc-header-focusable inline-flex items-center gap-1 rounded-lg border border-[var(--dc-header-ctrl-border)] bg-[var(--dc-header-ctrl-bg)] px-2 py-1 text-xs font-medium text-[var(--dc-header-ink)] hover:bg-[var(--dc-header-ctrl-hover-bg)]"
            >
              <kbd className="font-mono text-[11px]">F</kbd>
            </button>
          </div>
        </div>

        {/* Account Identity, Color Coding & Toggle/Solo Bar */}
        <AccountBar
          accounts={controls.orderedAccounts}
          calendars={cache.calendars}
          soloAccountId={controls.effectiveSoloAccountId}
          isSyncing={cache.isSyncing}
          lastSyncedAt={cache.lastSyncedAt}
          syncError={cache.syncError ?? controls.actionError}
          variantSpec={theme.activeSpec}
          dismissSeq={dismissPopoversSeq}
          onOpenAccountChange={setAccountSettingsOpen}
          onToggleAccount={controls.toggleAccount}
          onSoloAccount={controls.soloAccount}
          onShowAllAccounts={() => void controls.showAllAccounts()}
          onPatchAccount={controls.patchAccount}
          onSync={handleSyncNow}
          onAddAccount={handleAddAccount}
          onReconnectAccount={handleReconnectAccount}
          enableGlobalShortcuts={false}
          className="border-t border-[var(--dc-header-border)] px-4 py-1.5"
        />
      </header>

      {/* Main Unified Calendar Grid (with TimezoneGutter & SlotsOverlay) */}
      <main
        onPointerDownCapture={() => {
          isGridPointerDownRef.current = true;
        }}
        className="relative flex min-h-0 flex-1 overflow-hidden"
      >
        {cache.isHydrated && cache.accounts.length === 0 ? (
          <div className="pointer-events-none absolute inset-x-0 top-6 z-20 flex justify-center">
            <div className="pointer-events-auto flex items-center gap-3 rounded-xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] px-4 py-2.5 text-[var(--dc-panel-ink)] shadow-xl backdrop-blur-md">
              <span className="text-xs">
                No Google Calendar accounts connected yet. Connect your personal Gmail and Workspace accounts to see them unified here.
              </span>
              <button
                type="button"
                onClick={handleAddAccount}
                className="dc-focusable rounded-lg bg-[var(--dc-cta-bg)] px-3 py-1 text-xs font-semibold text-[var(--dc-cta-ink)] hover:opacity-90"
              >
                + Connect Google Account
              </button>
            </div>
          </div>
        ) : null}

        <CalendarGrid
          viewMode={viewMode}
          nDays={nDays}
          anchorDate={anchorDate}
          range={activeRange}
          events={gridEvents}
          rawEventsForSemantics={horizonVisibleEvents}
          accounts={controls.orderedAccounts}
          variantSpec={theme.activeSpec}
          timeZone={primaryTimeZone}
          hourHeightPx={DEFAULT_HOUR_HEIGHT_PX}
          scrollCurrentTimeRequest={scrollCurrentTimeRequest}
          selectedEventKey={selectedMergeKey}
          focusedEventKey={focusedMergeKey}
          allDayExpanded={allDayExpanded}
          onToggleAllDayExpanded={setAllDayExpanded}
          onMonthOverflowOpenChange={setMonthOverflowOpen}
          dismissOverflowSeq={dismissPopoversSeq}
          interactionMode={quickCreateOpen ? "disabled" : slotsActive ? "slots" : "default"}
          timezoneGutterHeaderSlot={
            timezoneGutterOpen && viewMode !== "month" ? (
              <TimezoneGutterHeader
                timeZones={activeZonesForSlots}
                referenceDateYmd={referenceDateYmd}
                overlap={gutterOverlap}
                onChangeTimeZones={setDisplayTimeZones}
                pickerOpen={tzPickerOpen}
                onTogglePicker={(next) => {
                  if (next) closeQuickCreate();
                  setTzPickerOpen(next);
                }}
              />
            ) : undefined
          }
          timezoneGutterSlot={
            timezoneGutterOpen && viewMode !== "month" ? (
              <TimezoneGutterBody
                timeZones={activeZonesForSlots}
                referenceDateYmd={referenceDateYmd}
                hourHeightPx={DEFAULT_HOUR_HEIGHT_PX}
                overlap={gutterOverlap}
              />
            ) : undefined
          }
          renderDayOverlay={
            slotsActive
              ? (day, hh) => (
                  <SlotsDayColumnOverlay
                    session={slotsSession}
                    dateKey={day.dateKey}
                    hourHeightPx={hh}
                  />
                )
              : undefined
          }
          onSelectEvent={(ev, anchorEl) => {
            if (ev.mergeKey === GHOST_MERGE_KEY) return;
            selectEventForInspection(ev, anchorEl);
          }}
          onEventDoubleClick={(ev) => {
            if (ev.mergeKey === GHOST_MERGE_KEY) return;
            handleOpenEdit(ev);
          }}
          canStartEventDrag={handleCanStartEventDrag}
          onEventDragRejected={(msg) => showToast(msg)}
          onEventDragActiveChange={handleEventDragActiveChange}
          onEventDrop={(payload) => void handleEventDrop(payload)}
          registerCancelEventDrag={(fn) => {
            cancelActiveGridDragRef.current = fn;
          }}
          onSlotClick={(slot) => {
            if (!slotsActive) {
              openQuickCreate(slot);
            }
          }}
          onSlotRangeSelect={(slot) => {
            if (!slotsActive) {
              openQuickCreate(slot);
            }
          }}
        />

        {slotsActive ? (
          <SlotsOverlay
            session={slotsSession}
            mode="hud-only"
            onToggleTimeZone={(tz) =>
              setDisplayTimeZones((zones) =>
                normalizeTimeZones(toggleTimeZone(zones, tz), primaryTimeZone),
              )
            }
          />
        ) : null}
      </main>

      {/* Event Detail Popover */}
      <EventPopover
        event={selectedEvent}
        accounts={controls.orderedAccounts}
        subCalendars={cache.calendars}
        variantSpec={theme.activeSpec}
        timeZone={primaryTimeZone}
        isOpen={popoverOpen && Boolean(selectedEvent)}
        initialSelectedParticipationKey={pinnedParticipationKey}
        anchorRect={popoverAnchorRect}
        triggerElement={popoverTriggerEl}
        onClose={() => setPopoverOpen(false)}
        onSelectedParticipationChange={(p, meta) => {
          setActiveParticipation(p);
          if (p) {
            setPinnedParticipationKey(getParticipationKey(p));
            if (meta?.isExplicit) {
              setIsExplicitParticipationPin(true);
            }
          }
        }}
        onJoinMeeting={(url) => void handleOpenMeetingUrl(url)}
        onRsvp={(_ev, participation, status) => {
          void handleRsvp(participation.eventId, participation.accountId, status);
        }}
        onEdit={(ev, participation) => handleOpenEdit(ev, participation)}
        onDelete={(ev, participation) => void handleDeleteEvent(ev, participation)}
      />

      {/* NLP Quick-Create Bar (`c`) with Explicit Target-Account Pill */}
      <QuickCreateBar
        open={quickCreateOpen}
        isActiveOverlay={activeOverlay === "quick-create"}
        accounts={controls.orderedAccounts}
        subCalendars={cache.calendars}
        variantSpec={theme.activeSpec}
        selectedAccountId={defaultTargetAccountId}
        selectedSubCalendarId={quickCreateSubCalId}
        onTargetAccountChange={(accId, subCalId) => {
          setQuickCreateAccountId(accId);
          setQuickCreateSubCalId(subCalId ?? null);
        }}
        initialSlotRange={quickCreateSlot}
        timeZone={primaryTimeZone}
        knownAttendees={knownAttendees}
        onDraftChange={setGhostDraft}
        onSubmit={handleCreateSubmit}
        onClose={closeQuickCreate}
        isSubmitting={quickCreateSubmitting}
        errorMessage={quickCreateError}
      />

      {/* Command Center (`Cmd+K`) */}
      <CommandCenter
        open={commandCenterOpen}
        onClose={() => setCommandCenterOpen(false)}
        accounts={controls.orderedAccounts}
        viewMode={viewMode}
        nDays={nDays}
        referenceDate={anchorDate}
        timeZone={primaryTimeZone}
        activeThemeId={theme.committedId}
        onJumpToDate={(date) => {
          setAnchorDate(date);
          requestScrollToCurrentTime("if-out-of-view");
        }}
        onToggleAccount={controls.toggleAccount}
        onSoloAccount={controls.soloAccount}
        onShowAllAccounts={() => void controls.showAllAccounts()}
        onSetView={(mode, nextNDays) => setViewMode(mode, nextNDays)}
        onToday={handleJumpToToday}
        onSync={() => void handleSyncNow()}
        onOpenQuickCreate={() => openQuickCreate(null)}
        onOpenSearch={() => {
          closeTransientDialogs();
          setSearchOpen(true);
        }}
        onToggleSlots={() => {
          closeTransientDialogs();
          if (viewMode === "month") setViewModeState("week");
          setSlotsActive((s) => !s);
        }}
        onToggleTimezoneGutter={handleToggleTimezoneGutter}
        onToggleShortcutHud={() => {
          closeTransientDialogs();
          setShortcutHudOpen(true);
        }}
        onOpenThemeGallery={(returnFocusEl) => openThemeGallery(returnFocusEl)}
        onSelectTheme={(themeId) => {
          const nextId = theme.commitTheme(themeId);
          const spec = getVariantSpec(nextId);
          showToast(`Applied ${spec.code} · ${spec.name}`);
        }}
        onJoinMeeting={() => {
          const focusTarget =
            horizonVisibleEvents.find(
              (ev) => ev.mergeKey === (selectedMergeKey ?? focusedMergeKey),
            ) ?? null;
          const target =
            resolveJoinableMeeting(horizonVisibleEvents, focusTarget) ??
            resolveJoinableMeeting(mergedEvents, focusTarget);
          if (target) {
            void handleOpenMeetingUrl(target.url);
          } else {
            showToast("No upcoming video call link found");
          }
        }}
      />

      {/* Instant Local Search Modal (`s` or `/`) */}
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        events={allMergedEvents}
        accounts={controls.orderedAccounts}
        subCalendars={cache.calendars}
        variantSpec={theme.activeSpec}
        timeZone={primaryTimeZone}
        onSelectEvent={(ev) => {
          setSearchOpen(false);
          const jumpDate = resolveEventAnchorDate(ev, primaryTimeZone);
          if (jumpDate) {
            setAnchorDate(jumpDate);
          }
          // If the chosen search result belongs to an account hidden by Solo or disabled toggle, reveal it
          const currentlyVisible = mergedEvents.some((m) => m.mergeKey === ev.mergeKey);
          if (!currentlyVisible) {
            if (controls.effectiveSoloAccountId) {
              controls.setSoloAccountId(null);
            }
            const primaryAcc = cache.accounts.find((a) => a.id === ev.primaryAccountId);
            if (primaryAcc && !primaryAcc.enabled) {
              void controls.patchAccount(primaryAcc.id, { enabled: true }).catch(() => {});
            }
          }
          selectEventForInspection(ev, null);
        }}
      />

      {/* Visual Keyboard Shortcut Cheat Sheet (`F`) */}
      <ShortcutHud
        open={shortcutHudOpen}
        onClose={() => setShortcutHudOpen(false)}
      />

      {/* Live Chromatic Theme Gallery (`Shift+T` or Toolbar Swatch) */}
      <ThemeGalleryModal
        open={themeGalleryOpen}
        committedThemeId={theme.committedId}
        pinnedThemeId={theme.pinnedId}
        previewThemeId={theme.previewId}
        returnFocusElement={galleryReturnFocusEl}
        onPreviewTheme={theme.setPreviewTheme}
        onApplyTheme={(themeId) => {
          const nextId = theme.commitTheme(themeId);
          setThemeGalleryOpen(false);
          const spec = getVariantSpec(nextId);
          showToast(`Applied ${spec.code} · ${spec.name}`);
        }}
        onCancel={closeThemeGalleryWithRevert}
        onPinTheme={(themeId) => {
          const pinned = theme.pinTheme(themeId);
          const spec = getVariantSpec(pinned);
          showToast(`Pinned ${spec.code} · ${spec.name} for A↔B swap`);
        }}
        onSwapPinnedTheme={() => {
          const swapped = theme.swapPinnedTheme();
          const spec = getVariantSpec(swapped.nextActive);
          showToast(`Swapped to ${spec.code} · ${spec.name}`);
        }}
      />

      {/* Inline Event Edit Modal (`e` or Double-Click) */}
      {editModal ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Edit event"
          data-keyboard-modal="true"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setEditModal(null);
            }
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setEditModal(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={(e) => void handleSaveEdit(e)}
            className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-5 text-[var(--dc-panel-ink)] shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--dc-subtle-border)] pb-3">
              <div className="flex items-center gap-2">
                <span
                  className="inline-block h-3 w-3 rounded-full border"
                  style={{
                    backgroundColor:
                      editAccountIndicator?.coreBg ?? editModal.participation.colorHex,
                    borderColor:
                      editAccountIndicator?.ringColor ?? editModal.participation.colorHex,
                  }}
                />
                <h2 className="text-sm font-semibold text-[var(--dc-panel-ink)]">
                  Edit Event ({editModal.participation.shortLabel})
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setEditModal(null)}
                className="dc-focusable rounded px-2 py-0.5 text-xs text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
              >
                Esc
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                  Title
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={editModal.title}
                  onChange={(e) =>
                    setEditModal((m) =>
                      m
                        ? {
                            ...m,
                            idempotencyKey: createClientIdempotencyKey(),
                            title: e.target.value,
                          }
                        : m,
                    )
                  }
                  className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-3 py-1.5 text-sm text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-[var(--dc-panel-ink)]">
                <input
                  type="checkbox"
                  checked={editModal.isAllDay}
                  onChange={(e) => {
                    const nextAllDay = e.target.checked;
                    setEditModal((m) =>
                      m ? toggleEditFormAllDay(m, nextAllDay, primaryTimeZone) : m,
                    );
                  }}
                />
                All-day event
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                    Start
                  </label>
                  <input
                    type={editModal.isAllDay ? "date" : "datetime-local"}
                    required
                    value={editModal.startLocal}
                    onChange={(e) => {
                      const nextStart = e.target.value;
                      setEditModal((m) =>
                        m ? updateEditFormStartLocal(m, nextStart, primaryTimeZone) : m,
                      );
                    }}
                    className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2.5 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                    End
                  </label>
                  <input
                    type={editModal.isAllDay ? "date" : "datetime-local"}
                    required
                    min={editModal.isAllDay ? editModal.startLocal : undefined}
                    value={editModal.endLocal}
                    onChange={(e) => {
                      const nextEnd = e.target.value;
                      setEditModal((m) =>
                        m ? updateEditFormEndLocal(m, nextEnd, primaryTimeZone) : m,
                      );
                    }}
                    className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2.5 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                    Attendees
                  </label>
                  {editModal.guestEmails.length > 0 ? (
                    <span className="text-[11px] text-[var(--dc-panel-muted)]">
                      {editModal.guestEmails.length}{" "}
                      {editModal.guestEmails.length === 1 ? "guest" : "guests"}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] p-2 focus-within:border-[var(--dc-focus-ring)]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {editModal.organizerEmail &&
                    (editModal.guestEmails.length > 0 ||
                      editModal.initialGuestEmails.length > 0) ? (
                      <span
                        title={`Organizer (${editModal.organizerEmail})`}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 text-[11px] text-[var(--dc-panel-ink)]"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                        <span className="truncate">
                          {editModal.organizerDisplayName || editModal.organizerEmail}
                        </span>
                        <span className="rounded border border-current/20 px-1 py-0.2 text-[10px] text-[var(--dc-panel-muted)]">
                          org
                        </span>
                      </span>
                    ) : null}

                    {editModal.guestEmails.map((email) => {
                      const meta = editModal.attendeeMetaByEmail[email];
                      const status = meta?.responseStatus ?? "needsAction";
                      const dotClass =
                        status === "accepted"
                          ? "bg-emerald-500"
                          : status === "tentative"
                            ? "bg-amber-500"
                            : status === "declined"
                              ? "bg-rose-500"
                              : "bg-gray-400";
                      const chipText = meta?.displayName
                        ? `${meta.displayName} <${email}>`
                        : email;
                      return (
                        <span
                          key={email}
                          title={`${email} (${status})`}
                          className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 text-[11px] text-[var(--dc-panel-ink)]"
                        >
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                          <span className="truncate">{chipText}</span>
                          <button
                            type="button"
                            aria-label={`Remove ${email}`}
                            onClick={() =>
                              setEditModal((m) =>
                                m ? removeEditFormAttendee(m, email) : m,
                              )
                            }
                            className="ml-0.5 text-[var(--dc-panel-muted)] hover:text-[var(--dc-panel-ink)]"
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}

                    <div className="flex min-w-[160px] flex-1 items-center gap-1">
                      <input
                        type="text"
                        value={editModal.attendeeInput}
                        aria-label="Add attendee email"
                        placeholder={
                          editModal.guestEmails.length === 0
                            ? "Add guest name or email…"
                            : "+ Add guest…"
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditDismissedAttendeeQuery(null);
                          if (/[,;\n]/.test(val)) {
                            const parts = val.split(/[,;\n]+/);
                            const trailing = parts.pop() ?? "";
                            const completedChunk = parts.join(",");
                            const parsed = parseAttendeeEmailTokens(completedChunk);
                            if (parsed.invalid.length > 0) {
                              showToast(`Invalid attendee email: ${parsed.invalid.join(", ")}`);
                              setEditModal((m) =>
                                m ? { ...m, attendeeInput: val } : m,
                              );
                              return;
                            }
                            setEditModal((m) => {
                              if (!m) return m;
                              const withAdded =
                                parsed.emails.length > 0
                                  ? addEditFormAttendees(m, parsed.emails)
                                  : m;
                              return { ...withAdded, attendeeInput: trailing };
                            });
                            return;
                          }
                          setEditModal((m) =>
                            m ? { ...m, attendeeInput: val } : m,
                          );
                        }}
                        onKeyDown={(e) => {
                          if (editAttendeeSuggestions.length > 0) {
                            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                              e.preventDefault();
                              const delta = e.key === "ArrowDown" ? 1 : -1;
                              setEditAttendeeHighlight(
                                (prev) =>
                                  (prev + delta + editAttendeeSuggestions.length) %
                                  editAttendeeSuggestions.length,
                              );
                              return;
                            }
                            if (e.key === "Enter" || e.key === "Tab") {
                              e.preventDefault();
                              const chosen =
                                editAttendeeSuggestions[editAttendeeHighlight] ??
                                editAttendeeSuggestions[0];
                              if (chosen) {
                                setEditModal((m) =>
                                  m ? addEditFormAttendees(m, [chosen]) : m,
                                );
                              }
                              return;
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              setEditDismissedAttendeeQuery(editAttendeeQuery);
                              return;
                            }
                          }

                          if (e.key === "Enter" && editModal.attendeeInput.trim()) {
                            e.preventDefault();
                            const parsed = parseAttendeeEmailTokens(editModal.attendeeInput);
                            if (parsed.invalid.length > 0) {
                              showToast(`Invalid attendee email: ${parsed.invalid.join(", ")}`);
                              return;
                            }
                            if (parsed.emails.length > 0) {
                              setEditModal((m) =>
                                m ? addEditFormAttendees(m, parsed.emails) : m,
                              );
                            }
                            return;
                          }

                          if (
                            e.key === "Backspace" &&
                            editModal.attendeeInput === "" &&
                            editModal.guestEmails.length > 0
                          ) {
                            e.preventDefault();
                            const lastEmail =
                              editModal.guestEmails[editModal.guestEmails.length - 1];
                            setEditModal((m) =>
                              m ? removeEditFormAttendee(m, lastEmail) : m,
                            );
                          }
                        }}
                        className="dc-themed-input w-full bg-transparent px-1 py-0.5 text-xs text-[var(--dc-input-ink)] focus:outline-none"
                      />
                      {editModal.attendeeInput.trim() ? (
                        <button
                          type="button"
                          onClick={() => {
                            const parsed = parseAttendeeEmailTokens(editModal.attendeeInput);
                            if (parsed.invalid.length > 0) {
                              showToast(`Invalid attendee email: ${parsed.invalid.join(", ")}`);
                              return;
                            }
                            if (parsed.emails.length > 0) {
                              setEditModal((m) =>
                                m ? addEditFormAttendees(m, parsed.emails) : m,
                              );
                            }
                          }}
                          className="dc-focusable shrink-0 rounded bg-[var(--dc-cta-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--dc-cta-ink)]"
                        >
                          Add
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>

                {editAttendeeSuggestions.length > 0 ? (
                  <div
                    role="listbox"
                    aria-label="Edit attendee suggestions"
                    className="mt-1.5 max-h-36 overflow-y-auto rounded-lg border border-[var(--dc-panel-border)] bg-[var(--dc-input-bg)] p-1 text-[var(--dc-input-ink)] shadow-xl"
                  >
                    {editAttendeeSuggestions.map((suggestion, idx) => (
                      <button
                        key={suggestion.email}
                        type="button"
                        role="option"
                        aria-selected={idx === editAttendeeHighlight}
                        onClick={() =>
                          setEditModal((m) =>
                            m ? addEditFormAttendees(m, [suggestion]) : m,
                          )
                        }
                        className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs ${
                          idx === editAttendeeHighlight
                            ? "bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                            : "text-[var(--dc-input-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                        }`}
                      >
                        <span className="truncate">
                          {suggestion.displayName ? (
                            <>
                              <span className="font-medium">{suggestion.displayName}</span>{" "}
                              <span className="opacity-75">&lt;{suggestion.email}&gt;</span>
                            </>
                          ) : (
                            suggestion.email
                          )}
                        </span>
                        <span className="ml-2 shrink-0 text-[10px] opacity-75">
                          Enter / Tab
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <div data-testid="edit-event-video-section">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                    Video Call
                  </label>
                  {editModal.videoCallMode === "custom_url" &&
                  normalizeHttpsConferenceUrl(editModal.customConferenceUrl) ? (
                    <span className="text-[11px] font-medium text-[var(--dc-panel-ink)]">
                      {detectConferenceProvider(editModal.customConferenceUrl)}
                    </span>
                  ) : null}
                </div>

                <div className="mt-1 grid grid-cols-3 gap-1.5">
                  {(
                    [
                      {
                        mode: "none",
                        label: "None",
                        testId: "edit-video-mode-none",
                      },
                      {
                        mode: "google_meet",
                        label: "Google Meet",
                        testId: "edit-video-mode-meet",
                      },
                      {
                        mode: "custom_url",
                        label: "Custom Link",
                        testId: "edit-video-mode-custom",
                      },
                    ] as const
                  ).map((opt) => {
                    const selected = editModal.videoCallMode === opt.mode;
                    return (
                      <button
                        key={opt.mode}
                        type="button"
                        data-testid={opt.testId}
                        aria-pressed={selected}
                        onClick={() =>
                          setEditModal((m) =>
                            m ? setEditFormVideoCallMode(m, opt.mode) : m,
                          )
                        }
                        className={`dc-focusable rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                          selected
                            ? opt.mode === "none"
                              ? "border-[var(--dc-selected-row-border)] bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                              : "border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] text-[var(--dc-slot-ink)]"
                            : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {editModal.videoCallMode === "google_meet" ? (
                  <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] px-2.5 py-1.5 text-[11px] text-[var(--dc-slot-ink)]">
                    {editModal.initialVideoCallMode === "google_meet" &&
                    editModal.initialConferenceUrl ? (
                      <>
                        <span className="truncate font-mono text-[11px]">
                          {editModal.initialConferenceUrl.replace(/^https:\/\//i, "")}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              if (
                                typeof navigator !== "undefined" &&
                                navigator.clipboard?.writeText &&
                                editModal.initialConferenceUrl
                              ) {
                                void navigator.clipboard
                                  .writeText(editModal.initialConferenceUrl)
                                  .then(() => showToast("Copied Google Meet link"))
                                  .catch(() => {});
                              }
                            }}
                            className="dc-focusable rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-panel-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                          >
                            Copy
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (editModal.initialConferenceUrl) {
                                void handleOpenMeetingUrl(editModal.initialConferenceUrl);
                              }
                            }}
                            className="dc-focusable rounded bg-[var(--dc-cta-bg)] px-2 py-0.5 text-[10px] font-semibold text-[var(--dc-cta-ink)] hover:opacity-90"
                          >
                            Join ↗
                          </button>
                        </div>
                      </>
                    ) : (
                      <span>A new Google Meet room will be created when you save.</span>
                    )}
                  </div>
                ) : null}

                {editModal.videoCallMode === "custom_url" ? (
                  <div className="mt-1.5 space-y-1.5">
                    {editVideoPrefs.presets.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {editVideoPrefs.presets.map((preset) => {
                          const isCurrent =
                            editModal.customConferenceUrl.trim() === preset.url;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() =>
                                setEditModal((m) =>
                                  m
                                    ? updateEditFormCustomConferenceUrl(m, preset.url)
                                    : m,
                                )
                              }
                              className={`dc-focusable rounded-md border px-2 py-0.5 text-[11px] transition ${
                                isCurrent
                                  ? "border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] font-medium text-[var(--dc-slot-ink)]"
                                  : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                              }`}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}

                    <div className="flex items-center gap-1.5">
                      <input
                        type="url"
                        data-testid="edit-video-custom-url-input"
                        value={editModal.customConferenceUrl}
                        placeholder="https://zoom.us/j/... or Teams / Webex / Whereby URL"
                        onChange={(e) => {
                          const val = e.target.value;
                          setEditModal((m) =>
                            m ? updateEditFormCustomConferenceUrl(m, val) : m,
                          );
                        }}
                        className="dc-themed-input min-w-0 flex-1 rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-3 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                      />
                      {normalizeHttpsConferenceUrl(editModal.customConferenceUrl) ? (
                        <>
                          <button
                            type="button"
                            title="Copy video call link"
                            onClick={() => {
                              const clean = normalizeHttpsConferenceUrl(
                                editModal.customConferenceUrl,
                              );
                              if (
                                clean &&
                                typeof navigator !== "undefined" &&
                                navigator.clipboard?.writeText
                              ) {
                                void navigator.clipboard
                                  .writeText(clean)
                                  .then(() => showToast("Copied video call link"))
                                  .catch(() => {});
                              }
                            }}
                            className="dc-focusable shrink-0 rounded-lg border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-1.5 text-[11px] text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                          >
                            Copy
                          </button>
                          {!editVideoPrefs.presets.some(
                            (p) =>
                              p.url ===
                              normalizeHttpsConferenceUrl(editModal.customConferenceUrl),
                          ) ? (
                            <button
                              type="button"
                              title="Save as reusable video room preset"
                              onClick={() => {
                                const res = upsertVideoCallPreset(editVideoPrefs, {
                                  url: editModal.customConferenceUrl,
                                });
                                if (res.ok) {
                                  setEditVideoPrefs(res.prefs);
                                  saveVideoCallPreferences(res.prefs);
                                  showToast(`Saved "${res.preset.label}" preset`);
                                } else {
                                  showToast(res.error, "error");
                                }
                              }}
                              className="dc-focusable shrink-0 rounded-lg bg-[var(--dc-cta-bg)] px-2 py-1.5 text-[11px] font-medium text-[var(--dc-cta-ink)] hover:opacity-90"
                            >
                              Save room
                            </button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {editModal.videoCallMode === "none" &&
                editModal.initialVideoCallMode !== "none" ? (
                  <p className="mt-1 text-[11px] text-[var(--dc-panel-muted)]">
                    Existing video call link will be removed when you save.
                  </p>
                ) : null}
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                  Location
                </label>
                <input
                  type="text"
                  value={editModal.location}
                  onChange={(e) =>
                    setEditModal((m) =>
                      m
                        ? {
                            ...m,
                            idempotencyKey: createClientIdempotencyKey(),
                            location: e.target.value,
                          }
                        : m,
                    )
                  }
                  className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-3 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--dc-panel-muted)]">
                  Description
                </label>
                <textarea
                  rows={3}
                  value={editModal.description}
                  onChange={(e) =>
                    setEditModal((m) =>
                      m
                        ? {
                            ...m,
                            idempotencyKey: createClientIdempotencyKey(),
                            description: e.target.value,
                          }
                        : m,
                    )
                  }
                  className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-3 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                />
              </div>

              {editModal.event.recurringEventId ? (
                <div className="flex items-center gap-4 rounded-lg border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-3 py-2 text-xs text-[var(--dc-panel-ink)]">
                  <span className="font-medium text-[var(--dc-panel-muted)]">Apply to:</span>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="scope"
                      checked={editModal.scope === "single"}
                      onChange={() =>
                        setEditModal((m) =>
                          m
                            ? {
                                ...m,
                                idempotencyKey: createClientIdempotencyKey(),
                                scope: "single",
                              }
                            : m,
                        )
                      }
                    />
                    This event
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="scope"
                      checked={editModal.scope === "following"}
                      onChange={() =>
                        setEditModal((m) =>
                          m
                            ? {
                                ...m,
                                idempotencyKey: createClientIdempotencyKey(),
                                scope: "following",
                              }
                            : m,
                        )
                      }
                    />
                    This & following
                  </label>
                </div>
              ) : null}
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditModal(null)}
                className="dc-focusable rounded-lg border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-3 py-1.5 text-xs font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={editSubmitting}
                className="dc-focusable rounded-lg bg-[var(--dc-cta-bg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--dc-cta-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {editSubmitting ? "Saving..." : "Save Changes"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Non-blocking status toast */}
      {toast ? (
        <div
          role={toast.priority === "error" ? "alert" : "status"}
          className={`pointer-events-none fixed bottom-4 left-4 z-50 rounded-xl border px-3.5 py-2 text-xs font-medium shadow-xl backdrop-blur-md ${
            toast.priority === "error"
              ? "border-rose-500/45 bg-rose-950/95 text-rose-100"
              : "border-[var(--dc-toast-border)] bg-[var(--dc-toast-bg)] text-[var(--dc-toast-ink)]"
          }`}
        >
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}
