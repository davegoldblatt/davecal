import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeCrossAccountEvents } from "../../src/client/accounts/mergeEvents";
import {
  ALL_DAY_COLLAPSE_THRESHOLD,
  buildDateRange,
  canDragMergedEventCard,
  computeAllDayBannerLayout,
  computeCurrentTimeScrollTop,
  computeDayScheduleSemantics,
  computeMonthGridLayout,
  computeTimedEventGrabContext,
  computeTimedEventLayout,
  formatHorizonRangeTitle,
  getDistinctAccountDots,
  resolveCurrentTimeTopPx,
  resolveTimeGridGesture,
} from "../../src/client/layout";
import {
  draftToCreateEventRequest,
  parseQuickEvent,
} from "../../src/client/nlp/parseQuickEvent";
import {
  computeWorkingHourOverlap,
  MAX_DISPLAY_TIMEZONES,
  normalizeFormatted24Hour,
} from "../../src/client/slots/timezones";
import { QUICK_CREATE_GHOST_MERGE_KEY } from "../../src/client/theme/variants";
import {
  filterEventsForActiveHorizon,
  resolveEventDragTarget,
} from "../../src/client/workspace/workspaceHelpers";
import {
  buildSplitRecurrenceRules,
  shiftRecurrenceRulesForNewStart,
  UnsupportedRecurrenceDayShiftError,
} from "../../src/server/writeback/recurrence";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../../src/types/calendar";
import {
  assertValidSecureStoreKey,
  KeychainVault,
  type SecureStoreAdapter,
  type SecureStoreWriteOptions,
} from "../src/auth/keychainVault";
import {
  evaluateDayShiftTouchDrag,
  evaluateTimedTouchDrag,
  prepareTouchDragDropOutcome,
  resolveBannerStripTouchDateKey,
  resolveMonthGridTouchDateKey,
  resolveTimeGridTouchCoordinate,
} from "../src/hooks/useTouchEventDrag";
import {
  MobileCalendarStore,
  type MobileTimerAdapter,
  type MobileTimerHandleLike,
} from "../src/state/useMobileCalendarStore";
import { ConnectionController } from "../src/storage/connectionController";
import {
  BootConfigStore,
  LocalCalendarDatabase,
} from "../src/storage/localDatabase";
import {
  STANDALONE_DATABASE_FILENAME,
  STANDALONE_NAMESPACE,
} from "../src/storage/migrations";
import {
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  getNativeThemeEdition,
} from "../src/theme/nativeTheme";
import { createNodeSqliteOpener } from "./helpers/nodeSqliteDriver";

const TEST_CLIENT_ID = "12345678-ioswave4client.apps.googleusercontent.com";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `davecal-wave4-${prefix}-`));
}

class InMemorySecureStore implements SecureStoreAdapter {
  readonly afterFirstUnlockThisDeviceOnly = 7;
  readonly items = new Map<string, string>();

  async getItemAsync(key: string): Promise<string | null> {
    assertValidSecureStoreKey(key);
    return this.items.get(key) ?? null;
  }

  async setItemAsync(
    key: string,
    value: string,
    _options?: SecureStoreWriteOptions,
  ): Promise<void> {
    assertValidSecureStoreKey(key);
    this.items.set(key, value);
  }

  async deleteItemAsync(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    this.items.delete(key);
  }
}

class FakeTimerHarness implements MobileTimerAdapter {
  private nextId = 1;
  readonly timeouts = new Map<number, { fn: () => void; delayMs: number }>();
  readonly intervals = new Map<number, { fn: () => void; intervalMs: number }>();

  setTimeout(fn: () => void, delayMs: number): MobileTimerHandleLike {
    const id = this.nextId++;
    this.timeouts.set(id, { fn, delayMs });
    return { id };
  }

  clearTimeout(handle: MobileTimerHandleLike): void {
    if (typeof handle?.id === "number") {
      this.timeouts.delete(handle.id);
    }
  }

  setInterval(fn: () => void, intervalMs: number): MobileTimerHandleLike {
    const id = this.nextId++;
    this.intervals.set(id, { fn, intervalMs });
    return { id };
  }

  clearInterval(handle: MobileTimerHandleLike): void {
    if (typeof handle?.id === "number") {
      this.intervals.delete(handle.id);
    }
  }
}

async function seedStandaloneController(params: {
  dir: string;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  cursorWindowMin?: string | null;
  cursorWindowMax?: string | null;
}) {
  const openDriver = createNodeSqliteOpener(params.dir);
  const secureStore = new InMemorySecureStore();
  const vault = new KeychainVault(secureStore);

  const bootStore = await BootConfigStore.open(await openDriver("davecal-boot-v1.db"));
  await vault.reconcileVaultOnStartup({
    localInstallId: null,
    persistLocalInstallId: (id) => bootStore.setInstallId(id),
    generateInstallId: () => "wave4-test-install-id",
  });
  await bootStore.setActiveConnection({ mode: "standalone" });
  await bootStore.close();

  const standaloneDriver = await openDriver(STANDALONE_DATABASE_FILENAME);
  const standaloneDb = await LocalCalendarDatabase.open(standaloneDriver);
  const windowMin =
    params.cursorWindowMin === undefined
      ? "2026-09-25T00:00:00.000Z"
      : params.cursorWindowMin;
  const windowMax =
    params.cursorWindowMax === undefined
      ? "2028-01-20T00:00:00.000Z"
      : params.cursorWindowMax;
  try {
    for (let i = 0; i < params.accounts.length; i += 1) {
      const acct = params.accounts[i];
      await standaloneDb.upsertStandaloneAccount({
        provider: "google",
        providerSub: `sub-${acct.id}`,
        email: acct.email,
        displayName: acct.displayName,
        generateId: () => acct.id,
        nowIso: acct.createdAt,
      });
      await standaloneDb.patchStandaloneAccount(
        acct.id,
        {
          shortLabel: acct.shortLabel,
          colorHex: acct.colorHex,
          enabled: acct.enabled,
        },
        acct.updatedAt,
      );
      await vault.saveGoogleCredential({
        namespace: STANDALONE_NAMESPACE,
        accountId: acct.id,
        providerSub: `sub-${acct.id}`,
        oauthClientId: TEST_CLIENT_ID,
        refreshToken: `rt-${acct.id}`,
        scope: "https://www.googleapis.com/auth/calendar",
      });
    }
    for (const cal of params.calendars) {
      await standaloneDb.upsertStandaloneCalendar(cal);
      await standaloneDb.upsertSyncCursor({
        subCalendarId: cal.id,
        accountId: cal.accountId,
        syncToken: `tok-${cal.id}`,
        windowMin,
        windowMax,
      });
    }
    for (const ev of params.events) {
      await standaloneDb.upsertStandaloneEvent(ev);
    }
  } finally {
    await standaloneDb.close();
  }

  const controller = new ConnectionController({
    openDriver,
    vault,
    bundledClientId: TEST_CLIENT_ID,
  });
  return { controller, openDriver, vault };
}

