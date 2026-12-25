import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import Storage from "expo-sqlite/kv-store";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  computeEventMergeKey,
  mergeCrossAccountEvents,
} from "@/client/accounts/mergeEvents";
import { extractConferenceUrl } from "@/client/agenda/meetingAgenda";
import { buildCommandCenterItems, type CommandCenterAction } from "@/client/keyboard/commands";
import {
  parseDateKey,
  resolveEventDateKey,
  zonedNoonToDate,
} from "@/client/keyboard/dates";
import type { ActiveOverlay } from "@/client/keyboard/shortcuts";
import {
  buildDateRange,
  computeTimedEventGrabContext,
  formatDateKeyInTimeZone,
  normalizeHttpsConferenceUrl,
  sanitizeExternalUrl,
  tokenizeSafeDescription,
  type ScrollCurrentTimeRequest,
} from "@/client/layout";
import {
  buildDayQuarterHourOptions,
  parseQuickEvent,
  stepQuickCreateStartTime,
} from "@/client/nlp";
import { computeWorkingHourOverlap } from "@/client/slots/timezones";
import {
  buildAccountColorMap,
  QUICK_CREATE_GHOST_MERGE_KEY,
} from "@/client/theme/variants";
import {
  loadVideoCallPreferences,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
} from "@/client/video/videoCallPreferences";
import {
  buildChangedUpdatePayload,
  createEditFormState,
  filterEventsForActiveHorizon,
  updateEditFormStartLocal,
} from "@/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
  TimeSlotRange,
} from "@/types/calendar";
import {
  getNativeRuntimeBundleIdentifier,
  hasNativeKeyCommandsModule,
  isNativeBootProbeRequested,
} from "./modules/davecal-key-commands/src";
import { AccountSettingsSheet } from "./src/components/AccountSettingsSheet";
import {
  CommandCenterSheet,
  ShortcutHudSheet,
} from "./src/components/CommandCenterSheet";
import {
  type EventDetailExternalIntentSignal,
  EventDetailSheet,
  EventDetailSheetContent,
} from "./src/components/EventDetailSheet";
import { MeetingCountdownPill } from "./src/components/MeetingCountdownPill";
import { MobileAccountBar } from "./src/components/MobileAccountBar";
import { MobileHeader } from "./src/components/MobileHeader";
import { MobileMonthGrid } from "./src/components/MobileMonthGrid";
import { MobileTimeGrid } from "./src/components/MobileTimeGrid";
import {
  type MobileQuickCreateGhostDraft,
  type QuickCreateExternalCommandSignal,
  QuickCreateSheet,
} from "./src/components/QuickCreateSheet";
import { SearchSheet } from "./src/components/SearchSheet";
import { SettingsModal } from "./src/components/SettingsModal";
import { SlotsToolbar } from "./src/components/SlotsToolbar";
import { ThemeGallerySheet } from "./src/components/ThemeGallerySheet";
import { TimezonePickerSheet } from "./src/components/TimezonePickerSheet";
import type { MobileKeyboardDecision } from "./src/hooks/keyboardHelpers";
import { useHardwareKeyboard } from "./src/hooks/useHardwareKeyboard";
import { useMobileSlotsSession } from "./src/hooks/useMobileSlotsSession";
import {
  type BannerStripViewportMetrics,
  evaluateTimedTouchDrag,
  type FloatingDragTimestampPill,
  type MonthGridViewportMetrics,
  type TimeGridViewportMetrics,
  useTouchEventDrag,
} from "./src/hooks/useTouchEventDrag";
import {
  computeMobileMeetingAgendaBundle,
  createDefaultExpoNotificationsAdapter,
  type NotificationPermissionState,
  type NotificationResponseLike,
  PreMeetingNotificationCoordinator,
  resolvePreMeetingNotificationTap,
} from "./src/notifications/meetingNotifications";
import { OnboardingScreen } from "./src/screens/OnboardingScreen";
import {
  buildEventSearchIndex,
  revealAndSelectSearchHit,
  searchEvents,
} from "./src/state/searchHelpers";
import { buildThirtyMinuteTapSlotRange } from "./src/state/slotsHelpers";
import { resolveEffectiveMobileTheme } from "./src/state/themeGalleryHelpers";
import { useMobileCalendarStore } from "./src/state/useMobileCalendarStore";
import { ConnectionController } from "./src/storage/connectionController";
import {
  BootConfigStore,
  LocalCalendarDatabase,
} from "./src/storage/localDatabase";
import { MobilePreferencesStore } from "./src/storage/mobilePreferences";
import { ExpoSqliteDriver } from "./src/storage/sqliteDriver";
import {
  ALL_NATIVE_THEME_EDITIONS,
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  getNativeThemeEdition,
  type ThemeId,
} from "./src/theme/nativeTheme";

export const IOS_BOOT_RECEIPT_STORAGE_KEY = "davecal:ios-boot-receipt:v1";

const SELF_TEST_ANCHOR_DATE = "2026-12-24";
const SELF_TEST_NOW_ISO = "2026-12-24T17:59:15.000Z";
const SELF_TEST_HIGH_CURSOR = "9007199254740993";

const SELF_TEST_ACCOUNTS: readonly AccountRecord[] = [
  {
    id: "probe-work",
    provider: "google",
    email: "work@example.com",
    displayName: "Work",
    shortLabel: "WRK",
    colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    enabled: true,
    lastSyncedAt: SELF_TEST_NOW_ISO,
    syncError: null,
    changeSeq: "10",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: SELF_TEST_NOW_ISO,
  },
  {
    id: "probe-personal",
    provider: "google",
    email: "personal@example.com",
    displayName: "Personal",
    shortLabel: "PRS",
    colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[1],
    enabled: true,
    lastSyncedAt: SELF_TEST_NOW_ISO,
    syncError: null,
    changeSeq: "11",
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: SELF_TEST_NOW_ISO,
  },
];

const SELF_TEST_CALENDARS: readonly SubCalendarRecord[] = [
  {
    id: "probe-cal-work",
    accountId: "probe-work",
    googleCalendarId: "work@example.com",
    summary: "Work",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "10",
    updatedAt: SELF_TEST_NOW_ISO,
  },
  {
    id: "probe-cal-personal",
    accountId: "probe-personal",
    googleCalendarId: "personal@example.com",
    summary: "Personal",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "11",
    updatedAt: SELF_TEST_NOW_ISO,
  },
];

const SELF_TEST_EVENTS: readonly CalendarEventRecord[] = [
  {
    id: "probe-ev-1",
    accountId: "probe-work",
    subCalendarId: "probe-cal-work",
    googleEventId: "g-probe-1",
    iCalUid: "arch-sync@example.com",
    status: "confirmed",
    title: "Portable Core Probe",
    description: "Agenda at https://example.com/agenda?room=1&ok=true",
    location: "Room 4B",
    htmlLink: "https://calendar.google.com/calendar/event?eid=probe1",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-24T18:00:00.000Z",
    endIso: "2026-12-24T18:45:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "work@example.com",
    selfResponseStatus: "accepted",
    attendees: [
      { email: "work@example.com", self: true, organizer: true, responseStatus: "accepted" },
      { email: "personal@example.com", responseStatus: "accepted" },
    ],
    recurringEventId: null,
    etag: "etag-1",
    deletedAt: null,
    changeSeq: "12",
    updatedAt: SELF_TEST_NOW_ISO,
  },
  {
    id: "probe-ev-2",
    accountId: "probe-personal",
    subCalendarId: "probe-cal-personal",
    googleEventId: "g-probe-2",
    iCalUid: "arch-sync@example.com",
    status: "confirmed",
    title: "Portable Core Probe",
    description: "Agenda at https://example.com/agenda?room=1&ok=true",
    location: "Room 4B",
    htmlLink: "https://calendar.google.com/calendar/event?eid=probe2",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-24T18:00:00.000Z",
    endIso: "2026-12-24T18:45:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "work@example.com",
    selfResponseStatus: "accepted",
    attendees: [
      { email: "work@example.com", organizer: true, responseStatus: "accepted" },
      { email: "personal@example.com", self: true, responseStatus: "accepted" },
    ],
    recurringEventId: null,
    etag: "etag-2",
    deletedAt: null,
    changeSeq: "13",
    updatedAt: SELF_TEST_NOW_ISO,
  },
];

const NOOP_TOUCH_HANDLERS = {
  onStartShouldSetResponder: () => false,
  onMoveShouldSetResponder: () => false,
  onResponderTerminationRequest: () => true,
  onResponderGrant: () => {},
  onResponderMove: () => {},
  onResponderRelease: () => {},
  onResponderTerminate: () => {},
};

async function runEphemeralSqliteWave5Probe(): Promise<{
  cursorRoundTrip: string;
  cursorIncremented: string;
  prefsRoundTripOk: boolean;
}> {
  const probeDriver = await ExpoSqliteDriver.open("davecal-selftest-v5.db");
  const probeDb = await LocalCalendarDatabase.open(probeDriver);
  let cursorRoundTrip = "";
  let cursorIncremented = "";
  try {
    await probeDb.invalidateCloudSnapshot("selftest_reset");
    await probeDb.seedGlobalChangeSeq(SELF_TEST_HIGH_CURSOR);
    const seededMeta = await probeDb.getSyncMeta();
    await probeDb.upsertStandaloneAccount({
      provider: "google",
      providerSub: "selftest-sub-v5",
      email: "work@example.com",
      displayName: "Self Test",
      generateId: () => "selftest-acct-v5",
    });
    const afterMeta = await probeDb.getSyncMeta();
    await probeDb.deleteStandaloneAccount("selftest-acct-v5");
    await probeDb.seedGlobalChangeSeq("0");
    cursorRoundTrip = seededMeta.globalChangeSeq;
    cursorIncremented = afterMeta.globalChangeSeq;
  } finally {
    await probeDb.close();
  }

  // Isolated preferences SQLite DB round-trip (never touches user's real davecal-boot-v1.db!)
  const prefsDriver1 = await ExpoSqliteDriver.open("davecal-selftest-prefs-v5.db");
  const boot1 = await BootConfigStore.open(prefsDriver1);
  try {
    const prefs1 = await MobilePreferencesStore.open(boot1);
    const syncAdapter = prefs1.createVideoPrefsStorageAdapter();
    const baseVideo = loadVideoCallPreferences(syncAdapter);
    const added = upsertVideoCallPreset(baseVideo, {
      url: "https://zoom.us/j/123456789",
      label: "Probe Zoom",
      makePreferred: true,
    });
    if (added.ok) {
      saveVideoCallPreferences(
        { ...added.prefs, autoAddPolicy: "always" },
        syncAdapter,
      );
    }
    await prefs1.setPreMeetingAlertLeadMinutes(0);
    await prefs1.commitTheme("v1");
    await prefs1.flush();
  } finally {
    await boot1.close();
  }

  const prefsDriver2 = await ExpoSqliteDriver.open("davecal-selftest-prefs-v5.db");
  const boot2 = await BootConfigStore.open(prefsDriver2);
  let prefsRoundTripOk = false;
  try {
    const prefs2 = await MobilePreferencesStore.open(boot2);
    const snap = prefs2.getSnapshot();
    prefsRoundTripOk =
      snap.themeId === "v1" &&
      snap.preMeetingAlertLeadMinutes === 0 &&
      snap.videoCallPreferences.autoAddPolicy === "always" &&
      snap.videoCallPreferences.presets.length >= 1;
  } finally {
    await boot2.close();
  }

  return {
    cursorRoundTrip,
    cursorIncremented,
    prefsRoundTripOk,
  };
}

interface QuickCreateDraftSession {
  slotRange: TimeSlotRange | null;
  isAllDay: boolean;
}