test("MobileCalendarStore multi-account AccountBar transitions, sub-calendar visible/muted toggles, and read-only defaultWriteAccountId guard", async () => {
  const dir = makeTempDir("accounts");
  const nowIso = "2026-12-24T18:00:00.000Z";
  const accounts: AccountRecord[] = [
    {
      id: "acct-work",
      provider: "google",
      email: "work@example.com",
      displayName: "Work",
      shortLabel: "WRK",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
      enabled: true,
      lastSyncedAt: nowIso,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: nowIso,
    },
    {
      id: "acct-personal",
      provider: "google",
      email: "personal@example.com",
      displayName: "Personal",
      shortLabel: "PRS",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[1],
      enabled: true,
      lastSyncedAt: nowIso,
      syncError: null,
      changeSeq: "2",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: nowIso,
    },
    {
      id: "acct-readonly",
      provider: "google",
      email: "team@example.com",
      displayName: "Team",
      shortLabel: "TEM",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[2],
      enabled: true,
      lastSyncedAt: nowIso,
      syncError: null,
      changeSeq: "3",
      createdAt: "2026-01-03T00:00:00.000Z",
      updatedAt: nowIso,
    },
  ];

  const calendars: SubCalendarRecord[] = [
    {
      id: "cal-work-primary",
      accountId: "acct-work",
      googleCalendarId: "work@example.com",
      summary: "Work Primary",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "4",
      updatedAt: nowIso,
    },
    {
      id: "cal-work-mirror",
      accountId: "acct-work",
      googleCalendarId: "holidays@group.v.calendar.google.com",
      summary: "Work Secondary",
      primary: false,
      accessRole: "reader",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "5",
      updatedAt: nowIso,
    },
    {
      id: "cal-personal",
      accountId: "acct-personal",
      googleCalendarId: "personal@example.com",
      summary: "Personal",
      primary: true,
      accessRole: "writerWithoutPrivateAccess",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "6",
      updatedAt: nowIso,
    },
    {
      id: "cal-readonly",
      accountId: "acct-readonly",
      googleCalendarId: "team@example.com",
      summary: "Team Read-Only",
      primary: true,
      accessRole: "reader",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "7",
      updatedAt: nowIso,
    },
  ];

  const events: CalendarEventRecord[] = [
    {
      id: "ev-shared-work",
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      googleEventId: "g-shared-1",
      iCalUid: "shared-uid@example.com",
      status: "confirmed",
      title: "Cross-Account Planning",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-24T19:00:00.000Z",
      endIso: "2026-12-24T20:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "work@example.com", self: true, organizer: true, responseStatus: "accepted" },
        { email: "personal@example.com", responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: "etag-w1",
      deletedAt: null,
      changeSeq: "8",
      updatedAt: nowIso,
    },
    {
      id: "ev-shared-work-dup-subcal",
      accountId: "acct-work",
      subCalendarId: "cal-work-mirror",
      googleEventId: "g-shared-1-mirror",
      iCalUid: "shared-uid@example.com",
      status: "confirmed",
      title: "Cross-Account Planning",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-24T19:00:00.000Z",
      endIso: "2026-12-24T20:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: null,
      attendees: [],
      recurringEventId: null,
      etag: "etag-w2",
      deletedAt: null,
      changeSeq: "9",
      updatedAt: nowIso,
    },
    {
      id: "ev-shared-personal",
      accountId: "acct-personal",
      subCalendarId: "cal-personal",
      googleEventId: "g-shared-2",
      iCalUid: "shared-uid@example.com",
      status: "confirmed",
      title: "Cross-Account Planning",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-24T19:00:00.000Z",
      endIso: "2026-12-24T20:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: "etag-p1",
      deletedAt: null,
      changeSeq: "10",
      updatedAt: nowIso,
    },
    {
      id: "ev-personal-only",
      accountId: "acct-personal",
      subCalendarId: "cal-personal",
      googleEventId: "g-personal-only",
      iCalUid: "personal-only@example.com",
      status: "confirmed",
      title: "Dentist",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-24T21:00:00.000Z",
      endIso: "2026-12-24T21:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "personal@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: "etag-p2",
      deletedAt: null,
      changeSeq: "11",
      updatedAt: nowIso,
    },
    {
      id: "ev-readonly-only",
      accountId: "acct-readonly",
      subCalendarId: "cal-readonly",
      googleEventId: "g-ro-1",
      iCalUid: "ro-uid@example.com",
      status: "confirmed",
      title: "Company All-Hands",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-24T22:00:00.000Z",
      endIso: "2026-12-24T23:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "team@example.com",
      selfResponseStatus: null,
      attendees: [],
      recurringEventId: null,
      etag: "etag-ro",
      deletedAt: null,
      changeSeq: "12",
      updatedAt: nowIso,
    },
  ];

  const { controller } = await seedStandaloneController({
    dir,
    accounts,
    calendars,
    events,
  });
  const timers = new FakeTimerHarness();
  const store = new MobileCalendarStore({
    controller,
    timerAdapter: timers,
    nowMs: () => Date.parse(nowIso),
    resolveTimeZone: () => "America/Los_Angeles",
    autoSyncOnReady: false,
  });

  try {
    await store.start();
    assert.equal(store.getSnapshot().mergedEvents.length, 3);

    // Participation dot deduplication: 2 copies on acct-work + 1 copy on acct-personal => 2 distinct account dots (never 3!)
    const remix = getNativeThemeEdition("remix");
    const sharedMerged = store
      .getSnapshot()
      .mergedEvents.find((e) => e.iCalUid === "shared-uid@example.com")!;
    assert.equal(sharedMerged.participations.length, 3);
    const dots = getDistinctAccountDots(sharedMerged, remix.spec, remix.canvas.panelBg);
    assert.equal(dots.length, 2);

    // Solo Personal -> only Personal events visible; showAllAccounts exits Solo immediately even when 0 accounts are disabled!
    store.toggleSoloAccount("acct-personal");
    assert.equal(store.getSnapshot().soloAccountId, "acct-personal");
    assert.equal(store.getSnapshot().mergedEvents.length, 2);
    assert.equal(store.getSnapshot().defaultWriteAccountId, "acct-personal");
    assert.equal(store.getSnapshot().quickCreateWriteAccountId, "acct-personal");

    // Soloing read-only acct-readonly MUST disable Quick Create (quickCreateWriteAccountId === null)
    // rather than silently writing a new event into hidden acct-work!
    store.toggleSoloAccount("acct-readonly");
    assert.equal(store.getSnapshot().soloAccountId, "acct-readonly");
    assert.equal(store.getSnapshot().defaultWriteAccountId, "acct-work");
    assert.equal(store.getSnapshot().quickCreateWriteAccountId, null);

    // Disabling Personal while Personal is Soloed also blocks Quick Create (quickCreateWriteAccountId === null)
    store.toggleSoloAccount("acct-personal");
    await store.patchAccount("acct-personal", { enabled: false });
    assert.equal(store.getSnapshot().soloAccountId, "acct-personal");
    assert.equal(store.getSnapshot().quickCreateWriteAccountId, null);
    await store.patchAccount("acct-personal", { enabled: true });
    assert.equal(store.getSnapshot().quickCreateWriteAccountId, "acct-personal");

    // writerWithoutPrivateAccess on Personal calendar MUST be drag-eligible!
    const dentistMerged = store
      .getSnapshot()
      .mergedEvents.find((e) => e.primaryEventId === "ev-personal-only")!;
    assert.equal(canDragMergedEventCard(dentistMerged), true);

    await store.showAllAccounts();
    assert.equal(store.getSnapshot().soloAccountId, null);
    assert.equal(store.getSnapshot().mergedEvents.length, 3);

    // Toggling off both writable accounts leaves only read-only acct-readonly enabled -> defaultWriteAccountId MUST be null!
    await store.toggleAccountVisibility("acct-work");
    await store.toggleAccountVisibility("acct-personal");
    assert.equal(store.getSnapshot().defaultWriteAccountId, null);
    assert.equal(store.getSnapshot().mergedEvents.length, 1);
    assert.equal(store.getSnapshot().mergedEvents[0].primaryEventId, "ev-readonly-only");
    assert.equal(canDragMergedEventCard(store.getSnapshot().mergedEvents[0]), false);

    // Show All re-enables disabled accounts in SQLite and restores defaultWriteAccountId
    await store.showAllAccounts();
    assert.equal(store.getSnapshot().accounts.every((a) => a.enabled), true);
    assert.equal(store.getSnapshot().defaultWriteAccountId, "acct-work");

    // AccountSettingsSheet patchAccount: shortLabel, colorHex, sub-calendar muted & visible
    await store.patchAccount("acct-personal", {
      shortLabel: "HOME",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[4],
      calendars: [{ id: "cal-personal", muted: true }],
    });
    const mutedDentist = store
      .getSnapshot()
      .mergedEvents.find((e) => e.primaryEventId === "ev-personal-only")!;
    assert.equal(mutedDentist.isMutedOnly, true);
    assert.equal(mutedDentist.primaryShortLabel, "HOME");
    assert.equal(mutedDentist.primaryColorHex, CANONICAL_ACCOUNT_COLOR_PALETTE[4]);

    await store.patchAccount("acct-personal", {
      calendars: [{ id: "cal-personal", visible: false }],
    });
    assert.equal(
      store.getSnapshot().mergedEvents.some((e) => e.primaryEventId === "ev-personal-only"),
      false,
    );
  } finally {
    store.stop();
    await controller.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("View switcher (Day, 3-Day, 2-7 N-Day, Week, Month), 1-5 Secondary Timezone Gutter persistence, sync window coverage, and deferred midnight rollover", async () => {
  const dir = makeTempDir("views-tz");
  let currentNowMs = Date.parse("2026-12-24T23:59:30-08:00"); // 30s before midnight in LA
  let currentTz = "America/Los_Angeles";

  const { controller, openDriver, vault } = await seedStandaloneController({
    dir,
    accounts: [],
    calendars: [],
    events: [],
  });
  const timers = new FakeTimerHarness();
  const store = new MobileCalendarStore({
    controller,
    timerAdapter: timers,
    nowMs: () => currentNowMs,
    resolveTimeZone: () => currentTz,
    autoSyncOnReady: false,
  });

  try {
    await store.start();
    // Default iOS Wave 4 horizon is 3-Day ("nday", nDays=3), never stale 4-Day or cached 7-Day!
    assert.equal(store.getSnapshot().viewMode, "nday");
    assert.equal(store.getSnapshot().nDays, 3);
    assert.equal(store.getSnapshot().activeHorizon.days.length, 3);

    // Switch through Day -> 5-Day -> Week -> Month and verify activeHorizon updates immediately
    store.setViewMode("day");
    assert.equal(store.getSnapshot().activeHorizon.days.length, 1);
    assert.equal(
      formatHorizonRangeTitle(store.getSnapshot().activeHorizon),
      "Thu, Dec 24, 2026",
    );

    store.setNDays(5);
    assert.equal(store.getSnapshot().viewMode, "nday");
    assert.equal(store.getSnapshot().nDays, 5);
    assert.equal(store.getSnapshot().activeHorizon.days.length, 5);

    store.setViewMode("week");
    assert.equal(store.getSnapshot().activeHorizon.days.length, 7);

    store.setViewMode("month");
    assert.ok(store.getSnapshot().activeHorizon.weeks.length >= 5);
    assert.equal(
      formatHorizonRangeTitle(store.getSnapshot().activeHorizon),
      "December 2026",
    );

    // Paging outside Standalone [-90d, +400d] sync window sets isHorizonOutsideSyncWindow = true
    assert.equal(store.getSnapshot().isHorizonOutsideSyncWindow, false);
    for (let i = 0; i < 5; i += 1) {
      store.stepHorizon(-1);
    }
    assert.equal(store.getSnapshot().isHorizonOutsideSyncWindow, true);
    store.jumpToToday();
    assert.equal(store.getSnapshot().isHorizonOutsideSyncWindow, false);

    // Secondary Timezone Gutter: open auto-seeds 2nd zone, add up to MAX_DISPLAY_TIMEZONES (5)
    await store.setViewMode("nday", 3);
    await store.setTimezoneGutterOpen(true);
    assert.equal(store.getSnapshot().timezoneGutterOpen, true);
    assert.deepEqual(store.getSnapshot().displayTimeZones, [
      "America/Los_Angeles",
      "America/New_York",
    ]);

    await store.addDisplayTimeZone("Europe/London");
    await store.addDisplayTimeZone("Europe/Berlin");
    await store.addDisplayTimeZone("Asia/Tokyo");
    await store.addDisplayTimeZone("Australia/Sydney"); // 6th ignored (capped at 5)
    assert.equal(store.getSnapshot().displayTimeZones.length, MAX_DISPLAY_TIMEZONES);

    const overlap = computeWorkingHourOverlap(
      store.getSnapshot().displayTimeZones,
      "2026-12-24",
    );
    assert.equal(overlap.timeZones.length, 5);

    // Deferred midnight rollover: sheet open across midnight holds anchorDateKey until overlay closes
    let sheetOpen = true;
    store.setHasActiveOverlay(() => sheetOpen);
    currentNowMs = Date.parse("2026-12-25T00:01:00-08:00");
    const rolled = store.evaluateClockAndMidnightRollover();
    assert.equal(rolled, true);
    assert.equal(store.getSnapshot().todayKey, "2026-12-25");
    assert.equal(store.getSnapshot().anchorDateKey, "2026-12-24");

    // Closing the sheet flushes the deferred rollover to 2026-12-25!
    sheetOpen = false;
    store.flushDeferredMidnightRollover();
    assert.equal(store.getSnapshot().anchorDateKey, "2026-12-25");

    //Foreground primary timezone change keeps primary at index 0 and deduplicates displayTimeZones
    currentTz = "Europe/London";
    store.handleAppForeground();
    assert.equal(store.getSnapshot().displayTimeZones[0], "Europe/London");
    assert.equal(
      new Set(store.getSnapshot().displayTimeZones).size,
      store.getSnapshot().displayTimeZones.length,
    );

    // Verify persistence across a fresh ConnectionController restart
    store.stop();
    await controller.close();

    const controller2 = new ConnectionController({
      openDriver,
      vault,
      bundledClientId: TEST_CLIENT_ID,
    });
    const store2 = new MobileCalendarStore({
      controller: controller2,
      timerAdapter: timers,
      nowMs: () => currentNowMs,
      resolveTimeZone: () => "America/Los_Angeles",
      autoSyncOnReady: false,
    });
    await store2.start();
    assert.equal(store2.getSnapshot().viewMode, "nday");
    assert.equal(store2.getSnapshot().nDays, 3);
    assert.equal(store2.getSnapshot().timezoneGutterOpen, true);
    assert.equal(store2.getSnapshot().displayTimeZones.length, 5);
    store2.stop();
    await controller2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TimeGrid & MonthGrid layouts: collapsible banners, V9/V10 semantics, current-time auto-scroll, and DST Fall-Back 15m empty-slot drag", () => {
  const tz = "America/Los_Angeles";
  const weekRange = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-24",
    timeZone: tz,
    todayKey: "2026-12-24",
  });

  const baseEvent = (overrides: Partial<MergedCalendarEvent> & { id: string }): MergedCalendarEvent => ({
    mergeKey: `mk-${overrides.id}`,
    iCalUid: `${overrides.id}@example.com`,
    primaryEventId: overrides.id,
    primaryAccountId: "acct-1",
    primaryColorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    primaryShortLabel: "WRK",
    title: overrides.title ?? overrides.id,
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: overrides.startIso ?? "2026-12-24T17:00:00.000Z",
    endIso: overrides.endIso ?? "2026-12-24T18:00:00.000Z",
    isAllDay: overrides.isAllDay ?? false,
    timeZone: tz,
    status: "confirmed",
    organizerEmail: "work@example.com",
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [
      {
        accountId: "acct-1",
        subCalendarId: "cal-1",
        eventId: overrides.id,
        googleEventId: `g-${overrides.id}`,
        email: "work@example.com",
        shortLabel: "WRK",
        colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
    ],
    updatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  });

  // 4 overlapping banners exceed ALL_DAY_COLLAPSE_THRESHOLD (3)
  const banners = [
    baseEvent({ id: "b1", isAllDay: true, startIso: "2026-12-22", endIso: "2026-12-26" }),
    baseEvent({ id: "b2", isAllDay: true, startIso: "2026-12-23", endIso: "2026-12-25" }),
    baseEvent({ id: "b3", isAllDay: true, startIso: "2026-12-24", endIso: "2026-12-25" }),
    baseEvent({
      id: "b4-24h-timed",
      isAllDay: false,
      startIso: "2026-12-23T18:00:00.000Z",
      endIso: "2026-12-24T20:00:00.000Z",
    }),
  ];
  const bannerLayout = computeAllDayBannerLayout(banners, weekRange.days, tz);
  assert.equal(bannerLayout.trackCount, 4);
  assert.ok(bannerLayout.trackCount > ALL_DAY_COLLAPSE_THRESHOLD);

  // Overlapping timed events + QUICK_CREATE_GHOST_MERGE_KEY exclusion from semantics
  const dec24Col = weekRange.days.find((d) => d.dateKey === "2026-12-24")!;
  const timedEvents = [
    baseEvent({
      id: "t1",
      startIso: "2026-12-24T17:00:00.000Z", // 9:00 AM PST
      endIso: "2026-12-24T18:30:00.000Z", // 10:30 AM PST
    }),
    baseEvent({
      id: "t2",
      startIso: "2026-12-24T18:00:00.000Z", // 10:00 AM PST (30m conflict!)
      endIso: "2026-12-24T19:00:00.000Z", // 11:00 AM PST
    }),
    baseEvent({
      id: "ghost",
      mergeKey: QUICK_CREATE_GHOST_MERGE_KEY,
      startIso: "2026-12-24T18:45:00.000Z",
      endIso: "2026-12-24T23:00:00.000Z",
    }),
  ];
  const packed = computeTimedEventLayout(timedEvents, dec24Col, 4, {
    hourHeightPx: 56,
    timeZone: tz,
  });
  assert.equal(packed.length, 3);

  const sem = computeDayScheduleSemantics(timedEvents, dec24Col, tz);
  assert.equal(sem.hasConflict, true);
  assert.equal(sem.conflicts.length, 1);
  assert.equal(sem.conflicts[0].elapsedMinutes, 30);
  // Ghost draft MUST NOT shrink the 11:00 AM – 6:00 PM (420m) free opening!
  assert.equal(sem.freeOpenings90m.length, 1);
  assert.equal(sem.freeOpenings90m[0].elapsedMinutes, 420);

  // Current-time line resolution & auto-scroll anchor calculation
  const nowPos = resolveCurrentTimeTopPx(
    weekRange,
    Date.parse("2026-12-24T21:30:00.000Z"), // 1:30 PM PST
    56,
  );
  assert.equal(nowPos.todayColIndex, 4);
  assert.equal(nowPos.currentTimeTopPx, 13.5 * 56);
  const scrollTop = computeCurrentTimeScrollTop({
    currentTimeTopPx: nowPos.currentTimeTopPx!,
    hourHeightPx: 56,
    totalGridHeightPx: 24 * 56,
    clientHeightPx: 500,
    stickyHeaderHeightPx: 0,
  });
  assert.equal(scrollTop, Math.round(13.5 * 56 - 500 * 0.38));

  // MonthGrid 5-6 week layout
  const monthRange = buildDateRange({
    mode: "month",
    anchorDate: "2026-12-24",
    timeZone: tz,
    todayKey: "2026-12-24",
  });
  const monthLayout = computeMonthGridLayout([...banners, ...timedEvents], monthRange.weeks, tz);
  assert.equal(monthLayout.length, monthRange.weeks.length);
  const dec24Week = monthLayout.find((w) => Boolean(w.cellsByDateKey["2026-12-24"]))!;
  assert.equal(dec24Week.cellsByDateKey["2026-12-24"].timedEvents.length, 3);

  // DST Fall-Back Sunday (2026-11-01 in LA): 1:45 AM – 2:00 AM drag MUST stay 15m (not inflate to 75m!)
  const fallBackDrag = resolveTimeGridGesture({
    dateKey: "2026-11-01",
    timeZone: tz,
    anchorMinute: 105, // 01:45
    releaseMinute: 105,
    moved: true,
    slotStepMinutes: 15,
    defaultSlotDurationMinutes: 30,
  });
  const elapsedMin =
    (Date.parse(fallBackDrag.slot.endIso) - Date.parse(fallBackDrag.slot.startIso)) /
    60_000;
  assert.equal(elapsedMin, 15);

  // Empty-slot tap + parseQuickEvent preserves slotRange and isAllDay on title-only draft
  const parsedTimed = parseQuickEvent({
    input: "Architecture sync +meet",
    now: new Date("2026-12-24T16:00:00.000Z"),
    timeZone: tz,
    initialSlotRange: fallBackDrag.slot,
    initialSlotIsAllDay: false,
  });
  assert.equal(parsedTimed.title, "Architecture sync");
  assert.equal(parsedTimed.startIso, fallBackDrag.slot.startIso);
  assert.equal(parsedTimed.endIso, fallBackDrag.slot.endIso);
  assert.equal(parsedTimed.inlineVideoCall?.mode, "google_meet");

  const parsedAllDay = parseQuickEvent({
    input: "Team Offsite",
    now: new Date("2026-12-24T16:00:00.000Z"),
    timeZone: tz,
    initialSlotRange: { startIso: "2026-12-28", endIso: "2026-12-29" },
    initialSlotIsAllDay: true,
  });
  const createReq = draftToCreateEventRequest(parsedAllDay, { accountId: "acct-1" });
  assert.equal(createReq.isAllDay, true);
  assert.equal(parsedAllDay.allDayStartDate, "2026-12-28");
  assert.equal(parsedAllDay.allDayEndDateExclusive, "2026-12-29");
  assert.equal(createReq.startIso, "2026-12-28T00:00:00.000Z");
  assert.equal(createReq.endIso, "2026-12-29T00:00:00.000Z");
});

test("Touch drag-and-drop: 15m snapping, cross-midnight continuation grab, Spring-Forward/Fall-Back DST duration preservation, and banner/month day-shifts", () => {
  const tz = "America/Los_Angeles";
  const range = buildDateRange({
    mode: "nday",
    nDays: 3,
    anchorDate: "2026-12-24",
    timeZone: tz,
    todayKey: "2026-12-24",
  });

  // Coordinate mapping & viewport clamping
  const coord = resolveTimeGridTouchCoordinate(190, 260, {
    columnsLeftWinX: 50,
    columnsWidth: 300,
    scrollTopWinY: 120,
    scrollViewportHeight: 480,
    scrollY: 8 * 56,
    hourHeightPx: 56,
    days: range.days,
  });
  assert.ok(coord);
  assert.equal(coord.dayIndex, 1);
  assert.equal(coord.dateKey, "2026-12-25");
  assert.equal(coord.autoScrollStepY, 0);

  // Near bottom edge triggers positive auto-scroll
  const bottomEdgeCoord = resolveTimeGridTouchCoordinate(190, 590, {
    columnsLeftWinX: 50,
    columnsWidth: 300,
    scrollTopWinY: 120,
    scrollViewportHeight: 480,
    scrollY: 8 * 56,
    hourHeightPx: 56,
    days: range.days,
  });
  assert.ok(bottomEdgeCoord && bottomEdgeCoord.autoScrollStepY > 0);

  // Cross-midnight continuation slice grab: event 11:00 PM Dec 24 -> 1:00 AM Dec 25 grabbed on Dec 25 at 00:30
  const crossMidnightEvent: MergedCalendarEvent = {
    mergeKey: "mk-cross",
    iCalUid: "cross@example.com",
    primaryEventId: "ev-cross",
    primaryAccountId: "acct-1",
    primaryColorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    primaryShortLabel: "WRK",
    title: "Late Deploy",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-25T07:00:00.000Z", // 11:00 PM Dec 24 PST
    endIso: "2026-12-25T09:00:00.000Z", // 1:00 AM Dec 25 PST
    isAllDay: false,
    timeZone: tz,
    status: "confirmed",
    organizerEmail: "work@example.com",
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [],
    updatedAt: "2026-12-24T00:00:00.000Z",
  };
  const crossGrab = computeTimedEventGrabContext({
    event: crossMidnightEvent,
    grabDateKey: "2026-12-25",
    grabPointerMinute: 30, // 12:30 AM Dec 25 (90m after start)
    timeZone: tz,
  })!;
  assert.equal(crossGrab.grabDayDelta, 1);
  assert.equal(crossGrab.grabOffsetMinutes, 90);

  // Dragging 30m later on Dec 25 (pointer at 01:00 AM) shifts true start to 11:30 PM Dec 24!
  const crossMoved = evaluateTimedTouchDrag({
    grab: crossGrab,
    sourceMergeKey: crossMidnightEvent.mergeKey,
    hoverDateKey: "2026-12-25",
    hoverPointerMinute: 60,
    timeZone: tz,
    slotStepMinutes: 15,
  });
  assert.equal(crossMoved.changed, true);
  assert.equal(crossMoved.nextStartIso, "2026-12-25T07:30:00.000Z");
  assert.equal(crossMoved.nextEndIso, "2026-12-25T09:30:00.000Z");
  assert.equal(crossMoved.targetDateKey, "2026-12-24");

  // Spring-Forward DST (2026-03-08 LA): 90m event dropped at 1:30 AM preserves exact 90m elapsed duration across 2:00->3:00 jump
  const springEvent: MergedCalendarEvent = {
    ...crossMidnightEvent,
    startIso: "2026-03-07T18:00:00.000Z", // 10:00 AM PST Mar 7
    endIso: "2026-03-07T19:30:00.000Z", // 11:30 AM PST Mar 7 (90m)
  };
  const springGrab = computeTimedEventGrabContext({
    event: springEvent,
    grabDateKey: "2026-03-07",
    grabPointerMinute: 10 * 60,
    timeZone: tz,
  })!;
  const springDrop = evaluateTimedTouchDrag({
    grab: springGrab,
    sourceMergeKey: springEvent.mergeKey,
    hoverDateKey: "2026-03-08",
    hoverPointerMinute: 90, // 01:30 AM PST
    timeZone: tz,
  });
  assert.equal(
    Date.parse(springDrop.nextEndIso) - Date.parse(springDrop.nextStartIso),
    90 * 60_000,
  );

  // Banner & MonthGrid whole-day shift preserves >=24h banner duration across 23h Spring-Forward day
  const banner26h: MergedCalendarEvent = {
    ...crossMidnightEvent,
    startIso: "2026-03-06T18:00:00.000Z", // 10:00 AM PST Mar 6
    endIso: "2026-03-07T20:00:00.000Z", // 12:00 PM PST Mar 7 (26h elapsed)
  };
  const bannerShifted = evaluateDayShiftTouchDrag({
    timingEvent: banner26h,
    sourceMergeKey: banner26h.mergeKey,
    surface: "banner",
    grabDateKey: "2026-03-06",
    hoverDateKey: "2026-03-07",
    timeZone: tz,
  })!;
  assert.equal(
    Date.parse(bannerShifted.nextEndIso) - Date.parse(bannerShifted.nextStartIso),
    26 * 3600_000,
  );

  const monthRange = buildDateRange({
    mode: "month",
    anchorDate: "2026-12-24",
    timeZone: tz,
    todayKey: "2026-12-24",
  });
  assert.equal(
    resolveBannerStripTouchDateKey(260, {
      stripLeftWinX: 50,
      stripWidth: 300,
      days: range.days,
    }),
    "2026-12-26",
  );
  assert.equal(
    resolveMonthGridTouchDateKey(10, 10, {
      gridLeftWinX: 0,
      gridTopWinY: 0,
      gridWidth: 350,
      gridHeight: 500,
      weeks: monthRange.weeks,
    }),
    monthRange.weeks[0][0].dateKey,
  );
});

test("Recurring touch drag scope sheet ('single' vs 'following') handles moved exceptions by original recurrence schedule and rejects mid-sheet ETag drift", () => {
  const nowIso = "2026-12-16T18:00:00.000Z";
  const account: AccountRecord = {
    id: "acct-work",
    provider: "google",
    email: "work@example.com",
    displayName: "Work",
    shortLabel: "WRK",
    colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    enabled: true,
    lastSyncedAt: nowIso,
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: nowIso,
  };
  const calendar: SubCalendarRecord = {
    id: "cal-work",
    accountId: "acct-work",
    googleCalendarId: "work@example.com",
    summary: "Work",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: nowIso,
  };

  // Weekly series on Dec 10, Dec 17, Dec 24 at 18:00Z:
  // - Dec 10 occurrence was previously moved forward to Dec 18 18:00Z (KEPT when splitting at Dec 17!)
  // - Dec 17 occurrence is at Dec 17 18:00Z (TARGET being dragged!)
  // - Dec 24 occurrence was previously moved backward to Dec 15 18:00Z (REPLACED when splitting at Dec 17!)
  const events: CalendarEventRecord[] = [
    {
      id: "ev-dec10-moved-to-dec18",
      accountId: "acct-work",
      subCalendarId: "cal-work",
      googleEventId: "seriesmaster_20261210T180000Z",
      iCalUid: "weekly-series@example.com",
      status: "confirmed",
      title: "Weekly Standup",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-18T18:00:00.000Z",
      endIso: "2026-12-18T18:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "seriesmaster",
      etag: "etag-10",
      deletedAt: null,
      changeSeq: "2",
      updatedAt: nowIso,
    },
    {
      id: "ev-dec17",
      accountId: "acct-work",
      subCalendarId: "cal-work",
      googleEventId: "seriesmaster_20261217T180000Z",
      iCalUid: "weekly-series@example.com",
      status: "confirmed",
      title: "Weekly Standup",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-17T18:00:00.000Z",
      endIso: "2026-12-17T18:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "seriesmaster",
      etag: "etag-17",
      deletedAt: null,
      changeSeq: "3",
      updatedAt: nowIso,
    },
    {
      id: "ev-dec24-moved-to-dec15",
      accountId: "acct-work",
      subCalendarId: "cal-work",
      googleEventId: "seriesmaster_20261224T180000Z",
      iCalUid: "weekly-series@example.com",
      status: "confirmed",
      title: "Weekly Standup",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-15T18:00:00.000Z",
      endIso: "2026-12-15T18:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "seriesmaster",
      etag: "etag-24",
      deletedAt: null,
      changeSeq: "4",
      updatedAt: nowIso,
    },
  ];

  const merged = mergeCrossAccountEvents({
    accounts: [account],
    calendars: [calendar],
    events,
  });
  const dec17Merged = merged.find((e) => e.primaryEventId === "ev-dec17")!;

  const dragTarget = resolveEventDragTarget({
    event: dec17Merged,
    expectedTimeGridSurface: "timed",
    events,
    accounts: [account],
    calendars: [calendar],
    selectedMergeKey: null,
    pinnedParticipationKey: null,
    isExplicitParticipationPin: false,
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(dragTarget.ok, true);
  if (!dragTarget.ok) return;

  // Case A: Dragging Dec 17 onto Dec 15 18:00Z (where Dec 24's moved exception currently sits):
  // - "single" collides with Dec 24's exception at Dec 15 18:00Z -> canApplySingle = false!
  // - "following" replaces Dec 17 AND Dec 24 (original schedule >= Dec 17) -> prompt opens and "following" commits!
  const dropOntoDec15 = prepareTouchDragDropOutcome({
    event: dec17Merged,
    baseline: dragTarget.baseline,
    nextStartIso: "2026-12-15T18:00:00.000Z",
    nextEndIso: "2026-12-15T18:30:00.000Z",
    changed: true,
    previewLabel: "2026-12-15 · 10a – 10:30a",
    events,
    accounts: [account],
    calendars: [calendar],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(dropOntoDec15.action, "prompt-recurring-scope");
  if (dropOntoDec15.action === "prompt-recurring-scope") {
    assert.equal(dropOntoDec15.pendingDrop.canApplySingle, false);
  }

  const commitFollowingOntoDec15 = prepareTouchDragDropOutcome({
    event: dec17Merged,
    baseline: dragTarget.baseline,
    nextStartIso: "2026-12-15T18:00:00.000Z",
    nextEndIso: "2026-12-15T18:30:00.000Z",
    changed: true,
    previewLabel: "2026-12-15 · 10a – 10:30a",
    events,
    accounts: [account],
    calendars: [calendar],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
    chosenScope: "following",
  });
  assert.equal(commitFollowingOntoDec15.action, "commit");

  // Case B: Dragging Dec 17 onto Dec 18 18:00Z (where Dec 10's kept earlier occurrence was moved!):
  // BOTH "single" AND "following" MUST reject because Dec 10 (original schedule < Dec 17) is preserved by the split!
  const dropOntoKeptDec10Exception = prepareTouchDragDropOutcome({
    event: dec17Merged,
    baseline: dragTarget.baseline,
    nextStartIso: "2026-12-18T18:00:00.000Z",
    nextEndIso: "2026-12-18T18:30:00.000Z",
    changed: true,
    previewLabel: "2026-12-18 · 10a – 10:30a",
    events,
    accounts: [account],
    calendars: [calendar],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(dropOntoKeptDec10Exception.action, "rejected");

  // Case C: Mid-sheet ETag drift cancels commit cleanly
  const driftedEvents = events.map((e) =>
    e.id === "ev-dec17" ? { ...e, etag: "etag-17-external-edit" } : e,
  );
  const driftedConfirm = prepareTouchDragDropOutcome({
    event: dec17Merged,
    baseline: dragTarget.baseline,
    nextStartIso: "2026-12-17T19:00:00.000Z",
    nextEndIso: "2026-12-17T19:30:00.000Z",
    changed: true,
    previewLabel: "2026-12-17 · 11a – 11:30a",
    events: driftedEvents,
    accounts: [account],
    calendars: [calendar],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
    chosenScope: "single",
  });
  assert.equal(driftedConfirm.action, "rejected");

  // Horizon filter check
  const activeRange = buildDateRange({
    mode: "nday",
    nDays: 3,
    anchorDate: "2026-12-17",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-12-17",
  });
  const horizonFiltered = filterEventsForActiveHorizon(merged, activeRange);
  assert.equal(horizonFiltered.length, 2); // Dec 17 and Dec 18 (Dec 15 outside 3-day range)
});

test("Recurrence weekday/monthday 'following' shift rules & saved sync_cursors availability boundaries", async () => {
  const tz = "America/Los_Angeles";

  // 1. Weekly BYDAY=TH moved from Thu Dec 17 -> Fri Dec 18 under 'following' MUST rewrite BYDAY=FR!
  const splitWeekly = buildSplitRecurrenceRules({
    masterRecurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=5"],
    originalStart: { dateTime: "2026-12-17T18:00:00.000Z", timeZone: tz },
    newStart: { dateTime: "2026-12-18T19:00:00.000Z", timeZone: tz },
    priorOccurrenceCount: 1,
    calendarTimeZone: tz,
  });
  assert.ok(splitWeekly.splitRecurrence[0].includes("BYDAY=FR"));
  assert.ok(!splitWeekly.splitRecurrence[0].includes("BYDAY=TH"));
  assert.ok(splitWeekly.splitRecurrence[0].includes("COUNT=4"));

  const firstOccWeekly = shiftRecurrenceRulesForNewStart({
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=5"],
    originalStart: { dateTime: "2026-12-10T18:00:00.000Z", timeZone: tz },
    newStart: { dateTime: "2026-12-11T19:00:00.000Z", timeZone: tz },
    calendarTimeZone: tz,
  });
  assert.ok(firstOccWeekly[0].includes("BYDAY=FR"));
  assert.ok(!firstOccWeekly[0].includes("BYDAY=TH"));

  // 2. Monthly BYMONTHDAY=17 moved to 19th rewrites BYMONTHDAY=19
  const splitMonthly = buildSplitRecurrenceRules({
    masterRecurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=17"],
    originalStart: { dateTime: "2026-12-17T18:00:00.000Z", timeZone: tz },
    newStart: { dateTime: "2026-12-19T18:00:00.000Z", timeZone: tz },
    calendarTimeZone: tz,
  });
  assert.ok(splitMonthly.splitRecurrence[0].includes("BYMONTHDAY=19"));

  // 3. Multi-weekday BYDAY=TU,TH shifted across weekdays rejects cleanly, while same-day time shift succeeds
  assert.throws(
    () =>
      buildSplitRecurrenceRules({
        masterRecurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU,TH"],
        originalStart: { dateTime: "2026-12-17T18:00:00.000Z", timeZone: tz },
        newStart: { dateTime: "2026-12-18T18:00:00.000Z", timeZone: tz },
        calendarTimeZone: tz,
      }),
    UnsupportedRecurrenceDayShiftError,
  );
  const sameDayMultiWeekday = buildSplitRecurrenceRules({
    masterRecurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU,TH"],
    originalStart: { dateTime: "2026-12-17T18:00:00.000Z", timeZone: tz },
    newStart: { dateTime: "2026-12-17T19:30:00.000Z", timeZone: tz },
    calendarTimeZone: tz,
  });
  assert.ok(sameDayMultiWeekday.splitRecurrence[0].includes("BYDAY=TU,TH"));

  // 4. Saved sync_cursors boundaries govern availability even when live clock advances!
  const dir = makeTempDir("sync-bounds");
  const nowIso = "2026-12-25T18:00:00.000Z"; // Live clock +400d would reach Jan 29, 2028
  const account: AccountRecord = {
    id: "acct-bounds",
    provider: "google",
    email: "bounds@example.com",
    displayName: "Bounds",
    shortLabel: "BND",
    colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    enabled: true,
    lastSyncedAt: "2026-12-17T00:00:00.000Z",
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: nowIso,
  };
  const calendar: SubCalendarRecord = {
    id: "cal-bounds",
    accountId: "acct-bounds",
    googleCalendarId: "bounds@example.com",
    summary: "Bounds Primary",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: tz,
    changeSeq: "2",
    updatedAt: nowIso,
  };
  const { controller } = await seedStandaloneController({
    dir,
    accounts: [account],
    calendars: [calendar],
    events: [],
    cursorWindowMin: "2026-09-18T00:00:00.000Z",
    cursorWindowMax: "2028-01-20T00:00:00.000Z",
  });
  const timers = new FakeTimerHarness();
  const store = new MobileCalendarStore({
    controller,
    timerAdapter: timers,
    nowMs: () => Date.parse(nowIso),
    resolveTimeZone: () => tz,
    autoSyncOnReady: false,
  });
  try {
    await store.start();
    assert.equal(
      store.getSnapshot().syncedWindowEndMs,
      Date.parse("2028-01-20T00:00:00.000Z"),
    );
    await store.setViewMode("day");
    store.setAnchorDateKey("2028-01-18");
    assert.equal(store.getSnapshot().isHorizonOutsideSyncWindow, false);
    // Jan 22, 2028 is inside [now - 90d, now + 400d] for live clock Dec 25, 2026,
    // yet AFTER the saved sync cursor boundary Jan 20, 2028 -> MUST report outside sync window!
    store.setAnchorDateKey("2028-01-22");
    assert.equal(store.getSnapshot().isHorizonOutsideSyncWindow, true);
  } finally {
    store.stop();
    await controller.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5. Hermes iOS Intl.DateTimeFormat 12h/24h normalization guard (h23, h24, and AM/PM fallback)
  assert.equal(normalizeFormatted24Hour(0, undefined), 0);
  assert.equal(normalizeFormatted24Hour(24, undefined), 0);
  assert.equal(normalizeFormatted24Hour(17, undefined), 17);
  assert.equal(normalizeFormatted24Hour(12, "AM"), 0);
  assert.equal(normalizeFormatted24Hour(12, "PM"), 12);
  assert.equal(normalizeFormatted24Hour(5, "PM"), 17);
});