interface SelectedEventInspectionState {
  mergeKey: string;
  pinnedParticipationKey: string | null;
  isExplicitPin: boolean;
  revealToken?: string | null;
}

function Wave6WorkspaceShell() {
  const insets = useSafeAreaInsets();
  const bundleId =
    getNativeRuntimeBundleIdentifier() ??
    Constants.expoConfig?.ios?.bundleIdentifier ??
    "com.example.davecal.ios";
  const isSimulatorBootProbeEnabled =
    isNativeBootProbeRequested() ||
    Boolean(
      (Constants.expoConfig?.extra as { iosSimulatorBootProbe?: unknown } | undefined)
        ?.iosSimulatorBootProbe,
    );

  const controllerRef = useRef<ConnectionController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new ConnectionController({
      appBundleIdentifier: bundleId,
    });
  }
  const controller = controllerRef.current;

  const { state, store } = useMobileCalendarStore(controller);
  const connState = state.connection;

  const [settingsVisible, setSettingsVisible] = useState(false);
  const [themeSheetVisible, setThemeSheetVisible] = useState(false);
  const [previewThemeId, setPreviewThemeId] = useState<ThemeId | null>(null);
  const [tzPickerVisible, setTzPickerVisible] = useState(false);
  const [accountSheetAccountId, setAccountSheetAccountId] = useState<string | null>(
    null,
  );
  const [monthOverflowOpen, setMonthOverflowOpen] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchStepSignal, setSearchStepSignal] = useState<
    { seq: number; direction: -1 | 1 } | undefined
  >(undefined);
  const [commandCenterOpen, setCommandCenterOpen] = useState(false);
  const [commandStepSignal, setCommandStepSignal] = useState<
    { seq: number; direction: -1 | 1 } | undefined
  >(undefined);
  const [shortcutHudOpen, setShortcutHudOpen] = useState(false);
  const [slotsModeRequested, setSlotsModeRequested] = useState(false);
  const [agendaOpenSignal, setAgendaOpenSignal] = useState(0);

  const [focusedMergeKey, setFocusedMergeKey] = useState<string | null>(null);
  const [selectedEventState, setSelectedEventState] =
    useState<SelectedEventInspectionState | null>(null);
  const [detailSheetOpen, setDetailSheetOpen] = useState(false);
  const [detailEditingActive, setDetailEditingActive] = useState(false);
  const [detailIntentSignal, setDetailIntentSignal] = useState<
    EventDetailExternalIntentSignal | undefined
  >(undefined);

  const [quickDraftSession, setQuickDraftSession] =
    useState<QuickCreateDraftSession | null>(null);
  const [liveQuickGhostDraft, setLiveQuickGhostDraft] =
    useState<MobileQuickCreateGhostDraft | null>(null);
  const [quickExternalCommandSignal, setQuickExternalCommandSignal] = useState<
    QuickCreateExternalCommandSignal | undefined
  >(undefined);

  const [notificationPermissionStatus, setNotificationPermissionStatus] =
    useState<NotificationPermissionState>("undetermined");
  const notificationsAdapterRef = useRef(createDefaultExpoNotificationsAdapter());
  const notificationsCoordinatorRef = useRef<PreMeetingNotificationCoordinator | null>(
    null,
  );
  if (!notificationsCoordinatorRef.current) {
    notificationsCoordinatorRef.current = new PreMeetingNotificationCoordinator(
      notificationsAdapterRef.current,
    );
  }
  const seenNotificationResponseKeysRef = useRef<Set<string>>(new Set());

  const [scrollCurrentTimeRequest, setScrollCurrentTimeRequest] = useState<
    ScrollCurrentTimeRequest | undefined
  >(undefined);
  const [slotSweepPill, setSlotSweepPill] =
    useState<FloatingDragTimestampPill | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    isError: boolean;
  } | null>(null);

  const [rootBounds, setRootBounds] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [probeTimeGridMetrics, setProbeTimeGridMetrics] = useState<{
    timelineHeight: number;
    dayCount: number;
  } | null>(null);
  const [probeMonthGridMetrics, setProbeMonthGridMetrics] = useState<{
    weekCount: number;
    gridHeight: number;
    rowHeight: number;
  } | null>(null);
  const [probeQuickCreateMetrics, setProbeQuickCreateMetrics] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [probeDetailSheetMetrics, setProbeDetailSheetMetrics] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [bootProbeFinished, setBootProbeFinished] = useState(false);
  const bootReceiptWrittenRef = useRef(false);

  const timeGridMetricsAccessorRef = useRef<() => TimeGridViewportMetrics | null>(
    () => null,
  );
  const bannerMetricsAccessorRef = useRef<() => BannerStripViewportMetrics | null>(
    () => null,
  );
  const monthMetricsAccessorRef = useRef<() => MonthGridViewportMetrics | null>(
    () => null,
  );
  const autoScrollTimeGridRef = useRef<(deltaY: number) => void>(() => {});
  const lastSeenConnEpochRef = useRef(connState.connectionEpoch);

  useEffect(() => {
    return () => {
      void controller.close();
    };
  }, [controller]);

  // Clear active drafts and selections whenever connectionEpoch changes or Cloud auth is invalidated.
  useEffect(() => {
    const epochChanged = lastSeenConnEpochRef.current !== connState.connectionEpoch;
    lastSeenConnEpochRef.current = connState.connectionEpoch;
    if (
      epochChanged ||
      connState.invalidatedReason !== null ||
      connState.activeTarget === null
    ) {
      setQuickDraftSession(null);
      setLiveQuickGhostDraft(null);
      setDetailSheetOpen(false);
      setDetailEditingActive(false);
      setSelectedEventState(null);
      setFocusedMergeKey(null);
      setAccountSheetAccountId(null);
      setSearchOpen(false);
      setCommandCenterOpen(false);
      setShortcutHudOpen(false);
      setThemeSheetVisible(false);
      setPreviewThemeId(null);
      setSlotsModeRequested(false);
    }
  }, [
    connState.activeTarget,
    connState.connectionEpoch,
    connState.invalidatedReason,
  ]);

  useEffect(() => {
    if (!statusMessage) return;
    const t = setTimeout(() => setStatusMessage(null), 4500);
    return () => clearTimeout(t);
  }, [statusMessage]);

  const showFeedback = useCallback((text: string, isError = false) => {
    setStatusMessage({ text, isError });
  }, []);

  const theme = useMemo(
    () =>
      resolveEffectiveMobileTheme({
        committedThemeId: connState.themeId,
        previewThemeId: themeSheetVisible ? previewThemeId : null,
      }),
    [connState.themeId, previewThemeId, themeSheetVisible],
  );

  const visibleHorizonDays = useMemo(
    () => state.activeHorizon.days.map((d) => d.dateKey),
    [state.activeHorizon.days],
  );

  // Permanently exit Slots mode whenever the user enters Month view so switching back to Week/Day cannot resurrect it.
  useEffect(() => {
    if (state.viewMode === "month" && slotsModeRequested) {
      setSlotsModeRequested(false);
    }
  }, [slotsModeRequested, state.viewMode]);

  const slotsSession = useMobileSlotsSession({
    active: slotsModeRequested,
    connectionEpoch: connState.connectionEpoch,
    invalidatedReason: connState.invalidatedReason,
    hasActiveConnection: connState.activeTarget !== null,
    viewMode: state.viewMode,
    anchorDateKey: state.anchorDateKey,
    nDays: state.nDays,
    days: visibleHorizonDays,
    primaryTimeZone: state.timeZone,
    displayTimeZones: state.displayTimeZones,
    allMergedEvents: state.mergedEvents,
    syncedWindowStartMs: state.syncedWindowStartMs,
    syncedWindowEndMs: state.syncedWindowEndMs,
    onExit: useCallback(() => setSlotsModeRequested(false), []),
    onFeedback: showFeedback,
  });

  const agendaBundle = useMemo(
    () =>
      computeMobileMeetingAgendaBundle({
        accounts: state.accounts,
        mergedEvents: state.mergedEvents,
        soloAccountId: state.soloAccountId,
        nowMs: state.nowMs,
        timeZone: state.timeZone,
      }),
    [
      state.accounts,
      state.mergedEvents,
      state.nowMs,
      state.soloAccountId,
      state.timeZone,
    ],
  );

  const accountColorById = useMemo(
    () => buildAccountColorMap(state.accounts),
    [state.accounts],
  );

  const horizonEvents = useMemo(
    () => filterEventsForActiveHorizon(state.mergedEvents, state.activeHorizon),
    [state.activeHorizon, state.mergedEvents],
  );

  // Synthesize live QUICK_CREATE_GHOST_MERGE_KEY block onto active grid while preserving rawEventsForSemantics.
  const gridEvents = useMemo(() => {
    if (!quickDraftSession || !liveQuickGhostDraft) {
      return horizonEvents;
    }
    const ghostEvent: MergedCalendarEvent = {
      mergeKey: QUICK_CREATE_GHOST_MERGE_KEY,
      iCalUid: null,
      primaryEventId: QUICK_CREATE_GHOST_MERGE_KEY,
      primaryAccountId: liveQuickGhostDraft.accountId,
      primaryColorHex: liveQuickGhostDraft.colorHex,
      primaryShortLabel: `${liveQuickGhostDraft.shortLabel} · New`,
      title: liveQuickGhostDraft.title,
      description: null,
      location: liveQuickGhostDraft.location,
      htmlLink: null,
      conferenceUrl: liveQuickGhostDraft.conferenceUrl,
      startIso: liveQuickGhostDraft.startIso,
      endIso: liveQuickGhostDraft.endIso,
      isAllDay: liveQuickGhostDraft.isAllDay,
      timeZone: liveQuickGhostDraft.timeZone,
      status: "tentative",
      organizerEmail: null,
      attendees: liveQuickGhostDraft.attendeeEmails.map((email) => ({
        email,
        responseStatus: "needsAction",
      })),
      recurringEventId: null,
      isDeclinedAll: false,
      isTentativeOnly: true,
      isMutedOnly: false,
      participations: [
        {
          accountId: liveQuickGhostDraft.accountId,
          subCalendarId: liveQuickGhostDraft.subCalendarId ?? "ghost-subcal",
          eventId: QUICK_CREATE_GHOST_MERGE_KEY,
          googleEventId: QUICK_CREATE_GHOST_MERGE_KEY,
          email: "",
          shortLabel: liveQuickGhostDraft.shortLabel,
          colorHex: liveQuickGhostDraft.colorHex,
          selfResponseStatus: "accepted",
          isMutedCalendar: false,
          accessRole: "owner",
        },
      ],
      updatedAt: new Date(state.nowMs).toISOString(),
    };
    return [...horizonEvents, ghostEvent];
  }, [horizonEvents, liveQuickGhostDraft, quickDraftSession, state.nowMs]);

  const touchDrag = useTouchEventDrag({
    timeZone: state.timeZone,
    events: state.events,
    accounts: state.accounts,
    calendars: state.calendars,
    inFlightEventIds: state.inFlightEventIds,
    inFlightSeriesKeys: state.inFlightSeriesKeys,
    selectedMergeKey: selectedEventState?.mergeKey ?? null,
    pinnedParticipationKey: selectedEventState?.pinnedParticipationKey ?? null,
    isExplicitParticipationPin: Boolean(selectedEventState?.isExplicitPin),
    disabled:
      quickDraftSession !== null ||
      detailSheetOpen ||
      monthOverflowOpen ||
      slotsSession.active ||
      searchOpen ||
      commandCenterOpen ||
      shortcutHudOpen ||
      themeSheetVisible,
    getTimeGridMetrics: () => timeGridMetricsAccessorRef.current(),
    getBannerStripMetrics: () => bannerMetricsAccessorRef.current(),
    getMonthGridMetrics: () => monthMetricsAccessorRef.current(),
    onAutoScrollBy: (deltaY) => autoScrollTimeGridRef.current(deltaY),
    onDragRejected: (msg) => showFeedback(msg, true),
    onCommitMove: async ({ event, baseline, nextStartIso, nextEndIso, scope }) => {
      try {
        await store.moveEvent(baseline.eventId, nextStartIso, nextEndIso, {
          explicitParticipationKey: baseline.participationKey,
          scope,
        });
        showFeedback(
          `Moved "${event.title || "event"}"${scope === "following" ? " (this & following)" : ""}.`,
        );
      } catch (err) {
        showFeedback(
          err instanceof Error ? err.message : "Failed moving event.",
          true,
        );
      }
    },
  });

  const hasAnyActiveOverlay =
    settingsVisible ||
    themeSheetVisible ||
    tzPickerVisible ||
    accountSheetAccountId !== null ||
    monthOverflowOpen ||
    detailSheetOpen ||
    quickDraftSession !== null ||
    searchOpen ||
    commandCenterOpen ||
    shortcutHudOpen ||
    slotsSession.active ||
    touchDrag.isDragging ||
    touchDrag.pendingRecurringDrop !== null;

  const activeOverlayRef = useRef(hasAnyActiveOverlay);
  activeOverlayRef.current = hasAnyActiveOverlay;

  useEffect(() => {
    store.setHasActiveOverlay(() => activeOverlayRef.current);
    return () => {
      store.setHasActiveOverlay(undefined);
    };
  }, [store]);

  useEffect(() => {
    if (!hasAnyActiveOverlay) {
      store.flushDeferredMidnightRollover();
    }
  }, [hasAnyActiveOverlay, store]);

  const requestScrollToNow = useCallback(
    (mode: ScrollCurrentTimeRequest["mode"]) => {
      setScrollCurrentTimeRequest((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        mode,
      }));
    },
    [],
  );

  const handleOpenQuickCreateDraft = useCallback(
    (slotRange: TimeSlotRange, isAllDay: boolean) => {
      if (slotsSession.active) return;
      setDetailSheetOpen(false);
      setSearchOpen(false);
      setCommandCenterOpen(false);
      setShortcutHudOpen(false);
      setThemeSheetVisible(false);
      setPreviewThemeId(null);
      setQuickDraftSession({ slotRange, isAllDay });
    },
    [slotsSession.active],
  );

  const closeQuickCreateDraft = useCallback(() => {
    setLiveQuickGhostDraft(null);
    setQuickDraftSession(null);
  }, []);

  const handleSelectEventOnGrid = useCallback((ev: MergedCalendarEvent) => {
    if (ev.mergeKey === QUICK_CREATE_GHOST_MERGE_KEY) return;
    setFocusedMergeKey(ev.mergeKey);
    setSelectedEventState((prev) =>
      prev && prev.mergeKey === ev.mergeKey
        ? prev
        : {
            mergeKey: ev.mergeKey,
            pinnedParticipationKey: null,
            isExplicitPin: false,
          },
    );
    setDetailSheetOpen(true);
  }, []);

  const openThemeGallery = useCallback(() => {
    setSearchOpen(false);
    setCommandCenterOpen(false);
    setShortcutHudOpen(false);
    setPreviewThemeId(connState.themeId);
    setThemeSheetVisible(true);
  }, [connState.themeId]);

  const cancelThemeGallery = useCallback(() => {
    setPreviewThemeId(null);
    setThemeSheetVisible(false);
  }, []);

  const applyThemeGallery = useCallback(
    (nextId: ThemeId) => {
      setPreviewThemeId(null);
      setThemeSheetVisible(false);
      void controller.setThemeId(nextId).catch((err) => {
        showFeedback(
          err instanceof Error ? err.message : "Failed saving theme.",
          true,
        );
      });
    },
    [controller, showFeedback],
  );

  const handleToggleSlotsMode = useCallback(() => {
    if (slotsSession.active) {
      slotsSession.exit();
      return;
    }
    setQuickDraftSession(null);
    setLiveQuickGhostDraft(null);
    setDetailSheetOpen(false);
    setSearchOpen(false);
    setCommandCenterOpen(false);
    setShortcutHudOpen(false);
    setThemeSheetVisible(false);
    setPreviewThemeId(null);
    if (state.viewMode === "month") {
      void store.setViewMode("nday", state.nDays);
    }
    setSlotsModeRequested(true);
  }, [slotsSession, state.nDays, state.viewMode, store]);

  const handleSelectSearchHit = useCallback(
    (hitEvent: MergedCalendarEvent, searchQuery?: string) => {
      setSearchOpen(false);
      if (slotsSession.active) {
        slotsSession.exit();
      }
      const outcome = revealAndSelectSearchHit({
        hitEvent,
        query: searchQuery,
        store,
        onSelectRevealed: (selection) => {
          setFocusedMergeKey(selection.mergeKey);
          setSelectedEventState({
            mergeKey: selection.mergeKey,
            pinnedParticipationKey: selection.pinnedParticipationKey,
            isExplicitPin: selection.isExplicitPin,
            revealToken: selection.revealToken,
          });
          setDetailSheetOpen(true);
        },
        onRollbackFailedReveal: (rollback) => {
          setSelectedEventState((prev) => {
            if (!prev || prev.revealToken !== rollback.revealToken) {
              return prev;
            }
            setDetailSheetOpen(false);
            return null;
          });
          showFeedback(rollback.errorMessage, true);
        },
      });
      if (!outcome.ok && outcome.error) {
        showFeedback(outcome.error, true);
      }
    },
    [showFeedback, slotsSession, store],
  );

  // Reconcile local pre-meeting notifications after sync, edits, cancellations, lead-time updates, and account/Solo toggles.
  useEffect(() => {
    const coord = notificationsCoordinatorRef.current;
    if (!coord) return;
    void coord
      .reconcile({
        ready: connState.ready,
        isBootProbeActive: isSimulatorBootProbeEnabled,
        target: connState.activeTarget,
        invalidatedReason: connState.invalidatedReason,
        keychainLockedError: connState.keychainLockedError,
        accounts: state.accounts,
        calendars: state.calendars,
        rawEvents: state.events,
        mergedEvents: state.mergedEvents,
        soloAccountId: state.soloAccountId,
        leadMinutes: connState.preMeetingAlertLeadMinutes,
        nowMs: state.nowMs,
        timeZone: state.timeZone,
        allowPermissionPrompt: true,
      })
      .then((summary) => {
        setNotificationPermissionStatus(summary.permission);
      })
      .catch(() => {});
  }, [
    connState.activeTarget,
    connState.invalidatedReason,
    connState.keychainLockedError,
    connState.preMeetingAlertLeadMinutes,
    connState.ready,
    isSimulatorBootProbeEnabled,
    state.accounts,
    state.calendars,
    state.events,
    state.mergedEvents,
    state.nowMs,
    state.soloAccountId,
    state.timeZone,
  ]);

  useEffect(() => {
    if (!settingsVisible) return;
    void notificationsCoordinatorRef.current
      ?.refreshPermissionStatus()
      .then((perm) => setNotificationPermissionStatus(perm))
      .catch(() => {});
  }, [settingsVisible]);

  const handleNotificationResponse = useCallback(
    async (response: NotificationResponseLike) => {
      try {
        const res = await resolvePreMeetingNotificationTap({
          response,
          store,
          seenResponseKeys: seenNotificationResponseKeysRef.current,
        });
        if (res.outcome === "ignored") {
          return;
        }
        notificationsAdapterRef.current.clearLastResponse();
        if (res.outcome === "stale-or-cancelled") {
          showFeedback(res.message, true);
          return;
        }
        if (res.outcome === "focused-detail") {
          // Display EventDetailSheet modal over the workspace without discarding any open QuickCreateSheet draft.
          setSearchOpen(false);
          setCommandCenterOpen(false);
          setFocusedMergeKey(res.mergeKey);
          setSelectedEventState({
            mergeKey: res.mergeKey,
            pinnedParticipationKey: null,
            isExplicitPin: false,
          });
          setDetailSheetOpen(true);
          if (res.message) {
            showFeedback(res.message, true);
          }
          return;
        }
        if (res.outcome === "joined-call") {
          setFocusedMergeKey(res.mergeKey);
          setSelectedEventState({
            mergeKey: res.mergeKey,
            pinnedParticipationKey: null,
            isExplicitPin: false,
          });
          void Linking.openURL(res.conferenceUrl).catch(() => {
            showFeedback("Unable to open video call link.", true);
          });
        }
      } catch (err) {
        showFeedback(
          err instanceof Error
            ? err.message
            : "Unable to refresh meeting status — tap the notification again.",
          true,
        );
      }
    },
    [showFeedback, store],
  );

  useEffect(() => {
    if (!connState.ready || isSimulatorBootProbeEnabled) {
      return;
    }
    const initial = notificationsAdapterRef.current.getLastResponse();
    if (initial) {
      void handleNotificationResponse(initial);
    }
    const sub = notificationsAdapterRef.current.addResponseListener((resp) => {
      void handleNotificationResponse(resp);
    });
    return () => {
      sub.remove();
    };
  }, [connState.ready, handleNotificationResponse, isSimulatorBootProbeEnabled]);

  const openVerifiedCallOrConflictPicker = useCallback(
    (explicitUrl?: string | null) => {
      if (explicitUrl) {
        void Linking.openURL(explicitUrl).catch(() => {
          showFeedback("Unable to open video call link.", true);
        });
        return;
      }
      const targets = agendaBundle.pillJoinTargets;
      if (targets.length === 1 && targets[0].conferenceUrl) {
        void Linking.openURL(targets[0].conferenceUrl).catch(() => {
          showFeedback("Unable to open video call link.", true);
        });
        return;
      }
      if (targets.length > 1) {
        setAgendaOpenSignal((s) => s + 1);
        return;
      }
      const upcomingWithUrl = agendaBundle.menuBarSnapshot.agendaItems.find(
        (item) => item.conferenceUrl !== null,
      );
      if (upcomingWithUrl?.conferenceUrl) {
        void Linking.openURL(upcomingWithUrl.conferenceUrl).catch(() => {
          showFeedback("Unable to open video call link.", true);
        });
        return;
      }
      showFeedback("No active or upcoming video call link found.", true);
    },
    [agendaBundle, showFeedback],
  );

  const executeCommandCenterAction = useCallback(
    (action: CommandCenterAction) => {
      switch (action.type) {
        case "jump-date":
          store.setAnchorDateKey(action.dateKey);
          if (state.viewMode !== "month") {
            requestScrollToNow("if-out-of-view");
          }
          showFeedback(`Jumped to ${action.label}.`);
          break;
        case "toggle-account":
          void store.toggleAccountVisibility(action.accountId).catch((err) => {
            showFeedback(
              err instanceof Error ? err.message : "Failed toggling account.",
              true,
            );
          });
          break;
        case "solo-account":
          store.toggleSoloAccount(action.accountId);
          break;
        case "show-all-accounts":
          void store.showAllAccounts();
          break;
        case "set-view":
          void store.setViewMode(action.viewMode, action.nDays);
          if (action.viewMode !== "month") {
            requestScrollToNow("if-out-of-view");
          }
          break;
        case "today":
          store.jumpToToday();
          requestScrollToNow("center");
          break;
        case "sync":
          void store.syncNow({ triggerProviderSync: true });
          break;
        case "open-quick-create":
          if (slotsSession.active) {
            slotsSession.exit();
          }
          setDetailSheetOpen(false);
          setQuickDraftSession({ slotRange: null, isAllDay: false });
          break;
        case "open-search":
          setSearchOpen(true);
          break;
        case "toggle-slots":
          handleToggleSlotsMode();
          break;
        case "toggle-timezone-gutter":
          void store.toggleTimezoneGutter();
          break;
        case "toggle-shortcut-hud":
          setShortcutHudOpen((prev) => !prev);
          break;
        case "open-theme-gallery":
          openThemeGallery();
          break;
        case "set-theme":
          applyThemeGallery(action.themeId);
          break;
        case "join-meeting": {
          const activeTarget =
            (selectedEventState
              ? state.mergedEvents.find(
                  (e) => e.mergeKey === selectedEventState.mergeKey,
                )
              : null) ??
            (focusedMergeKey
              ? horizonEvents.find((e) => e.mergeKey === focusedMergeKey)
              : null);
          const selectedUrl = activeTarget
            ? extractConferenceUrl(activeTarget)
            : null;
          openVerifiedCallOrConflictPicker(selectedUrl);
          break;
        }
      }
    },
    [
      applyThemeGallery,
      focusedMergeKey,
      handleToggleSlotsMode,
      horizonEvents,
      openThemeGallery,
      openVerifiedCallOrConflictPicker,
      requestScrollToNow,
      selectedEventState,
      showFeedback,
      slotsSession,
      state.mergedEvents,
      state.viewMode,
      store,
    ],
  );

  // Offscreen Simulator Render & Wave 6 Probe Data (gated strictly behind `isSimulatorBootProbeEnabled`).
  const probeData = useMemo(() => {
    if (!isSimulatorBootProbeEnabled) {
      return null;
    }
    const tz = "America/Los_Angeles";
    const timeRange = buildDateRange({
      mode: "nday",
      nDays: 3,
      anchorDate: SELF_TEST_ANCHOR_DATE,
      timeZone: tz,
      todayKey: SELF_TEST_ANCHOR_DATE,
    });
    const monthRange = buildDateRange({
      mode: "month",
      anchorDate: SELF_TEST_ANCHOR_DATE,
      timeZone: tz,
      todayKey: SELF_TEST_ANCHOR_DATE,
    });
    const merged = mergeCrossAccountEvents({
      accounts: SELF_TEST_ACCOUNTS,
      calendars: SELF_TEST_CALENDARS,
      events: SELF_TEST_EVENTS,
    });
    return { tz, timeRange, monthRange, merged };
  }, [isSimulatorBootProbeEnabled]);

  useEffect(() => {
    if (!isSimulatorBootProbeEnabled) {
      return;
    }
    if (
      bootReceiptWrittenRef.current ||
      !probeData ||
      !connState.ready ||
      rootBounds.width <= 0 ||
      rootBounds.height <= 0 ||
      probeTimeGridMetrics === null ||
      probeMonthGridMetrics === null ||
      probeQuickCreateMetrics === null ||
      probeDetailSheetMetrics === null
    ) {
      return;
    }
    bootReceiptWrittenRef.current = true;

    void (async () => {
      try {
        const probeHorizon7 = buildDateRange({
          mode: "nday",
          nDays: 7,
          anchorDate: SELF_TEST_ANCHOR_DATE,
          timeZone: state.timeZone,
          todayKey: SELF_TEST_ANCHOR_DATE,
        });
        const probeParsed = parseQuickEvent({
          input: "Design review tomorrow 2pm 45m +meet",
          now: new Date(SELF_TEST_NOW_ISO),
          timeZone: "America/Los_Angeles",
        });
        const steppedTiming = stepQuickCreateStartTime({
          parsedDraft: probeParsed,
          currentOverride: null,
          direction: 1,
          timeZone: "America/Los_Angeles",
        });
        const springOptions = buildDayQuarterHourOptions(
          "2026-03-08",
          "America/Los_Angeles",
        );
        const fallOptions = buildDayQuarterHourOptions(
          "2026-11-01",
          "America/Los_Angeles",
        );
        const fallAmbiguous90 = fallOptions.filter((o) => o.minuteOfDay === 90);
        const dstFallDistinctInstants =
          fallAmbiguous90.length === 2 &&
          fallAmbiguous90[0].epochMs !== fallAmbiguous90[1].epochMs;

        const safeHttps = normalizeHttpsConferenceUrl("https://zoom.us/j/123456");
        const rejectedCreds = normalizeHttpsConferenceUrl(
          "https://user:secret@zoom.us/j/123456",
        );
        const rejectedJs = sanitizeExternalUrl("javascript:alert(1)");
        const tokenized = tokenizeSafeDescription(
          '<a href="&#106;avascript:alert(1)">bad</a> and <a href="https://example.com/doc?a=1&amp;b=2">spec</a>',
        );
        const safeLinksOk =
          safeHttps === "https://zoom.us/j/123456" &&
          rejectedCreds === null &&
          rejectedJs === null &&
          tokenized.length === 1 &&
          tokenized[0].some(
            (s) =>
              s.type === "link" && s.href === "https://example.com/doc?a=1&b=2",
          ) &&
          !tokenized[0].some(
            (s) => s.type === "link" && s.href.toLowerCase().startsWith("javascript:"),
          );

        const probeEvent = probeData.merged[0];
        const editFormProbe = createEditFormState({
          modalEpoch: 1,
          event: probeEvent,
          participation: probeEvent.participations[0],
          rawRecord: SELF_TEST_EVENTS[0],
          timeZone: "America/Los_Angeles",
        });
        const shiftedEdit = editFormProbe
          ? updateEditFormStartLocal(
              editFormProbe,
              "2026-12-24T10:15",
              "America/Los_Angeles",
            )
          : null;
        const editDiff = shiftedEdit
          ? buildChangedUpdatePayload(shiftedEdit, "America/Los_Angeles")
          : null;
        const editPayloadOk = Boolean(
          editDiff && "changed" in editDiff && editDiff.changed,
        );

        const tzOverlap = computeWorkingHourOverlap(
          ["America/Los_Angeles", "America/New_York", "Europe/London"],
          SELF_TEST_ANCHOR_DATE,
          { startHour: 9, endHour: 18 },
        );
        const grab = computeTimedEventGrabContext({
          event: probeEvent,
          grabDateKey: SELF_TEST_ANCHOR_DATE,
          grabPointerMinute: 10 * 60 + 10,
          timeZone: "America/Los_Angeles",
        });
        const dragged = grab
          ? evaluateTimedTouchDrag({
              grab,
              sourceMergeKey: probeEvent.mergeKey,
              hoverDateKey: SELF_TEST_ANCHOR_DATE,
              hoverPointerMinute: 10 * 60 + 25,
              timeZone: "America/Los_Angeles",
              slotStepMinutes: 15,
            })
          : null;

        const sqliteProbe = await runEphemeralSqliteWave5Probe();
        const probeSearchIdx = buildEventSearchIndex(probeData.merged);
        const probeSearchRes = searchEvents(probeSearchIdx, "Portable", {
          now: new Date(SELF_TEST_NOW_ISO),
        });
        const probeTapSlot = buildThirtyMinuteTapSlotRange({
          dateKey: SELF_TEST_ANCHOR_DATE,
          rawMinute: 10 * 60,
          timeZone: "America/Los_Angeles",
          fallBackOccurrence: "earlier",
        });
        const probeCmdItems = buildCommandCenterItems("next tuesday", {
          accounts: SELF_TEST_ACCOUNTS,
          viewMode: "nday",
          nDays: 3,
          referenceDate: new Date(SELF_TEST_NOW_ISO),
          timeZone: "America/Los_Angeles",
        });
        const probeAgenda = computeMobileMeetingAgendaBundle({
          accounts: SELF_TEST_ACCOUNTS,
          mergedEvents: probeData.merged,
          soloAccountId: null,
          nowMs: Date.parse(SELF_TEST_NOW_ISO),
          timeZone: "America/Los_Angeles",
        });
        const activeScreen = connState.activeTarget ? "workspace" : "onboarding";

        Storage.setItemSync(
          IOS_BOOT_RECEIPT_STORAGE_KEY,
          JSON.stringify({
            status: "rendered",
            wave: 6,
            keyCommandsModuleLinked: hasNativeKeyCommandsModule(),
            searchProbeMatches: probeSearchRes.totalMatches,
            slotTapProbeOk: probeTapSlot.ok,
            commandCenterDateJumpOk:
              probeCmdItems[0]?.action.type === "jump-date",
            agendaCountdownTitle: probeAgenda.menuBarSnapshot.trayTitle,
            storeReady: true,
            timeGridRendered: true,
            timeGridHeight: probeTimeGridMetrics.timelineHeight,
            timeGridDayCount: probeTimeGridMetrics.dayCount,
            monthGridRendered: true,
            monthWeeks: probeData.monthRange.weeks.length,
            monthRowCount: probeMonthGridMetrics.weekCount,
            monthGridHeight: probeMonthGridMetrics.gridHeight,
            quickCreateRendered: probeQuickCreateMetrics.height > 40,
            detailSheetRendered: probeDetailSheetMetrics.height > 80,
            steppedMinuteOfDay: steppedTiming.minuteOfDay,
            dstSpringOptions: springOptions.length,
            dstFallOptions: fallOptions.length,
            dstFallDistinctInstants,
            prefsRoundTripOk: sqliteProbe.prefsRoundTripOk,
            safeLinksOk,
            editPayloadOk,
            tzOverlapMinutes: tzOverlap.totalOverlapMinutes,
            snappedDropIso: dragged?.nextStartIso ?? null,
            cursorRoundTrip: sqliteProbe.cursorRoundTrip,
            cursorIncremented: sqliteProbe.cursorIncremented,
            launchedAtMs: Date.now(),
            bundleId,
            activeScreen,
            connectionMode: connState.activeTarget?.mode ?? null,
            persistedAccountCount: state.accounts.length,
            themeCount: ALL_NATIVE_THEME_EDITIONS.length,
            activeThemeId: theme.id,
            horizonDays: probeHorizon7.days.length,
            mergedCount: probeData.merged.length,
            parsedTitle: probeParsed.title,
            width: Math.round(rootBounds.width),
            height: Math.round(rootBounds.height),
          }),
        );
      } catch {
        // Non-fatal in headless environments without native SQLite JSI.
      } finally {
        setBootProbeFinished(true);
      }
    })();
  }, [
    bundleId,
    connState.activeTarget,
    connState.ready,
    isSimulatorBootProbeEnabled,
    probeData,
    probeDetailSheetMetrics,
    probeMonthGridMetrics,
    probeQuickCreateMetrics,
    probeTimeGridMetrics,
    rootBounds.height,
    rootBounds.width,
    state.accounts.length,
    state.timeZone,
    theme.id,
  ]);

  const handleRootLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setRootBounds({ width, height });
    }
  };

  const openAccountForSheet = useMemo(
    () =>
      accountSheetAccountId
        ? (state.accounts.find((a) => a.id === accountSheetAccountId) ?? null)
        : null,
    [accountSheetAccountId, state.accounts],
  );

  const inspectedEvent = useMemo(
    () =>
      selectedEventState
        ? (state.mergedEvents.find(
            (e) => e.mergeKey === selectedEventState.mergeKey,
          ) ?? null)
        : null,
    [selectedEventState, state.mergedEvents],
  );

  const isBlockingModalOpen =
    settingsVisible ||
    tzPickerVisible ||
    accountSheetAccountId !== null ||
    monthOverflowOpen ||
    (detailSheetOpen && detailEditingActive) ||
    touchDrag.pendingRecurringDrop !== null;

  const activeKeyboardOverlay = useMemo<ActiveOverlay>(() => {
    if (isBlockingModalOpen) return "external-modal";
    if (commandCenterOpen) return "command-center";
    if (searchOpen) return "search";
    if (shortcutHudOpen) return "shortcut-hud";
    if (themeSheetVisible) return "theme-gallery";
    if (quickDraftSession !== null) return "quick-create";
    if (detailSheetOpen) return "event-popover";
    if (slotsSession.active) return "slots";
    return "none";
  }, [
    commandCenterOpen,
    detailSheetOpen,
    isBlockingModalOpen,
    quickDraftSession,
    searchOpen,
    shortcutHudOpen,
    slotsSession.active,
    themeSheetVisible,
  ]);

  const anchorDateObj = useMemo(() => {
    const parts = parseDateKey(state.anchorDateKey);
    return parts
      ? zonedNoonToDate(parts, state.timeZone)
      : new Date(state.nowMs);
  }, [state.anchorDateKey, state.nowMs, state.timeZone]);

  const invitedJoinFallbackUrl = useMemo(() => {
    if (agendaBundle.pillJoinTargets.length === 1) {
      return agendaBundle.pillJoinTargets[0].conferenceUrl;
    }
    if (agendaBundle.pillJoinTargets.length > 1) {
      return null;
    }
    return (
      agendaBundle.menuBarSnapshot.agendaItems.find(
        (item) => item.conferenceUrl !== null,
      )?.conferenceUrl ?? null
    );
  }, [agendaBundle]);

  const handleHardwareKeyboardDecision = useCallback(
    (decision: MobileKeyboardDecision) => {
      switch (decision.kind) {
        case "ignore":
          return;
        case "quick-create-escape":
          setQuickExternalCommandSignal((prev) => ({
            seq: (prev?.seq ?? 0) + 1,
            kind: "escape",
          }));
          return;
        case "quick-create-toggle-video":
          setQuickExternalCommandSignal((prev) => ({
            seq: (prev?.seq ?? 0) + 1,
            kind: "toggle-video",
          }));
          return;
        case "quick-create-toggle-time-editor":
          setQuickExternalCommandSignal((prev) => ({
            seq: (prev?.seq ?? 0) + 1,
            kind: "toggle-time-editor",
          }));
          return;
        case "quick-create-select-account-index":
          setQuickExternalCommandSignal((prev) => ({
            seq: (prev?.seq ?? 0) + 1,
            kind: "select-account-index",
            accountIndex: decision.accountIndex,
          }));
          return;
        case "list-step":
          if (decision.overlay === "search") {
            setSearchStepSignal((prev) => ({
              seq: (prev?.seq ?? 0) + 1,
              direction: decision.direction,
            }));
          } else {
            setCommandStepSignal((prev) => ({
              seq: (prev?.seq ?? 0) + 1,
              direction: decision.direction,
            }));
          }
          return;
        case "theme-gallery-preview":
          setPreviewThemeId(decision.themeId);
          return;
        case "theme-gallery-apply":
          applyThemeGallery(decision.themeId);
          return;
        case "theme-gallery-cancel":
          cancelThemeGallery();
          return;
        case "slots-cancel-sweep":
          slotsSession.cancelSweep();
          return;
        case "slots-copy":
          void slotsSession.copyNow();
          return;
        case "pinned-participation-missing":
          showFeedback(
            "Selected calendar copy is no longer available — open event details to choose an active copy.",
            true,
          );
          return;
        case "rsvp-pinned-or-selected": {
          void store
            .rsvpEvent(decision.event, decision.responseStatus, {
              explicitParticipationKey: decision.explicitParticipationKey,
            })
            .then(() => {
              const label =
                decision.responseStatus === "accepted"
                  ? "Yes"
                  : decision.responseStatus === "tentative"
                    ? "Maybe"
                    : "No";
              showFeedback(`RSVP updated (${label}).`);
            })
            .catch((err) => {
              showFeedback(
                err instanceof Error ? err.message : "Failed updating RSVP.",
                true,
              );
            });
          return;
        }
        case "join-verified-meeting":
          openVerifiedCallOrConflictPicker(decision.url);
          return;
        case "no-verified-meeting-link":
          if (
            !selectedEventState &&
            !focusedMergeKey &&
            agendaBundle.pillJoinTargets.length > 1
          ) {
            setAgendaOpenSignal((s) => s + 1);
          } else {
            showFeedback("No verified HTTPS video call link on this event.", true);
          }
          return;
        case "dispatch": {
          const act = decision.action;
          switch (act.type) {
            case "step-period":
              store.setAnchorDateKey(
                formatDateKeyInTimeZone(act.nextAnchorDate, state.timeZone),
              );
              return;
            case "focus-event":
              setFocusedMergeKey(act.event.mergeKey);
              setSelectedEventState((prev) =>
                prev && prev.mergeKey === act.event.mergeKey ? prev : null,
              );
              return;
            case "today":
              store.jumpToToday();
              requestScrollToNow("center");
              return;
            case "set-view":
              void store.setViewMode(act.viewMode, act.nDays);
              if (act.viewMode !== "month") {
                requestScrollToNow("if-out-of-view");
              }
              return;
            case "open-quick-create":
              setDetailSheetOpen(false);
              setQuickDraftSession({ slotRange: null, isAllDay: false });
              return;
            case "toggle-slots":
              handleToggleSlotsMode();
              return;
            case "exit-slots":
              slotsSession.exit();
              return;
            case "toggle-timezone-gutter":
              void store.toggleTimezoneGutter();
              return;
            case "open-search":
              setCommandCenterOpen(false);
              setShortcutHudOpen(false);
              setSearchOpen(true);
              return;
            case "close-search":
              setSearchOpen(false);
              return;
            case "open-event":
              setFocusedMergeKey(act.event.mergeKey);
              setSelectedEventState((prev) =>
                prev && prev.mergeKey === act.event.mergeKey
                  ? prev
                  : {
                      mergeKey: act.event.mergeKey,
                      pinnedParticipationKey: null,
                      isExplicitPin: false,
                    },
              );
              setDetailSheetOpen(true);
              return;
            case "edit-event":
              setFocusedMergeKey(act.event.mergeKey);
              setSelectedEventState((prev) =>
                prev && prev.mergeKey === act.event.mergeKey
                  ? prev
                  : {
                      mergeKey: act.event.mergeKey,
                      pinnedParticipationKey: null,
                      isExplicitPin: false,
                    },
              );
              setDetailSheetOpen(true);
              setDetailIntentSignal((prev) => ({
                seq: (prev?.seq ?? 0) + 1,
                kind: "edit",
              }));
              return;
            case "delete-event":
              setFocusedMergeKey(act.event.mergeKey);
              setSelectedEventState((prev) =>
                prev && prev.mergeKey === act.event.mergeKey
                  ? prev
                  : {
                      mergeKey: act.event.mergeKey,
                      pinnedParticipationKey: null,
                      isExplicitPin: false,
                    },
              );
              setDetailSheetOpen(true);
              setDetailIntentSignal((prev) => ({
                seq: (prev?.seq ?? 0) + 1,
                kind: "arm-delete",
              }));
              return;
            case "toggle-shortcut-hud":
              setShortcutHudOpen((prev) => !prev);
              return;
            case "close-shortcut-hud":
              setShortcutHudOpen(false);
              return;
            case "toggle-theme-gallery":
              if (themeSheetVisible) {
                cancelThemeGallery();
              } else {
                openThemeGallery();
              }
              return;
            case "close-theme-gallery":
              cancelThemeGallery();
              return;
            case "toggle-command-center":
              setSearchOpen(false);
              setShortcutHudOpen(false);
              setCommandCenterOpen((prev) => !prev);
              return;
            case "close-command-center":
              setCommandCenterOpen(false);
              return;
            case "clear-selection":
              if (detailSheetOpen) {
                setDetailSheetOpen(false);
              } else {
                setSelectedEventState(null);
                setFocusedMergeKey(null);
              }
              return;
            case "toggle-account":
              void store.toggleAccountVisibility(act.accountId).catch((err) => {
                showFeedback(
                  err instanceof Error ? err.message : "Failed toggling account.",
                  true,
                );
              });
              return;
            case "solo-account":
              store.toggleSoloAccount(act.accountId);
              return;
            case "show-all-accounts":
              void store.showAllAccounts();
              return;
            case "sync":
              void store.syncNow({ triggerProviderSync: true });
              return;
            case "cancel-event-drag":
              touchDrag.cancelActiveDrag();
              touchDrag.dismissRecurringDropPrompt();
              return;
            case "suppress-during-drag":
            case "join-meeting":
            case "no-meeting-link":
            case "rsvp-event":
              return;
          }
        }
      }
    },
    [
      agendaBundle.pillJoinTargets.length,
      applyThemeGallery,
      cancelThemeGallery,
      detailSheetOpen,
      focusedMergeKey,
      handleToggleSlotsMode,
      openThemeGallery,
      openVerifiedCallOrConflictPicker,
      requestScrollToNow,
      selectedEventState,
      showFeedback,
      slotsSession,
      state.timeZone,
      store,
      themeSheetVisible,
      touchDrag,
    ],
  );

  const keyboardSelectedMergeKey = useMemo(() => {
    if (!selectedEventState) return null;
    if (detailSheetOpen) return selectedEventState.mergeKey;
    return horizonEvents.some((e) => e.mergeKey === selectedEventState.mergeKey)
      ? selectedEventState.mergeKey
      : null;
  }, [detailSheetOpen, horizonEvents, selectedEventState]);

  useHardwareKeyboard({
    enabled: connState.ready && connState.activeTarget !== null,
    context: {
      viewMode: state.viewMode,
      nDays: state.nDays,
      anchorDate: anchorDateObj,
      timeZone: state.timeZone,
      visibleEvents: horizonEvents,
      allEvents: state.mergedEvents,
      invitedJoinFallbackUrl,
      accounts: state.accounts,
      focusedMergeKey,
      selectedMergeKey: keyboardSelectedMergeKey,
      pinnedParticipationKey:
        keyboardSelectedMergeKey !== null
          ? (selectedEventState?.pinnedParticipationKey ?? null)
          : null,
      isExplicitParticipationPin:
        keyboardSelectedMergeKey !== null &&
        Boolean(selectedEventState?.isExplicitPin),
      activeOverlay: activeKeyboardOverlay,
      isBlockingModalOpen,
      isSlotsActive: slotsSession.active,
      hasActiveSlotsSweep: slotsSession.isSweeping,
      isEventDragActive: touchDrag.isDragging,
      committedThemeId: connState.themeId,
      previewThemeId: themeSheetVisible ? previewThemeId : null,
      now: new Date(state.nowMs),
    },
    onDecision: handleHardwareKeyboardDecision,
  });

  const activeFloatingPill = touchDrag.floatingPill ?? slotSweepPill;
  const hasSyncIssue =
    Boolean(state.syncError) ||
    Boolean(connState.recoveryBannerMessage) ||
    state.accounts.some((a) => Boolean(a.syncError));

  return (
    <View
      style={[styles.root, { backgroundColor: theme.canvas.appBg }]}
      onLayout={handleRootLayout}
    >
      <StatusBar style={theme.statusBarStyle} />

      {/* Offscreen Simulator Verification Mount (Only active when DAVECAL_IOS_BOOT_PROBE=1, unmounts once receipt settles) */}
      {isSimulatorBootProbeEnabled &&
      probeData &&
      connState.ready &&
      !bootProbeFinished ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.offscreenProbeContainer}
        >
          <View style={styles.offscreenProbePane}>
            <MobileHeader
              theme={theme}
              topInset={0}
              range={probeData.timeRange}
              viewMode="nday"
              nDays={3}
              todayKey={SELF_TEST_ANCHOR_DATE}
              anchorDateKey={SELF_TEST_ANCHOR_DATE}
              isSyncing={false}
              hasSyncIssue={false}
              accountCount={SELF_TEST_ACCOUNTS.length}
              timezoneGutterOpen
              displayTimeZoneCount={3}
              onStepHorizon={() => {}}
              onJumpToToday={() => {}}
              onSelectViewMode={() => {}}
              onToggleTimezoneGutter={() => {}}
              onOpenTimezonePicker={() => {}}
              onSyncNow={() => {}}
              onOpenThemePicker={() => {}}
              onOpenSettings={() => {}}
            />
            <MobileAccountBar
              theme={theme}
              accounts={SELF_TEST_ACCOUNTS}
              soloAccountId={null}
              recoveryBannerMessage={null}
              onToggleAccount={() => {}}
              onSoloAccount={() => {}}
              onShowAllAccounts={() => {}}
              onOpenAccountSettings={() => {}}
              onAddAccount={() => {}}
              onReconnectAccount={() => {}}
              onOpenConnectionSettings={() => {}}
            />
            <MobileTimeGrid
              theme={theme}
              range={probeData.timeRange}
              events={probeData.merged}
              nowMs={Date.parse(SELF_TEST_NOW_ISO)}
              isSyncing={false}
              timezoneGutterOpen
              displayTimeZones={[
                "America/Los_Angeles",
                "America/New_York",
                "Europe/London",
              ]}
              isEventDragging={false}
              eventDragPreview={null}
              createEventTouchHandlers={() => NOOP_TOUCH_HANDLERS}
              onNotifyParentScrollBegin={() => {}}
              onRefreshSync={() => {}}
              onStepHorizon={() => {}}
              onSelectEvent={() => {}}
              onOpenQuickCreateDraft={() => {}}
              onTimelineReady={(metrics) => {
                setProbeTimeGridMetrics((prev) => prev ?? metrics);
              }}
            />
          </View>

          <View style={styles.offscreenProbePane}>
            <MobileMonthGrid
              theme={theme}
              range={probeData.monthRange}
              events={probeData.merged}
              isEventDragging={false}
              eventDragPreview={null}
              createEventTouchHandlers={() => NOOP_TOUCH_HANDLERS}
              onStepHorizon={() => {}}
              onSelectEvent={() => {}}
              onOpenQuickCreateDraft={() => {}}
              onMonthRowsReady={(metrics) => {
                setProbeMonthGridMetrics((prev) => prev ?? metrics);
              }}
            />
          </View>

          <View style={styles.offscreenProbePane}>
            <QuickCreateSheet
              open
              autoFocus={false}
              allowModalPopups={false}
              theme={theme}
              bottomInset={0}
              connectionEpoch={0}
              nowMs={Date.parse(SELF_TEST_NOW_ISO)}
              timeZone="America/Los_Angeles"
              accounts={SELF_TEST_ACCOUNTS}
              calendars={SELF_TEST_CALENDARS}
              events={SELF_TEST_EVENTS}
              soloAccountId={null}
              defaultAccountId="probe-work"
              initialSlotRange={null}
              initialSlotIsAllDay={false}
              videoPrefs={connState.videoCallPreferences}
              onSaveVideoPreferences={async () => {}}
              onSubmit={async () => {}}
              onClose={() => {}}
              onSheetReady={(metrics) => {
                setProbeQuickCreateMetrics((prev) => prev ?? metrics);
              }}
            />
            <EventDetailSheetContent
              theme={theme}
              event={probeData.merged[0]}
              accounts={SELF_TEST_ACCOUNTS}
              calendars={SELF_TEST_CALENDARS}
              events={SELF_TEST_EVENTS}
              timeZone="America/Los_Angeles"
              selectedParticipationKey={null}
              isExplicitParticipationPin={false}
              onSelectParticipation={() => {}}
              onOpenEdit={() => {}}
              onRsvp={async () => {}}
              onDelete={async () => {}}
              onClose={() => {}}
              onSheetReady={(metrics) => {
                setProbeDetailSheetMetrics((prev) => prev ?? metrics);
              }}
            />
          </View>
        </View>
      ) : null}

      {/* Main Screen Routing: Loading -> Onboarding -> Full Multi-Account Calendar Workspace */}
      {!connState.ready ? (
        <View style={styles.loadingBox}>
          {state.bootError ? (
            <Text style={styles.bootErrorText}>{state.bootError}</Text>
          ) : (
            <ActivityIndicator color={theme.canvas.ctaBg} />
          )}
        </View>
      ) : !connState.activeTarget ? (
        <View style={styles.flexOne}>
          <View
            style={[
              styles.onboardingHeader,
              {
                paddingTop: Math.max(insets.top, 12) + 8,
                backgroundColor: theme.topSafeAreaBg,
                borderBottomColor: theme.canvas.headerBorder,
              },
            ]}
          >
            <View style={styles.onboardingHeaderRow}>
              <View style={styles.flexOne}>
                <Text
                  testID="davecal-ios-shell-ready"
                  accessibilityLabel="davecal-ios-shell-ready"
                  style={[
                    styles.brandTitle,
                    {
                      color: theme.canvas.headerInk,
                      fontFamily: theme.typography.bodyFontFamily,
                    },
                  ]}
                >
                  davecal · iOS
                </Text>
                <Text
                  style={[
                    styles.onboardingSubtitle,
                    { color: theme.canvas.headerMuted },
                  ]}
                >
                  {theme.code} · {theme.name} ({ALL_NATIVE_THEME_EDITIONS.length} editions)
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={openThemeGallery}
                style={[
                  styles.onboardingThemeBtn,
                  {
                    backgroundColor: theme.canvas.ctaBg,
                  },
                ]}
              >
                <Text style={[styles.onboardingThemeBtnText, { color: theme.canvas.ctaInk }]}>
                  Themes
                </Text>
              </Pressable>
            </View>
          </View>

          <OnboardingScreen
            theme={theme}
            bundleIdentifier={bundleId}
            bundledClientId={connState.bundledStandaloneClientId}
            savedClientId={connState.savedStandaloneClientId}
            bottomInset={insets.bottom}
            onConnectStandalone={async ({ overrideClientId, useBundledClient }) => {
              await store.runInteractiveAuth(() =>
                controller.switchToStandalone({ overrideClientId, useBundledClient }),
              );
            }}
            onConnectCloud={async (serverUrl, ownerSecret) => {
              await store.runInteractiveAuth(() =>
                controller.switchToCloud({
                  rawUrl: serverUrl,
                  rawOwnerSecret: ownerSecret,
                }),
              );
            }}
          />
        </View>
      ) : (
        <KeyboardAvoidingView
          style={styles.flexOne}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          {/* Top Header */}
          <MobileHeader
            theme={theme}
            topInset={insets.top}
            range={state.activeHorizon}
            viewMode={state.viewMode}
            nDays={state.nDays}
            todayKey={state.todayKey}
            anchorDateKey={state.anchorDateKey}
            isSyncing={state.isSyncing}
            hasSyncIssue={hasSyncIssue}
            accountCount={state.accounts.length}
            timezoneGutterOpen={state.timezoneGutterOpen}
            displayTimeZoneCount={state.displayTimeZones.length}
            isHorizonOutsideSyncWindow={state.isHorizonOutsideSyncWindow}
            slotsActive={slotsSession.active}
            onStepHorizon={(dir) => store.stepHorizon(dir)}
            onJumpToToday={() => {
              store.jumpToToday();
              requestScrollToNow("center");
            }}
            onSelectViewMode={(mode, nextNDays) => {
              void store.setViewMode(mode, nextNDays);
              if (mode !== "month") {
                requestScrollToNow("if-out-of-view");
              }
            }}
            onToggleTimezoneGutter={() => {
              void store.toggleTimezoneGutter();
            }}
            onOpenTimezonePicker={() => {
              if (!state.timezoneGutterOpen) {
                void store.setTimezoneGutterOpen(true);
              }
              setTzPickerVisible(true);
            }}
            onSyncNow={() => {
              void store.syncNow({ triggerProviderSync: true });
            }}
            onOpenThemePicker={openThemeGallery}
            onOpenSettings={() => setSettingsVisible(true)}
            onOpenSearch={() => {
              setCommandCenterOpen(false);
              setShortcutHudOpen(false);
              setSearchOpen(true);
            }}
            onOpenCommandCenter={() => {
              setSearchOpen(false);
              setShortcutHudOpen(false);
              setCommandCenterOpen((prev) => !prev);
            }}
            onToggleSlotsMode={handleToggleSlotsMode}
          />

          {/* Persistent Active / Upcoming Invited Meeting Countdown Pill + Conflict Picker */}
          <MeetingCountdownPill
            theme={theme}
            snapshot={agendaBundle.menuBarSnapshot}
            pillJoinTargets={agendaBundle.pillJoinTargets}
            bottomInset={insets.bottom}
            openSheetSignal={agendaOpenSignal}
            onFocusAgendaItem={(item) => {
              const targetEvt = state.mergedEvents.find(
                (ev) => ev.mergeKey === item.mergeKey,
              );
              if (targetEvt) {
                const dateKey = resolveEventDateKey(targetEvt, state.timeZone);
                store.setAnchorDateKey(dateKey);
                setFocusedMergeKey(targetEvt.mergeKey);
                setSelectedEventState({
                  mergeKey: targetEvt.mergeKey,
                  pinnedParticipationKey: null,
                  isExplicitPin: false,
                });
                setDetailSheetOpen(true);
              }
            }}
            onFeedback={showFeedback}
          />

          {/* Horizontal Multi-Account Bar + 1-Tap Expired Reconnect Banner */}
          <MobileAccountBar
            theme={theme}
            accounts={state.accounts}
            soloAccountId={state.soloAccountId}
            recoveryBannerMessage={connState.recoveryBannerMessage}
            onToggleAccount={(accountId) => {
              void store.toggleAccountVisibility(accountId).catch((err) => {
                showFeedback(
                  err instanceof Error ? err.message : "Failed toggling account.",
                  true,
                );
              });
            }}
            onSoloAccount={(accountId) => store.toggleSoloAccount(accountId)}
            onShowAllAccounts={() => {
              void store.showAllAccounts();
            }}
            onOpenAccountSettings={(acct) => setAccountSheetAccountId(acct.id)}
            onAddAccount={() => {
              void store
                .runInteractiveAuth(() => controller.connectGoogleAccount())
                .catch((err) => {
                  showFeedback(
                    err instanceof Error ? err.message : "Account sign-in cancelled.",
                    true,
                  );
                });
            }}
            onReconnectAccount={(acct) => {
              void store
                .runInteractiveAuth(() =>
                  controller.connectGoogleAccount({
                    loginHint: acct.email,
                    expectedAccountId: acct.id,
                  }),
                )
                .catch((err) => {
                  showFeedback(
                    err instanceof Error ? err.message : "Reconnect failed.",
                    true,
                  );
                });
            }}
            onOpenConnectionSettings={() => setSettingsVisible(true)}
          />

          {/* Transient Sync / Action Toast Banner */}
          {state.syncError || statusMessage ? (
            <View
              testID="workspace-status-banner"
              style={[
                styles.toastBanner,
                {
                  backgroundColor:
                    state.syncError || statusMessage?.isError
                      ? "rgba(225, 29, 72, 0.16)"
                      : theme.canvas.toastBg,
                  borderColor:
                    state.syncError || statusMessage?.isError
                      ? "rgba(244, 63, 94, 0.55)"
                      : theme.canvas.toastBorder,
                },
              ]}
            >
              <Text
                numberOfLines={2}
                style={[
                  styles.toastText,
                  {
                    color:
                      state.syncError || statusMessage?.isError
                        ? "#FDA4AF"
                        : theme.canvas.toastInk,
                  },
                ]}
              >
                {state.syncError ?? statusMessage?.text}
              </Text>
            </View>
          ) : null}

          {/* Active Calendar Grid: TimeGrid (Day / 2-7 N-Day / Week) or MonthGrid */}
          <View style={styles.flexOne}>
            {state.viewMode === "month" ? (
              <MobileMonthGrid
                theme={theme}
                range={state.activeHorizon}
                events={gridEvents}
                rawEventsForSemantics={horizonEvents}
                accountColorById={accountColorById}
                syncedWindowStartMs={state.syncedWindowStartMs}
                syncedWindowEndMs={state.syncedWindowEndMs}
                selectedEventKey={selectedEventState?.mergeKey ?? null}
                focusedEventKey={focusedMergeKey}
                isEventDragging={touchDrag.isDragging}
                eventDragPreview={touchDrag.dragPreview}
                createEventTouchHandlers={touchDrag.createEventTouchHandlers}
                onRegisterMonthMetricsAccessor={(fn) => {
                  monthMetricsAccessorRef.current = fn;
                }}
                onStepHorizon={(dir) => store.stepHorizon(dir)}
                onSelectEvent={handleSelectEventOnGrid}
                onOpenQuickCreateDraft={handleOpenQuickCreateDraft}
                onOverflowOpenChange={setMonthOverflowOpen}
              />
            ) : (
              <MobileTimeGrid
                theme={theme}
                range={state.activeHorizon}
                events={gridEvents}
                rawEventsForSemantics={horizonEvents}
                accountColorById={accountColorById}
                nowMs={state.nowMs}
                isSyncing={state.isSyncing}
                timezoneGutterOpen={state.timezoneGutterOpen}
                displayTimeZones={state.displayTimeZones}
                syncedWindowStartMs={state.syncedWindowStartMs}
                syncedWindowEndMs={state.syncedWindowEndMs}
                selectedEventKey={selectedEventState?.mergeKey ?? null}
                focusedEventKey={focusedMergeKey}
                slotsSession={slotsSession}
                scrollCurrentTimeRequest={scrollCurrentTimeRequest}
                isEventDragging={touchDrag.isDragging}
                eventDragPreview={touchDrag.dragPreview}
                createEventTouchHandlers={touchDrag.createEventTouchHandlers}
                onNotifyParentScrollBegin={touchDrag.notifyParentScrollBegin}
                onRegisterViewportAccessors={(acc) => {
                  timeGridMetricsAccessorRef.current = acc.getTimeGridMetrics;
                  bannerMetricsAccessorRef.current = acc.getBannerStripMetrics;
                  autoScrollTimeGridRef.current = acc.autoScrollBy;
                }}
                onRefreshSync={() => {
                  void store.syncNow({ triggerProviderSync: true });
                }}
                onStepHorizon={(dir) => store.stepHorizon(dir)}
                onSelectEvent={handleSelectEventOnGrid}
                onOpenQuickCreateDraft={handleOpenQuickCreateDraft}
                onRemoveTimeZone={(tz) => {
                  void store.removeDisplayTimeZone(tz);
                }}
                onOpenTimezonePicker={() => {
                  if (!state.timezoneGutterOpen) {
                    void store.setTimezoneGutterOpen(true);
                  }
                  setTzPickerVisible(true);
                }}
                onSlotDragPillChange={setSlotSweepPill}
              />
            )}

            {/* Floating + Quick Create Button when no inline QuickCreateSheet or SlotsToolbar is open */}
            {!quickDraftSession &&
            !slotsSession.active &&
            !touchDrag.isDragging ? (
              <Pressable
                testID="fab-open-quick-create"
                accessibilityRole="button"
                accessibilityLabel="Quick create event"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setDetailSheetOpen(false);
                  setQuickDraftSession({ slotRange: null, isAllDay: false });
                }}
                style={[
                  styles.fabBtn,
                  theme.cardShadow,
                  {
                    bottom: Math.max(insets.bottom, 14) + 8,
                    backgroundColor: theme.canvas.ctaBg,
                  },
                ]}
              >
                <Text style={[styles.fabText, { color: theme.canvas.ctaInk }]}>+</Text>
              </Pressable>
            ) : null}
          </View>

          {/* In-Tree Docked NLP Quick Create Sheet (Keeps Grid Above Live & Touchable) */}
          <QuickCreateSheet
            open={quickDraftSession !== null}
            theme={theme}
            bottomInset={insets.bottom}
            connectionEpoch={connState.connectionEpoch}
            nowMs={state.nowMs}
            timeZone={state.timeZone}
            accounts={state.accounts}
            calendars={state.calendars}
            events={state.events}
            soloAccountId={state.soloAccountId}
            defaultAccountId={state.quickCreateWriteAccountId}
            initialSlotRange={quickDraftSession?.slotRange ?? null}
            initialSlotIsAllDay={quickDraftSession?.isAllDay ?? false}
            videoPrefs={connState.videoCallPreferences}
            externalCommandSignal={quickExternalCommandSignal}
            onSaveVideoPreferences={async (nextPrefs) => {
              await controller.setVideoCallPreferences(nextPrefs);
            }}
            onSelectManualWriteAccount={(accountId) => {
              store.setManualWriteAccountId(accountId);
            }}
            onDraftChange={setLiveQuickGhostDraft}
            onSubmit={async (
              createRequest,
              { idempotencyKey, previousRequestFingerprint },
            ) => {
              const created = await store.createEvent(createRequest, {
                idempotencyKey,
                previousRequestFingerprint,
              });
              showFeedback(`Created "${created.title}".`);
              void Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success,
              ).catch(() => {});
            }}
            onClose={closeQuickCreateDraft}
          />

          {/* Docked Availability Slots Toolbar (Multi-Pocket, 1–5 TZ, Auto-Copy, Copy + Native Share) */}
          <SlotsToolbar
            session={slotsSession}
            theme={theme}
            bottomInset={insets.bottom}
            nowMs={state.nowMs}
            onOpenTimezonePicker={() => {
              if (!state.timezoneGutterOpen) {
                void store.setTimezoneGutterOpen(true);
              }
              setTzPickerVisible(true);
            }}
            onRemoveTimeZone={(tz) => {
              void store.removeDisplayTimeZone(tz);
            }}
          />
        </KeyboardAvoidingView>
      )}

      {/* Sub-Millisecond Instant Event Search Overlay (With Hidden-Account Toggle & Auto-Reveal) */}
      <SearchSheet
        open={searchOpen}
        theme={theme}
        topInset={insets.top}
        bottomInset={insets.bottom}
        nowMs={state.nowMs}
        timeZone={state.timeZone}
        accounts={state.accounts}
        calendars={state.calendars}
        events={state.events}
        visibleMergedEvents={state.mergedEvents}
        accountColorById={accountColorById}
        stepSignal={searchStepSignal}
        onClose={() => setSearchOpen(false)}
        onSelectHit={handleSelectSearchHit}
      />

      {/* Command Center (Cmd+K) & Hardware Keyboard Shortcut Guide (?) */}
      <CommandCenterSheet
        open={commandCenterOpen}
        theme={theme}
        topInset={insets.top}
        bottomInset={insets.bottom}
        nowMs={state.nowMs}
        timeZone={state.timeZone}
        accounts={state.accounts}
        viewMode={state.viewMode}
        nDays={state.nDays}
        activeThemeId={connState.themeId}
        stepSignal={commandStepSignal}
        onClose={() => setCommandCenterOpen(false)}
        onExecuteAction={executeCommandCenterAction}
      />

      <ShortcutHudSheet
        open={shortcutHudOpen}
        theme={theme}
        topInset={insets.top}
        bottomInset={insets.bottom}
        onClose={() => setShortcutHudOpen(false)}
      />

      {/* Floating Live Timestamp Pill During Active Touch Event Drag or Empty-Slot Sweep */}
      {activeFloatingPill ? (
        <View
          testID="floating-drag-timestamp-pill"
          pointerEvents="none"
          style={[
            styles.floatingPill,
            theme.cardShadow,
            {
              top: Math.max(insets.top + 8, activeFloatingPill.pageY - 62),
              left: Math.max(
                12,
                Math.min(
                  Math.max(12, rootBounds.width - 216),
                  activeFloatingPill.pageX - 96,
                ),
              ),
              backgroundColor: theme.palette.dragPreview.fill,
              borderColor: theme.palette.dragPreview.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.floatingPillTitle,
              { color: theme.palette.dragPreview.ink },
            ]}
          >
            {activeFloatingPill.title}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              styles.floatingPillTime,
              {
                color: theme.palette.dragPreview.metaInk,
                fontFamily: theme.typography.monoFontFamily,
              },
            ]}
          >
            {activeFloatingPill.label}
          </Text>
        </View>
      ) : null}

      {/* Recurring Move Scope Action Sheet ("This event" vs "This and following events") */}
      <Modal
        visible={touchDrag.pendingRecurringDrop !== null}
        transparent
        animationType="fade"
        onRequestClose={touchDrag.dismissRecurringDropPrompt}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            testID="recurring-scope-backdrop"
            accessibilityRole="button"
            accessibilityLabel="Cancel recurring move"
            onPress={touchDrag.dismissRecurringDropPrompt}
            style={StyleSheet.absoluteFill}
          />
          <View
            testID="recurring-drop-scope-sheet"
            style={[
              styles.actionSheetCard,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
                marginBottom: Math.max(insets.bottom, 16),
              },
            ]}
          >
            <Text style={[styles.sheetEyebrow, { color: theme.canvas.panelMuted }]}>
              MOVE RECURRING EVENT
            </Text>
            <Text
              numberOfLines={2}
              style={[styles.sheetHeading, { color: theme.canvas.panelInk }]}
            >
              {touchDrag.pendingRecurringDrop?.event.title || "(No title)"}
            </Text>
            <Text
              style={[
                styles.sheetSubcopy,
                {
                  color: theme.canvas.panelMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              → {touchDrag.pendingRecurringDrop?.previewLabel}
            </Text>

            <Pressable
              testID="recurring-scope-single-btn"
              accessibilityRole="button"
              disabled={!touchDrag.pendingRecurringDrop?.canApplySingle}
              onPress={() => touchDrag.confirmRecurringDropScope("single")}
              style={[
                styles.scopeChoiceBtn,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                  opacity: touchDrag.pendingRecurringDrop?.canApplySingle ? 1 : 0.45,
                },
              ]}
            >
              <Text style={[styles.scopeChoiceTitle, { color: theme.canvas.panelInk }]}>
                This event
              </Text>
              {touchDrag.pendingRecurringDrop?.singleDisabledReason ? (
                <Text style={styles.scopeDisabledReason}>
                  {touchDrag.pendingRecurringDrop.singleDisabledReason}
                </Text>
              ) : null}
            </Pressable>

            <Pressable
              testID="recurring-scope-following-btn"
              accessibilityRole="button"
              onPress={() => touchDrag.confirmRecurringDropScope("following")}
              style={[
                styles.scopeChoiceBtn,
                {
                  backgroundColor: theme.canvas.ctaBg,
                  borderColor: theme.canvas.ctaBg,
                },
              ]}
            >
              <Text style={[styles.scopeChoiceTitle, { color: theme.canvas.ctaInk }]}>
                This and following events
              </Text>
            </Pressable>

            <Pressable
              testID="recurring-scope-cancel-btn"
              accessibilityRole="button"
              onPress={touchDrag.dismissRecurringDropPrompt}
              style={[
                styles.scopeCancelBtn,
                { borderColor: theme.canvas.subtleBorder },
              ]}
            >
              <Text style={[styles.scopeCancelText, { color: theme.canvas.panelMuted }]}>
                Cancel
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* Unified Event Detail / RSVP / Recurrence / Full Edit Bottom Sheet */}
      <EventDetailSheet
        visible={detailSheetOpen}
        theme={theme}
        connectionEpoch={connState.connectionEpoch}
        invalidatedReason={connState.invalidatedReason}
        event={inspectedEvent}
        accounts={state.accounts}
        calendars={state.calendars}
        events={state.events}
        accountColorById={accountColorById}
        timeZone={state.timeZone}
        videoPrefs={connState.videoCallPreferences}
        selectedParticipationKey={selectedEventState?.pinnedParticipationKey ?? null}
        isExplicitParticipationPin={Boolean(selectedEventState?.isExplicitPin)}
        externalIntentSignal={detailIntentSignal}
        onEditModeChange={setDetailEditingActive}
        onSelectParticipation={(key, isExplicit) => {
          setSelectedEventState((prev) =>
            prev
              ? {
                  ...prev,
                  pinnedParticipationKey: key,
                  isExplicitPin: isExplicit,
                }
              : prev,
          );
        }}
        onSaveVideoPreferences={async (nextPrefs) => {
          await controller.setVideoCallPreferences(nextPrefs);
        }}
        onRefreshFromServer={async () => {
          await store.syncNow({ triggerProviderSync: true });
        }}
        onRsvp={async (targetEvent, participation, choice) => {
          const pKey = `${participation.accountId}::${participation.subCalendarId}::${participation.eventId}`;
          await store.rsvpEvent(targetEvent, choice, {
            accountId: participation.accountId,
            explicitParticipationKey: pKey,
          });
          const label =
            choice === "accepted" ? "Yes" : choice === "tentative" ? "Maybe" : "No";
          showFeedback(`RSVP updated (${label}).`);
        }}
        onUpdateEvent={async (targetEventId, patch, opts) =>
          store.updateEvent(targetEventId, patch, {
            explicitParticipationKey: opts.explicitParticipationKey,
            idempotencyKey: opts.idempotencyKey,
            expectedEtag: opts.expectedEtag,
            expectedChangeSeq: opts.expectedChangeSeq,
            attendeeMetaByEmail: opts.attendeeMetaByEmail,
          })
        }
        onDeleteEvent={async (targetEvent, participation, opts) => {
          const deletingMergeKey = computeEventMergeKey({
            iCalUid: targetEvent.iCalUid,
            eventId: targetEvent.primaryEventId,
            startIso: targetEvent.startIso,
            isAllDay: targetEvent.isAllDay,
          });
          const pKey = `${participation.accountId}::${participation.subCalendarId}::${participation.eventId}`;
          await store.deleteEvent(targetEvent, {
            scope: opts.scope,
            explicitParticipationKey: pKey,
            expectedEtag: opts.expectedEtag,
            expectedChangeSeq: opts.expectedChangeSeq,
          });
          setSelectedEventState((prev) => {
            if (prev?.mergeKey !== deletingMergeKey) {
              return prev;
            }
            setDetailSheetOpen(false);
            return null;
          });
          showFeedback(
            `Deleted "${targetEvent.title || "event"}"${
              opts.scope === "following" ? " and following" : ""
            }.`,
          );
        }}
        onNavigateMergeKey={(nextMergeKey) => {
          if (!nextMergeKey) {
            setDetailSheetOpen(false);
            setSelectedEventState(null);
            return;
          }
          setSelectedEventState((prev) => ({
            mergeKey: nextMergeKey,
            pinnedParticipationKey: prev?.pinnedParticipationKey ?? null,
            isExplicitPin: prev?.isExplicitPin ?? false,
          }));
        }}
        onClose={() => {
          // Closing Detail preserves `selectedEventState` so subsequent drag uses the user's chosen copy.
          setDetailSheetOpen(false);
        }}
        onFeedback={showFeedback}
      />

      {/* Account & Sub-Calendar Settings Bottom Sheet */}
      <AccountSettingsSheet
        visible={openAccountForSheet !== null}
        theme={theme}
        account={openAccountForSheet}
        calendars={state.calendars}
        isSoloed={
          openAccountForSheet !== null &&
          state.soloAccountId === openAccountForSheet.id
        }
        onClose={() => setAccountSheetAccountId(null)}
        onSoloAccount={(accountId) => store.toggleSoloAccount(accountId)}
        onPatchAccount={async (accountId, patch) => {
          await store.patchAccount(accountId, patch);
        }}
        onReconnectAccount={async (account) => {
          await store.runInteractiveAuth(() =>
            controller.connectGoogleAccount({
              loginHint: account.email,
              expectedAccountId: account.id,
            }),
          );
        }}
        onDisconnectAccount={async (accountId) => {
          await controller.removeAccount(accountId);
        }}
      />

      {/* 1–5 Secondary Timezone Picker Sheet */}
      <TimezonePickerSheet
        visible={tzPickerVisible}
        theme={theme}
        displayTimeZones={state.displayTimeZones}
        referenceDateYmd={state.anchorDateKey}
        onClose={() => setTzPickerVisible(false)}
        onToggleTimeZone={(tz) => {
          void store.toggleDisplayTimeZone(tz);
        }}
        onAddCustomTimeZone={(tz) => {
          void store.addDisplayTimeZone(tz);
        }}
      />

      {/* 12-Edition Chromatic Theme Gallery Sheet (Live Temporary Preview + Cancel Revert + Pin B + 1-Tap A↔B Swap) */}
      <ThemeGallerySheet
        open={themeSheetVisible}
        theme={theme}
        committedThemeId={connState.themeId}
        pinnedThemeId={connState.pinnedThemeId}
        previewThemeId={previewThemeId}
        bottomInset={insets.bottom}
        onPreviewTheme={(nextId) => setPreviewThemeId(nextId)}
        onApplyTheme={applyThemeGallery}
        onCancel={cancelThemeGallery}
        onPinTheme={(pinId) => {
          const edition = getNativeThemeEdition(pinId);
          void controller
            .setPinnedThemeId(pinId)
            .then(() => {
              showFeedback(`Pinned ${edition.code} · ${edition.name} as B.`);
            })
            .catch((err) => {
              showFeedback(
                err instanceof Error ? err.message : "Failed pinning theme.",
                true,
              );
            });
        }}
        onSwapPinnedTheme={() => {
          setPreviewThemeId(null);
          void controller.swapPinnedTheme().catch((err) => {
            showFeedback(
              err instanceof Error ? err.message : "Failed swapping theme.",
              true,
            );
          });
        }}
      />

      {/* Dual-Mode Connection & Alert Preferences Settings Modal */}
      {connState.activeTarget ? (
        <SettingsModal
          visible={settingsVisible}
          theme={theme}
          bundleIdentifier={bundleId}
          activeTarget={connState.activeTarget}
          accounts={state.accounts}
          savedStandaloneClientId={connState.savedStandaloneClientId}
          bundledStandaloneClientId={connState.bundledStandaloneClientId}
          preMeetingAlertLeadMinutes={connState.preMeetingAlertLeadMinutes}
          notificationPermissionStatus={notificationPermissionStatus}
          onRequestNotificationPermission={async () => {
            const coord = notificationsCoordinatorRef.current;
            if (!coord) return;
            const perm = await coord.requestPermissionExplicitly();
            setNotificationPermissionStatus(perm);
            await coord.reconcile({
              ready: connState.ready,
              isBootProbeActive: isSimulatorBootProbeEnabled,
              target: connState.activeTarget,
              invalidatedReason: connState.invalidatedReason,
              keychainLockedError: connState.keychainLockedError,
              accounts: state.accounts,
              calendars: state.calendars,
              rawEvents: state.events,
              mergedEvents: state.mergedEvents,
              soloAccountId: state.soloAccountId,
              leadMinutes: connState.preMeetingAlertLeadMinutes,
              nowMs: state.nowMs,
              timeZone: state.timeZone,
              allowPermissionPrompt: false,
            });
          }}
          onSetAlertLeadMinutes={async (mins) => {
            await controller.setPreMeetingAlertLeadMinutes(mins);
          }}
          onClose={() => setSettingsVisible(false)}
          onAddAccount={async (overrideClientId) => {
            await store.runInteractiveAuth(() =>
              controller.connectGoogleAccount({ overrideClientId }),
            );
          }}
          onReconnectAccount={async (account) => {
            await store.runInteractiveAuth(() =>
              controller.connectGoogleAccount({
                loginHint: account.email,
                expectedAccountId: account.id,
              }),
            );
          }}
          onToggleAccountEnabled={async (accountId, enabled) => {
            await store.patchAccount(accountId, { enabled });
          }}
          onRemoveAccount={async (accountId) => {
            await controller.removeAccount(accountId);
          }}
          onRefreshCloud={async () => {
            await store.syncNow({ triggerProviderSync: true });
          }}
          onSwitchToStandalone={async (overrideClientId, signal) => {
            await store.runInteractiveAuth(() =>
              controller.switchToStandalone({ overrideClientId, signal }),
            );
          }}
          onSwitchToCloud={async (serverUrl, ownerSecret, signal) => {
            await store.runInteractiveAuth(() =>
              controller.switchToCloud({
                rawUrl: serverUrl,
                rawOwnerSecret: ownerSecret,
                signal,
              }),
            );
          }}
          onDisconnect={async () => {
            await controller.disconnectActiveConnection({ purgeCredentials: true });
            setSettingsVisible(false);
          }}
        />
      ) : null}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Wave6WorkspaceShell />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flexOne: {
    flex: 1,
  },
  offscreenProbeContainer: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 360,
    height: 960,
    opacity: 0,
    zIndex: -1,
  },
  offscreenProbePane: {
    width: 360,
    height: 320,
  },
  loadingBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  bootErrorText: {
    color: "#FB7185",
    fontSize: 13,
    textAlign: "center",
  },
  onboardingHeader: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  onboardingHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  brandTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  onboardingSubtitle: {
    fontSize: 12,
    marginTop: 2,
  },
  onboardingThemeBtn: {
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  onboardingThemeBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  toastBanner: {
    marginHorizontal: 10,
    marginVertical: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  toastText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  fabBtn: {
    position: "absolute",
    right: 16,
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
  },
  fabText: {
    fontSize: 24,
    fontWeight: "600",
    lineHeight: 26,
  },
  floatingPill: {
    position: "absolute",
    width: 204,
    borderWidth: 1.5,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    zIndex: 100,
  },
  floatingPillTitle: {
    fontSize: 11,
    fontWeight: "700",
  },
  floatingPillTime: {
    fontSize: 10,
    fontWeight: "700",
    marginTop: 1,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.56)",
    justifyContent: "flex-end",
    paddingHorizontal: 14,
  },
  actionSheetCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  sheetEyebrow: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.7,
  },
  sheetHeading: {
    fontSize: 16,
    fontWeight: "700",
  },
  sheetSubcopy: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  scopeChoiceBtn: {
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 11,
    paddingHorizontal: 12,
    alignItems: "center",
    gap: 3,
  },
  scopeChoiceTitle: {
    fontSize: 13.5,
    fontWeight: "700",
  },
  scopeDisabledReason: {
    color: "#FB7185",
    fontSize: 10.5,
    textAlign: "center",
  },
  scopeCancelBtn: {
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 10,
    alignItems: "center",
  },
  scopeCancelText: {
    fontSize: 13,
    fontWeight: "600",
  },
  themeModalRoot: {
    flex: 1,
  },
  themeModalHeader: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  themeHeaderBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  themeDoneBtn: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  themeListContent: {
    padding: 16,
    gap: 10,
    paddingBottom: 36,
  },
  themeCardRow: {
    borderRadius: 12,
    padding: 13,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  themeRowDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
  },
  themeCardTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  themeCardSubtitle: {
    fontSize: 11.5,
    marginTop: 2,
    lineHeight: 15,
  },
  themeSelectedTag: {
    fontSize: 11,
    fontWeight: "800",
  },
});
