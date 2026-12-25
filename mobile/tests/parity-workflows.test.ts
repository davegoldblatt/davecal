import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeCrossAccountEvents } from "../../src/client/accounts/mergeEvents";
import { buildCommandCenterItems } from "../../src/client/keyboard/commands";
import { getParticipationKey } from "../../src/client/workspace/participations";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../../src/types/calendar";
import {
  assertValidSecureStoreKey,
  KeychainVault,
  type SecureStoreAdapter,
} from "../src/auth/keychainVault";
import { evaluateMobileHardwareKeyEvent } from "../src/hooks/keyboardHelpers";
import {
  buildDesiredPreMeetingAlerts,
  computeMobileMeetingAgendaBundle,
  type DesiredPreMeetingAlert,
  type MobileNotificationsAdapter,
  type NotificationPermissionState,
  type NotificationResponseLike,
  PREMEETING_ACTION_JOIN_CALL,
  PREMEETING_DEFAULT_ACTION,
  PREMEETING_NOTIFICATION_SOURCE,
  PreMeetingNotificationCoordinator,
  resolvePreMeetingNotificationTap,
  type ScheduledNotificationRecordLike,
} from "../src/notifications/meetingNotifications";
import {
  buildEventSearchIndex,
  buildMobileSearchCorpus,
  revealAndSelectSearchHit,
  searchEvents,
} from "../src/state/searchHelpers";
import {
  buildThirtyMinuteTapSlotRange,
  computeEffectiveAndPreviewSlots,
  copySlotsText,
  createInitialSlotsState,
  evaluateSlotsSyncCoverage,
  slotsReducer,
} from "../src/state/slotsHelpers";
import {
  resolveEffectiveMobileTheme,
  stepPreviewedThemeId,
} from "../src/state/themeGalleryHelpers";
import { MobileCalendarStore } from "../src/state/useMobileCalendarStore";
import { ConnectionController } from "../src/storage/connectionController";
import {
  BootConfigStore,
  LocalCalendarDatabase,
} from "../src/storage/localDatabase";
import {
  resolveConnectionDatabaseInfo,
  STANDALONE_DATABASE_FILENAME,
  STANDALONE_NAMESPACE,
} from "../src/storage/migrations";
import { CANONICAL_ACCOUNT_COLOR_PALETTE } from "../src/theme/nativeTheme";
import { createNodeSqliteOpener } from "./helpers/nodeSqliteDriver";

const TEST_CLIENT_ID = "12345678-ioswave6client.apps.googleusercontent.com";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `davecal-wave6-${prefix}-`));
}

class InMemorySecureStore implements SecureStoreAdapter {
  readonly afterFirstUnlockThisDeviceOnly = 7;
  readonly items = new Map<string, string>();

  async getItemAsync(key: string): Promise<string | null> {
    assertValidSecureStoreKey(key);
    return this.items.get(key) ?? null;
  }

  async setItemAsync(key: string, value: string): Promise<void> {
    assertValidSecureStoreKey(key);
    this.items.set(key, value);
  }

  async deleteItemAsync(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    this.items.delete(key);
  }
}

class FakeNotificationsAdapter implements MobileNotificationsAdapter {
  permission: NotificationPermissionState = "granted";
  promptCount = 0;
  categoryRegistered = false;
  scheduled = new Map<string, ScheduledNotificationRecordLike>();
  lastResponse: NotificationResponseLike | null = null;
  private listeners = new Set<(resp: NotificationResponseLike) => void>();

  configureForegroundHandler(): void {}

  async ensurePreMeetingCategoryRegistered(): Promise<void> {
    this.categoryRegistered = true;
  }

  async getPermissionStatus(): Promise<NotificationPermissionState> {
    return this.permission;
  }

  async requestPermission(): Promise<NotificationPermissionState> {
    this.promptCount += 1;
    return this.permission;
  }

  async getAllScheduled(): Promise<ScheduledNotificationRecordLike[]> {
    return Array.from(this.scheduled.values());
  }

  async schedule(alert: DesiredPreMeetingAlert): Promise<void> {
    this.scheduled.set(alert.identifier, {
      identifier: alert.identifier,
      data: {
        source: PREMEETING_NOTIFICATION_SOURCE,
        fingerprint: alert.fingerprint,
        targetKey: alert.targetKey,
        occurrenceKey: alert.occurrenceKey,
        mergeKey: alert.mergeKey,
        primaryEventId: alert.primaryEventId,
        primaryAccountId: alert.primaryAccountId,
        conferenceAccountId: alert.conferenceAccountId,
        startIso: alert.startIso,
        endIso: alert.endIso,
        triggerAtMs: alert.triggerAtMs,
      },
    });
  }

  async cancelScheduled(identifier: string): Promise<void> {
    this.scheduled.delete(identifier);
  }

  getLastResponse(): NotificationResponseLike | null {
    return this.lastResponse;
  }

  clearLastResponse(): void {
    this.lastResponse = null;
  }

  addResponseListener(
    listener: (response: NotificationResponseLike) => void,
  ): { remove(): void } {
    this.listeners.add(listener);
    return {
      remove: () => {
        this.listeners.delete(listener);
      },
    };
  }
}

test("Instant Search indexes visible & hidden accounts, blocks accessRole='none', exits Solo, and scopes reveal failure rollback", async () => {
  const tmpDir = makeTempDir("search");
  const openDriver = createNodeSqliteOpener(tmpDir);
  const secureStore = new InMemorySecureStore();
  const vault = new KeychainVault(secureStore);

  try {
    const bootStore = await BootConfigStore.open(await openDriver("davecal-boot-v1.db"));
    await vault.reconcileVaultOnStartup({
      localInstallId: null,
      persistLocalInstallId: (id) => bootStore.setInstallId(id),
      generateInstallId: () => "wave6-test-install-id",
    });
    await bootStore.setActiveConnection({ mode: "standalone" });
    await bootStore.close();

    const standaloneDb = await LocalCalendarDatabase.open(
      await openDriver(STANDALONE_DATABASE_FILENAME),
    );
    const { account: workAcct } = await standaloneDb.upsertStandaloneAccount({
      provider: "google",
      providerSub: "sub-work",
      email: "work@example.com",
      displayName: "Work",
      generateId: () => "acct-work",
    });
    const { account: personalAcct } = await standaloneDb.upsertStandaloneAccount({
      provider: "google",
      providerSub: "sub-personal",
      email: "personal@example.com",
      displayName: "Personal",
      generateId: () => "acct-personal",
    });
    await standaloneDb.patchStandaloneAccount(personalAcct.id, { enabled: false });

    const nowIso = "2026-12-24T17:00:00.000Z";
    const cals: SubCalendarRecord[] = [
      {
        id: "cal-work-fb",
        accountId: workAcct.id,
        googleCalendarId: "work@example.com",
        summary: "Work Busy Mirror",
        primary: true,
        accessRole: "freeBusyReader",
        visible: true,
        muted: false,
        timeZone: "America/Los_Angeles",
        changeSeq: "1",
        updatedAt: nowIso,
      },
      {
        id: "cal-personal-hidden",
        accountId: personalAcct.id,
        googleCalendarId: "personal-travel@group.calendar.google.com",
        summary: "Travel",
        primary: false,
        accessRole: "owner",
        visible: false,
        muted: false,
        timeZone: "America/Los_Angeles",
        changeSeq: "2",
        updatedAt: nowIso,
      },
      {
        id: "cal-revoked",
        accountId: workAcct.id,
        googleCalendarId: "revoked@group.calendar.google.com",
        summary: "Revoked",
        primary: false,
        accessRole: "none",
        visible: true,
        muted: false,
        timeZone: "America/Los_Angeles",
        changeSeq: "3",
        updatedAt: nowIso,
      },
    ];
    for (const cal of cals) {
      await standaloneDb.upsertStandaloneCalendar(cal);
    }

    const events: CalendarEventRecord[] = [
      {
        id: "ev-fb-copy",
        accountId: workAcct.id,
        subCalendarId: "cal-work-fb",
        googleEventId: "g-1",
        iCalUid: "shared-flight@example.com",
        status: "confirmed",
        title: "(No title)",
        description: null,
        location: null,
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-29T18:00:00.000Z",
        endIso: "2026-12-29T19:00:00.000Z",
        isAllDay: false,
        timeZone: "America/Los_Angeles",
        organizerEmail: null,
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: null,
        etag: "e1",
        deletedAt: null,
        changeSeq: "4",
        updatedAt: nowIso,
      },
      {
        id: "ev-owner-hidden",
        accountId: personalAcct.id,
        subCalendarId: "cal-personal-hidden",
        googleEventId: "g-2",
        iCalUid: "shared-flight@example.com",
        status: "confirmed",
        title: "Tokyo Flight JL1",
        description: "Terminal B",
        location: "SFO International",
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-29T18:00:00.000Z",
        endIso: "2026-12-29T19:00:00.000Z",
        isAllDay: false,
        timeZone: "America/Los_Angeles",
        organizerEmail: "personal@example.com",
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: null,
        etag: "e2",
        deletedAt: null,
        changeSeq: "5",
        updatedAt: nowIso,
      },
      {
        id: "ev-revoked-secret",
        accountId: workAcct.id,
        subCalendarId: "cal-revoked",
        googleEventId: "g-3",
        iCalUid: "revoked-secret@example.com",
        status: "confirmed",
        title: "Forbidden Revoked Secret",
        description: null,
        location: null,
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-24T20:00:00.000Z",
        endIso: "2026-12-24T21:00:00.000Z",
        isAllDay: false,
        timeZone: "America/Los_Angeles",
        organizerEmail: "work@example.com",
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: null,
        etag: "e3",
        deletedAt: null,
        changeSeq: "6",
        updatedAt: nowIso,
      },
    ];
    for (const ev of events) {
      await standaloneDb.upsertStandaloneEvent(ev);
    }
    await standaloneDb.close();

    await vault.saveGoogleCredential({
      namespace: STANDALONE_NAMESPACE,
      accountId: workAcct.id,
      providerSub: "sub-work",
      oauthClientId: TEST_CLIENT_ID,
      refreshToken: "rt-work",
      scope: "https://www.googleapis.com/auth/calendar",
    });
    await vault.saveGoogleCredential({
      namespace: STANDALONE_NAMESPACE,
      accountId: personalAcct.id,
      providerSub: "sub-personal",
      oauthClientId: TEST_CLIENT_ID,
      refreshToken: "rt-personal",
      scope: "https://www.googleapis.com/auth/calendar",
    });

    const controller = new ConnectionController({
      openDriver,
      vault,
      bundledClientId: TEST_CLIENT_ID,
    });
    await controller.initialize();

    const store = new MobileCalendarStore({
      controller,
      autoSyncOnReady: false,
      nowMs: () => Date.parse(nowIso),
      resolveTimeZone: () => "America/Los_Angeles",
    });
    await store.start();

    try {
      const snap0 = store.getSnapshot();
      // accessRole="none" must NEVER leak into visible mergedEvents!
      assert.equal(
        snap0.mergedEvents.some((e) => e.title.includes("Forbidden Revoked")),
        false,
      );

      // Visible-only search cannot find "Tokyo Flight" while Personal is disabled & Travel is hidden.
      const visibleCorpus = buildMobileSearchCorpus({
        accounts: snap0.accounts,
        calendars: snap0.calendars,
        events: snap0.events,
        visibleMergedEvents: snap0.mergedEvents,
        includeHidden: false,
      });
      assert.equal(
        searchEvents(buildEventSearchIndex(visibleCorpus.events), "Tokyo").totalMatches,
        0,
      );

      // Hidden-included search finds "Tokyo Flight JL1", flags it as hidden (even though freeBusy copy is visible!),
      // and STILL excludes accessRole="none"!
      const hiddenCorpus = buildMobileSearchCorpus({
        accounts: snap0.accounts,
        calendars: snap0.calendars,
        events: snap0.events,
        visibleMergedEvents: snap0.mergedEvents,
        includeHidden: true,
      });
      assert.equal(
        hiddenCorpus.events.some((e) => e.title.includes("Forbidden Revoked")),
        false,
      );
      const flightHits = searchEvents(
        buildEventSearchIndex(hiddenCorpus.events),
        "Tokyo",
      );
      assert.equal(flightHits.totalMatches, 1);
      const flightHit = flightHits.hits[0]!.event;
      assert.equal(hiddenCorpus.hiddenMergeKeys.has(flightHit.mergeKey), true);

      // Put Work in Solo mode, then reveal Tokyo Flight: must exit Solo, enable Personal, unhide Travel, and jump to 2026-12-29!
      store.setSoloAccountId(workAcct.id);
      let activeSelection: { mergeKey: string; revealToken: string } | null = null;
      const revealOutcome = revealAndSelectSearchHit({
        hitEvent: flightHit,
        store,
        onSelectRevealed: (sel) => {
          activeSelection = { mergeKey: sel.mergeKey, revealToken: sel.revealToken };
        },
        onRollbackFailedReveal: () => {},
      });
      assert.equal(revealOutcome.ok, true);
      assert.equal(revealOutcome.jumpDateKey, "2026-12-29");
      assert.equal(store.getSnapshot().soloAccountId, null);
      assert.equal(store.getSnapshot().anchorDateKey, "2026-12-29");
      assert.equal(
        store.getSnapshot().mergedEvents.find((e) => e.mergeKey === flightHit.mergeKey)
          ?.title,
        "Tokyo Flight JL1",
      );
      assert.ok(activeSelection !== null);
      assert.equal(revealOutcome.isExplicitPin, true);

      // Hidden-account email query on a dual-invited event where Work already has full title details:
      // searching "personal" MUST still reveal Personal and pin Personal's participation!
      await store.patchAccount(personalAcct.id, { enabled: false });
      await standaloneDbPatchTitleForDualSearchTest(openDriver);
      await controller.refreshActiveSnapshot();
      const snapDual = store.getSnapshot();
      const dualCorpus = buildMobileSearchCorpus({
        accounts: snapDual.accounts,
        calendars: snapDual.calendars,
        events: snapDual.events,
        visibleMergedEvents: snapDual.mergedEvents,
        includeHidden: true,
      });
      const personalHits = searchEvents(
        buildEventSearchIndex(dualCorpus.events),
        "personal@example.com",
      );
      assert.equal(personalHits.totalMatches, 1);
      assert.equal(
        dualCorpus.hiddenMergeKeys.has(personalHits.hits[0]!.event.mergeKey),
        true,
      );
      const dualReveal = revealAndSelectSearchHit({
        hitEvent: personalHits.hits[0]!.event,
        query: "personal@example.com",
        store,
        onSelectRevealed: () => {},
        onRollbackFailedReveal: () => {},
      });
      assert.equal(dualReveal.ok, true);
      assert.equal(
        store.getSnapshot().accounts.find((a) => a.id === personalAcct.id)?.enabled,
        true,
      );
      assert.ok(dualReveal.pinnedParticipationKey?.startsWith(`${personalAcct.id}::`));

      // Rollback test when free/busy copy survives on Work while Personal reveal fails asynchronously:
      // onRollbackFailedReveal MUST fire because the target chosen copy (Personal) failed to reveal!
      let rolledBackToken: string | null = null;
      const baseSnap = store.getSnapshot();
      const workOnlyMerged = baseSnap.mergedEvents.map((m) => ({
        ...m,
        participations: m.participations.filter((p) => p.accountId === workAcct.id),
      }));
      let callSeq = 0;
      revealAndSelectSearchHit({
        hitEvent: flightHit,
        query: "personal@example.com",
        store: {
          getSnapshot: () => {
            callSeq += 1;
            if (callSeq <= 2) {
              return {
                ...baseSnap,
                accounts: baseSnap.accounts.map((a) =>
                  a.id === personalAcct.id ? { ...a, enabled: false } : a,
                ),
                mergedEvents: workOnlyMerged,
              };
            }
            if (callSeq === 3) {
              return baseSnap; // optimistic reveal includes Personal
            }
            // After rejection: Work copy STILL exists, but Personal copy rolled back!
            return {
              ...baseSnap,
              accounts: baseSnap.accounts.map((a) =>
                a.id === personalAcct.id ? { ...a, enabled: false } : a,
              ),
              mergedEvents: workOnlyMerged,
            };
          },
          setSoloAccountId: () => {},
          setAnchorDateKey: () => {},
          patchAccount: async () => {
            throw new Error("Simulated SQLite write failure");
          },
        },
        onSelectRevealed: () => {},
        onRollbackFailedReveal: (rb) => {
          rolledBackToken = rb.revealToken;
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(rolledBackToken && rolledBackToken !== revealOutcome.revealToken);
    } finally {
      store.stop();
      await controller.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function standaloneDbPatchTitleForDualSearchTest(
  openDriver: ReturnType<typeof createNodeSqliteOpener>,
) {
  const db = await LocalCalendarDatabase.open(
    await openDriver(STANDALONE_DATABASE_FILENAME),
  );
  try {
    await db.upsertStandaloneCalendar({
      id: "cal-work-fb",
      accountId: "acct-work",
      googleCalendarId: "work@example.com",
      summary: "Work Primary",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "10",
      updatedAt: "2026-12-24T17:05:00.000Z",
    });
    await db.upsertStandaloneEvent({
      id: "ev-fb-copy",
      accountId: "acct-work",
      subCalendarId: "cal-work-fb",
      googleEventId: "g-1",
      iCalUid: "shared-flight@example.com",
      status: "confirmed",
      title: "Tokyo Flight JL1",
      description: "Terminal B",
      location: "SFO International",
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-29T18:00:00.000Z",
      endIso: "2026-12-29T19:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "personal@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "work@example.com", self: true, responseStatus: "accepted" },
        { email: "personal@example.com", responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: "e10",
      deletedAt: null,
      changeSeq: "11",
      updatedAt: "2026-12-24T17:05:00.000Z",
    });
  } finally {
    await db.close();
  }
}

test("Availability Slots trims busy intervals, formats 1–5 timezones, handles DST Spring-Forward/Fall-Back & 23:55 taps, and enforces sync coverage", async () => {
  const tz = "America/Los_Angeles";

  // 1. Late-night 23:55 tap clamps cleanly to 23:45–24:00 (15m remaining before local midnight).
  const lateTap = buildThirtyMinuteTapSlotRange({
    dateKey: "2026-12-24",
    rawMinute: 23 * 60 + 55,
    timeZone: tz,
    fallBackOccurrence: "earlier",
  });
  assert.equal(lateTap.ok, true);
  if (lateTap.ok) {
    assert.equal(lateTap.startMinute, 1425);
    assert.equal(
      Date.parse(lateTap.range.endIso) - Date.parse(lateTap.range.startIso),
      15 * 60_000,
    );
  }

  // 2. Nonexistent Spring-Forward gap (2026-03-08 02:15 America/Los_Angeles) is rejected cleanly.
  const springGapTap = buildThirtyMinuteTapSlotRange({
    dateKey: "2026-03-08",
    rawMinute: 2 * 60 + 15,
    timeZone: tz,
    fallBackOccurrence: "earlier",
  });
  assert.deepEqual(springGapTap, { ok: false, reason: "nonexistent-dst-time" });

  // 3. Repeated Fall-Back hour (2026-11-01 01:45 America/Los_Angeles) produces two distinct 30-elapsed-minute pockets.
  const fallEarlier = buildThirtyMinuteTapSlotRange({
    dateKey: "2026-11-01",
    rawMinute: 1 * 60 + 45,
    timeZone: tz,
    fallBackOccurrence: "earlier",
  });
  const fallLater = buildThirtyMinuteTapSlotRange({
    dateKey: "2026-11-01",
    rawMinute: 1 * 60 + 45,
    timeZone: tz,
    fallBackOccurrence: "later",
  });
  assert.equal(fallEarlier.ok && fallLater.ok, true);
  if (fallEarlier.ok && fallLater.ok) {
    assert.notEqual(fallEarlier.range.startIso, fallLater.range.startIso);
    assert.equal(
      Date.parse(fallEarlier.range.endIso) - Date.parse(fallEarlier.range.startIso),
      30 * 60_000,
    );
    assert.equal(
      Date.parse(fallLater.range.endIso) - Date.parse(fallLater.range.startIso),
      30 * 60_000,
    );
  }

  // 4. Multi-pocket reducer + busy-event trimming + 3-timezone formatting + individual removal + Clear All.
  const busyAccounts: AccountRecord[] = [
    {
      id: "a1",
      provider: "google",
      email: "work@example.com",
      displayName: "Work",
      shortLabel: "WRK",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const busyCals: SubCalendarRecord[] = [
    {
      id: "c1",
      accountId: "a1",
      googleCalendarId: "work@example.com",
      summary: "Work",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const busyMerged = mergeCrossAccountEvents({
    accounts: busyAccounts,
    calendars: busyCals,
    events: [
      {
        id: "busy-1",
        accountId: "a1",
        subCalendarId: "c1",
        googleEventId: "gb-1",
        iCalUid: "gb-1@example.com",
        status: "confirmed",
        title: "Standup",
        description: null,
        location: null,
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-24T18:00:00.000Z", // 10:00am PST
        endIso: "2026-12-24T18:30:00.000Z", // 10:30am PST
        isAllDay: false,
        timeZone: tz,
        organizerEmail: "work@example.com",
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: null,
        etag: "e1",
        deletedAt: null,
        changeSeq: "2",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    ],
  });

  let state = createInitialSlotsState(true);
  // Select 9:00am–11:30am PST (17:00Z–19:30Z) -> Standup carves it into 9:00–10:00am and 10:30–11:30am!
  state = slotsReducer(state, {
    type: "add-ranges",
    ranges: [
      {
        startIso: "2026-12-24T17:00:00.000Z",
        endIso: "2026-12-24T19:30:00.000Z",
      },
    ],
  });
  const computed = computeEffectiveAndPreviewSlots({
    state,
    allMergedEvents: busyMerged,
    days: ["2026-12-24"],
    primaryTimeZone: tz,
    displayTimeZones: [tz, "America/New_York", "Europe/London"],
  });
  assert.equal(computed.effectiveSlots.length, 2);
  assert.match(computed.formattedText, /PT/);
  assert.match(computed.formattedText, /ET/);

  let clipboardValue = "";
  const copyRes = await copySlotsText(computed.formattedText, async (txt) => {
    clipboardValue = txt;
  });
  assert.equal(copyRes.ok, true);
  assert.equal(clipboardValue, computed.formattedText);

  // Remove first pocket -> 1 pocket remains
  state = slotsReducer(state, {
    type: "remove-effective-slot",
    range: computed.effectiveSlots[0]!,
  });
  const afterRemove = computeEffectiveAndPreviewSlots({
    state,
    allMergedEvents: busyMerged,
    days: ["2026-12-24"],
    primaryTimeZone: tz,
    displayTimeZones: [tz],
  });
  assert.equal(afterRemove.effectiveSlots.length, 1);

  // Clear All -> 0 pockets
  state = slotsReducer(state, { type: "clear-slots" });
  assert.equal(state.committedRanges.length, 0);

  // 5. Sync coverage fails closed when bounds are unknown (null) or out of range.
  assert.equal(
    evaluateSlotsSyncCoverage({
      rangesToCheck: computed.effectiveSlots,
      syncedWindowStartMs: null,
      syncedWindowEndMs: null,
    }).verified,
    false,
  );
  assert.equal(
    evaluateSlotsSyncCoverage({
      rangesToCheck: computed.effectiveSlots,
      syncedWindowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
      syncedWindowEndMs: Date.parse("2027-06-01T00:00:00.000Z"),
    }).verified,
    true,
  );

  // 6. Cloud mode sync coverage fails closed when a visible account has syncError or null lastSyncedAt,
  // and passes only when every visible readable account has a verified provider sync timestamp.
  const cloudDir = makeTempDir("cloud-slots");
  const openCloudDriver = createNodeSqliteOpener(cloudDir);
  const cloudVault = new KeychainVault(new InMemorySecureStore());
  const cloudOrigin = "https://cal.example.com";
  const cloudInfo = resolveConnectionDatabaseInfo({
    mode: "cloud",
    origin: cloudOrigin,
  });
  try {
    const boot = await BootConfigStore.open(
      await openCloudDriver("davecal-boot-v1.db"),
    );
    await cloudVault.reconcileVaultOnStartup({
      localInstallId: null,
      persistLocalInstallId: (id) => boot.setInstallId(id),
      generateInstallId: () => "cloud-slots-install",
    });
    await boot.setActiveConnection({ mode: "cloud", origin: cloudOrigin });
    await boot.close();
    await cloudVault.saveCloudOwnerSecret(
      cloudOrigin,
      "owner-secret-twenty-plus-chars-ok",
    );

    const cloudDb = await LocalCalendarDatabase.open(
      await openCloudDriver(cloudInfo.filename),
    );
    await cloudDb.replaceBootstrapSnapshot({
      cursor: "42",
      serverTimeIso: "2026-12-24T17:00:00.000Z",
      accounts: [
        {
          id: "c-acct-1",
          provider: "google",
          email: "work@example.com",
          displayName: "Work",
          shortLabel: "WRK",
          colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
          enabled: true,
          lastSyncedAt: "2026-12-24T17:00:00.000Z",
          syncError: "Google refresh token expired",
          changeSeq: "1",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-12-24T17:00:00.000Z",
        },
      ],
      calendars: [
        {
          id: "c-cal-1",
          accountId: "c-acct-1",
          googleCalendarId: "work@example.com",
          summary: "Work",
          primary: true,
          accessRole: "owner",
          visible: true,
          muted: false,
          timeZone: tz,
          changeSeq: "1",
          updatedAt: "2026-12-24T17:00:00.000Z",
        },
      ],
      events: [],
    });
    await cloudDb.close();

    const cloudCtrl = new ConnectionController({
      openDriver: openCloudDriver,
      vault: cloudVault,
    });
    await cloudCtrl.initialize();
    const cloudStore = new MobileCalendarStore({
      controller: cloudCtrl,
      autoSyncOnReady: false,
      nowMs: () => Date.parse("2026-12-24T18:00:00.000Z"),
      resolveTimeZone: () => tz,
    });
    await cloudStore.start();
    try {
      // Account has syncError -> syncedWindow must be 0..0 (unverified!)
      const errSnap = cloudStore.getSnapshot();
      assert.equal(
        evaluateSlotsSyncCoverage({
          rangesToCheck: computed.effectiveSlots,
          syncedWindowStartMs: errSnap.syncedWindowStartMs,
          syncedWindowEndMs: errSnap.syncedWindowEndMs,
        }).verified,
        false,
      );

      // Clear syncError on account -> syncedWindow becomes verified!
      const liveScope = cloudCtrl.getActiveScope()!;
      await liveScope.db.applyCloudConfirmedChanges({
        accounts: [
          {
            ...errSnap.accounts[0]!,
            syncError: null,
            lastSyncedAt: "2026-12-24T18:00:00.000Z",
            changeSeq: "43",
          },
        ],
      });
      await cloudCtrl.refreshActiveSnapshot();
      const okSnap = cloudStore.getSnapshot();
      assert.equal(
        evaluateSlotsSyncCoverage({
          rangesToCheck: computed.effectiveSlots,
          syncedWindowStartMs: okSnap.syncedWindowStartMs,
          syncedWindowEndMs: okSnap.syncedWindowEndMs,
        }).verified,
        true,
      );
    } finally {
      cloudStore.stop();
      await cloudCtrl.close();
    }
  } finally {
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});

test("12-Theme Gallery preview/revert/A↔B swap & Command Center natural-language date jump", async () => {
  // Live preview overrides committed theme without mutating committed theme, and clearing reverts immediately.
  const previewing = resolveEffectiveMobileTheme({
    committedThemeId: "remix",
    previewThemeId: "v3",
  });
  assert.equal(previewing.id, "v3");
  const reverted = resolveEffectiveMobileTheme({
    committedThemeId: "remix",
    previewThemeId: null,
  });
  assert.equal(reverted.id, "remix");

  const nextPreview = stepPreviewedThemeId({
    committedThemeId: "remix",
    previewThemeId: null,
    key: "ArrowRight",
    columns: 2,
  });
  assert.ok(nextPreview && nextPreview !== "remix");

  // Command Center natural-language date jump ("next tuesday")
  const cmdItems = buildCommandCenterItems("next tuesday", {
    accounts: [],
    viewMode: "nday",
    nDays: 3,
    referenceDate: new Date("2026-12-24T18:00:00.000Z"), // Thu Dec 24, 2026
    timeZone: "America/Los_Angeles",
    activeThemeId: "remix",
  });
  assert.ok(cmdItems.length >= 1);
  assert.equal(cmdItems[0]!.action.type, "jump-date");
  if (cmdItems[0]!.action.type === "jump-date") {
    assert.equal(cmdItems[0]!.action.dateKey, "2026-12-29");
  }

  // Verify A↔B pinned theme swap persists in SQLite via ConnectionController
  const tmpDir = makeTempDir("themes");
  const openDriver = createNodeSqliteOpener(tmpDir);
  const vault = new KeychainVault(new InMemorySecureStore());
  const controller = new ConnectionController({
    openDriver,
    vault,
    bundledClientId: TEST_CLIENT_ID,
  });
  try {
    await controller.initialize();
    await controller.setThemeId("remix");
    await controller.setPinnedThemeId("v2");
    assert.equal(controller.getState().themeId, "remix");
    assert.equal(controller.getState().pinnedThemeId, "v2");

    await controller.swapPinnedTheme();
    assert.equal(controller.getState().themeId, "v2");
    assert.equal(controller.getState().pinnedThemeId, "remix");
  } finally {
    await controller.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pre-Meeting Notifications & Countdown Pill enforce meetingAgenda invitation rules, personal appointments, conflict picker & verified tap freshness", async () => {
  const nowMs = Date.parse("2026-12-24T17:55:00.000Z"); // 9:55am PST
  const tz = "America/Los_Angeles";

  const accounts: AccountRecord[] = [
    {
      id: "acct-work",
      provider: "google",
      email: "work@example.com",
      displayName: "Work",
      shortLabel: "WRK",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const calendars: SubCalendarRecord[] = [
    {
      id: "cal-primary",
      accountId: "acct-work",
      googleCalendarId: "work@example.com",
      summary: "Work",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "cal-shared-team",
      accountId: "acct-work",
      googleCalendarId: "eng-team@group.calendar.google.com",
      summary: "Eng Team Shared",
      primary: false,
      accessRole: "reader",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "2",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  const rawEvents: CalendarEventRecord[] = [
    // 1. Personal 0-attendee appointment without conference URL in 5 mins -> MUST alert, pillJoinTargets MUST be []!
    {
      id: "ev-dentist",
      accountId: "acct-work",
      subCalendarId: "cal-primary",
      googleEventId: "g-dentist",
      iCalUid: "dentist@example.com",
      status: "confirmed",
      title: "Dentist Checkup",
      description: null,
      location: "Downtown Clinic",
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-24T18:00:00.000Z",
      endIso: "2026-12-24T18:45:00.000Z",
      isAllDay: false,
      timeZone: tz,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: "e1",
      deletedAt: null,
      changeSeq: "3",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    // 2. Later invited video call -> MUST alert, and MUST NOT be joined by pill when Dentist is next!
    {
      id: "ev-arch-call",
      accountId: "acct-work",
      subCalendarId: "cal-primary",
      googleEventId: "g-arch",
      iCalUid: "arch@example.com",
      status: "confirmed",
      title: "Architecture Sync",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-24T19:00:00.000Z",
      endIso: "2026-12-24T19:30:00.000Z",
      isAllDay: false,
      timeZone: tz,
      organizerEmail: "lead@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "lead@example.com", organizer: true, responseStatus: "accepted" },
        { email: "work@example.com", self: true, responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: "e2",
      deletedAt: null,
      changeSeq: "4",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    // 3. Uninvited shared team calendar meeting -> MUST NEVER spam alerts!
    {
      id: "ev-uninvited-shared",
      accountId: "acct-work",
      subCalendarId: "cal-shared-team",
      googleEventId: "g-shared",
      iCalUid: "shared-standup@example.com",
      status: "confirmed",
      title: "Other Squad Standup",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/xyz-abcd-efg",
      startIso: "2026-12-24T18:10:00.000Z",
      endIso: "2026-12-24T18:25:00.000Z",
      isAllDay: false,
      timeZone: tz,
      organizerEmail: "other@example.com",
      selfResponseStatus: "needsAction",
      attendees: [
        { email: "other@example.com", organizer: true, responseStatus: "accepted" },
        { email: "teammate@example.com", responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: "e3",
      deletedAt: null,
      changeSeq: "5",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    // 4. Declined invite -> MUST NOT alert!
    {
      id: "ev-declined",
      accountId: "acct-work",
      subCalendarId: "cal-primary",
      googleEventId: "g-declined",
      iCalUid: "declined@example.com",
      status: "confirmed",
      title: "Declined Vendor Pitch",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/declined-call",
      startIso: "2026-12-24T18:15:00.000Z",
      endIso: "2026-12-24T18:45:00.000Z",
      isAllDay: false,
      timeZone: tz,
      organizerEmail: "vendor@example.com",
      selfResponseStatus: "declined",
      attendees: [
        { email: "vendor@example.com", organizer: true, responseStatus: "accepted" },
        { email: "work@example.com", self: true, responseStatus: "declined" },
      ],
      recurringEventId: null,
      etag: "e4",
      deletedAt: null,
      changeSeq: "6",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  ];

  const merged = mergeCrossAccountEvents({
    accounts,
    calendars,
    events: rawEvents,
  });

  // Countdown pill while Dentist Checkup (no video URL) is next: pillJoinTargets MUST be empty!
  const bundle = computeMobileMeetingAgendaBundle({
    accounts,
    mergedEvents: merged,
    soloAccountId: null,
    nowMs,
    timeZone: tz,
  });
  assert.match(bundle.menuBarSnapshot.trayTitle, /Dentist Checkup/);
  assert.equal(bundle.pillJoinTargets.length, 0);

  // Desired alerts at 1m lead time: schedules Dentist Checkup + Architecture Sync ONLY (excludes shared & declined!).
  const desired = buildDesiredPreMeetingAlerts({
    target: { mode: "standalone" },
    invalidatedReason: null,
    keychainLockedError: null,
    accounts,
    rawEvents,
    mergedEvents: merged,
    soloAccountId: null,
    leadMinutes: 1,
    nowMs,
    timeZone: tz,
  });
  assert.deepEqual(
    desired.map((d) => d.title),
    ["Dentist Checkup", "Architecture Sync"],
  );

  // Coordinator guards cold-start hydration (ready=false), deduplicates fingerprints, and clears on leadMinutes=0.
  const fakeAdapter = new FakeNotificationsAdapter();
  fakeAdapter.scheduled.set("davecal-premeeting:preexisting", {
    identifier: "davecal-premeeting:preexisting",
    data: { source: PREMEETING_NOTIFICATION_SOURCE, fingerprint: "old" },
  });
  const coordinator = new PreMeetingNotificationCoordinator(fakeAdapter);

  const uninitRes = await coordinator.reconcile({
    ready: false,
    target: { mode: "standalone" },
    invalidatedReason: null,
    keychainLockedError: null,
    accounts,
    calendars,
    rawEvents,
    mergedEvents: merged,
    soloAccountId: null,
    leadMinutes: 1,
    nowMs,
    timeZone: tz,
  });
  assert.equal(uninitRes.status, "uninitialized");
  assert.equal(fakeAdapter.scheduled.has("davecal-premeeting:preexisting"), true);

  const firstPass = await coordinator.reconcile({
    ready: true,
    target: { mode: "standalone" },
    invalidatedReason: null,
    keychainLockedError: null,
    accounts,
    calendars,
    rawEvents,
    mergedEvents: merged,
    soloAccountId: null,
    leadMinutes: 1,
    nowMs,
    timeZone: tz,
  });
  assert.equal(firstPass.status, "reconciled");
  assert.equal(firstPass.scheduledCount, 2);
  assert.equal(fakeAdapter.scheduled.has("davecal-premeeting:preexisting"), false);

  const secondPass = await coordinator.reconcile({
    ready: true,
    target: { mode: "standalone" },
    invalidatedReason: null,
    keychainLockedError: null,
    accounts,
    calendars,
    rawEvents,
    mergedEvents: merged,
    soloAccountId: null,
    leadMinutes: 1,
    nowMs: nowMs + 10_000,
    timeZone: tz,
  });
  assert.equal(secondPass.addedIds.length, 0);
  assert.equal(secondPass.unchangedIds.length, 2);

  // Notification tap freshness verification:
  // 1) partial_error sync (syncedAccountIds empty) MUST downgrade JOIN_CALL to focused-detail instead of auto-joining!
  const archAlert = desired[1]!;
  const joinResponse: NotificationResponseLike = {
    actionIdentifier: PREMEETING_ACTION_JOIN_CALL,
    notification: {
      date: nowMs,
      request: {
        identifier: archAlert.identifier,
        content: {
          data: {
            source: PREMEETING_NOTIFICATION_SOURCE,
            targetKey: archAlert.targetKey,
            occurrenceKey: archAlert.occurrenceKey,
            mergeKey: archAlert.mergeKey,
            primaryEventId: archAlert.primaryEventId,
            primaryAccountId: archAlert.primaryAccountId,
            conferenceAccountId: archAlert.conferenceAccountId,
            startIso: archAlert.startIso,
            endIso: archAlert.endIso,
          },
        },
      },
    },
  };

  let jumpedDate = "";
  const partialSyncTap = await resolvePreMeetingNotificationTap({
    response: joinResponse,
    seenResponseKeys: new Set(),
    store: {
      getSnapshot: () => ({
        connection: {
          ready: true,
          connectionEpoch: 1,
          activeTarget: { mode: "standalone" },
          invalidatedReason: null,
        },
        accounts,
        events: rawEvents,
        mergedEvents: merged,
        soloAccountId: null,
        syncError: null,
        timeZone: tz,
      }),
      syncNowWithReport: async () => ({
        ok: true,
        syncedAccountIds: new Set<string>(), // e.g. partial_error on acct-work!
        error: null,
      }),
      refreshActiveSnapshot: async () => {},
      setAnchorDateKey: (dk) => {
        jumpedDate = dk;
      },
      getNowMs: () => nowMs,
    },
  });
  assert.equal(partialSyncTap.outcome, "focused-detail");
  assert.equal(jumpedDate, "2026-12-24");

  // 2) Affirmative syncedAccountIds + unchanged startIso + invited event -> joined-call!
  const verifiedJoinTap = await resolvePreMeetingNotificationTap({
    response: joinResponse,
    seenResponseKeys: new Set(),
    store: {
      getSnapshot: () => ({
        connection: {
          ready: true,
          connectionEpoch: 1,
          activeTarget: { mode: "standalone" },
          invalidatedReason: null,
        },
        accounts,
        events: rawEvents,
        mergedEvents: merged,
        soloAccountId: null,
        syncError: null,
        timeZone: tz,
      }),
      syncNowWithReport: async () => ({
        ok: true,
        syncedAccountIds: new Set(["acct-work"]),
        error: null,
      }),
      refreshActiveSnapshot: async () => {},
      setAnchorDateKey: () => {},
      getNowMs: () => nowMs,
    },
  });
  assert.deepEqual(verifiedJoinTap, {
    outcome: "joined-call",
    mergeKey: archAlert.mergeKey,
    dateKey: "2026-12-24",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
  });

  // 3) Default notification tap opens EventDetailSheet (focused-detail) rather than auto-launching browser.
  const defaultTap = await resolvePreMeetingNotificationTap({
    response: { ...joinResponse, actionIdentifier: PREMEETING_DEFAULT_ACTION },
    seenResponseKeys: new Set(),
    store: {
      getSnapshot: () => ({
        connection: {
          ready: true,
          connectionEpoch: 1,
          activeTarget: { mode: "standalone" },
          invalidatedReason: null,
        },
        accounts,
        events: rawEvents,
        mergedEvents: merged,
        soloAccountId: null,
        syncError: null,
        timeZone: tz,
      }),
      syncNowWithReport: async () => ({
        ok: true,
        syncedAccountIds: new Set(["acct-work"]),
        error: null,
      }),
      refreshActiveSnapshot: async () => {},
      setAnchorDateKey: () => {},
      getNowMs: () => nowMs,
    },
  });
  assert.equal(defaultTap.outcome, "focused-detail");

  // 4) Coordinator disconnect recovery: if schedule() rejects on pass 1 while a disconnect (target=null)
  // is queued in the same coalesced loop, pass 2 STILL cancels all scheduled alerts!
  let failNextSchedule = true;
  const origSchedule = fakeAdapter.schedule.bind(fakeAdapter);
  fakeAdapter.schedule = async (alert) => {
    if (failNextSchedule) {
      failNextSchedule = false;
      throw new Error("Simulated iOS notification daemon hiccup");
    }
    return origSchedule(alert);
  };
  const p1 = coordinator.reconcile({
    ready: true,
    target: { mode: "standalone" },
    invalidatedReason: null,
    keychainLockedError: null,
    accounts,
    calendars,
    rawEvents,
    mergedEvents: merged,
    soloAccountId: null,
    leadMinutes: 5, // new fingerprint triggers schedule()
    nowMs,
    timeZone: tz,
  });
  const p2 = coordinator.reconcile({
    ready: true,
    target: null, // disconnect queued immediately behind p1!
    invalidatedReason: null,
    keychainLockedError: null,
    accounts: [],
    calendars: [],
    rawEvents: [],
    mergedEvents: [],
    soloAccountId: null,
    leadMinutes: 5,
    nowMs,
    timeZone: tz,
  });
  const [, finalDisconnectSummary] = await Promise.all([p1, p2]);
  assert.equal(finalDisconnectSummary.status, "cleared");
  assert.equal(fakeAdapter.scheduled.size, 0);

  // 5) Transient DB error on notification tap does NOT poison seenResponseKeys!
  const retrySeen = new Set<string>();
  let refreshAttempt = 0;
  const flakyStore = {
    getSnapshot: () => ({
      connection: {
        ready: true,
        connectionEpoch: 1,
        activeTarget: { mode: "standalone" as const },
        invalidatedReason: null,
      },
      accounts,
      events: rawEvents,
      mergedEvents: merged,
      soloAccountId: null,
      syncError: null,
      timeZone: tz,
    }),
    syncNowWithReport: async () => ({
      ok: true,
      syncedAccountIds: new Set(["acct-work"]),
      error: null,
    }),
    refreshActiveSnapshot: async () => {
      refreshAttempt += 1;
      if (refreshAttempt === 1) {
        throw new Error("SQLite busy");
      }
    },
    setAnchorDateKey: () => {},
    getNowMs: () => nowMs,
  };
  await assert.rejects(
    () =>
      resolvePreMeetingNotificationTap({
        response: joinResponse,
        seenResponseKeys: retrySeen,
        store: flakyStore,
      }),
    /SQLite busy/,
  );
  const retriedTap = await resolvePreMeetingNotificationTap({
    response: joinResponse,
    seenResponseKeys: retrySeen,
    store: flakyStore,
  });
  assert.equal(retriedTap.outcome, "joined-call");
});

test("Hardware Keyboard & UIKeyCommand evaluator guards text inputs/IME/Option chords, Quick Create chords, Slots blocks & fail-closed pinned RSVP", () => {
  const tz = "America/Los_Angeles";
  const accounts: AccountRecord[] = [
    {
      id: "acct-a",
      provider: "google",
      email: "work@example.com",
      displayName: "Work",
      shortLabel: "WRK",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "acct-b",
      provider: "google",
      email: "personal@example.com",
      displayName: "Personal",
      shortLabel: "PRS",
      colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[1],
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "2",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const calendars: SubCalendarRecord[] = [
    {
      id: "cal-a",
      accountId: "acct-a",
      googleCalendarId: "work@example.com",
      summary: "Work",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "cal-b",
      accountId: "acct-b",
      googleCalendarId: "personal@example.com",
      summary: "Personal",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "2",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const merged = mergeCrossAccountEvents({
    accounts,
    calendars,
    events: [
      {
        id: "ev-b",
        accountId: "acct-b",
        subCalendarId: "cal-b",
        googleEventId: "gb",
        iCalUid: "dual-invite@example.com",
        status: "confirmed",
        title: "Cross-Account Review",
        description: "Insecure http://example.com/room link",
        location: null,
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-24T18:00:00.000Z",
        endIso: "2026-12-24T18:30:00.000Z",
        isAllDay: false,
        timeZone: tz,
        organizerEmail: "host@example.com",
        selfResponseStatus: "needsAction",
        attendees: [
          { email: "host@example.com", organizer: true, responseStatus: "accepted" },
          { email: "personal@example.com", self: true, responseStatus: "needsAction" },
        ],
        recurringEventId: null,
        etag: "eb",
        deletedAt: null,
        changeSeq: "3",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    ],
  });
  const ev = merged[0]!;

  const baseCtx = {
    viewMode: "nday" as const,
    nDays: 3,
    anchorDate: new Date("2026-12-24T12:00:00.000Z"),
    timeZone: tz,
    visibleEvents: merged,
    allEvents: merged,
    invitedJoinFallbackUrl: "https://meet.google.com/abc-defg-hij",
    accounts,
    focusedMergeKey: null,
    selectedMergeKey: null,
    pinnedParticipationKey: null,
    isExplicitParticipationPin: false,
    activeOverlay: "none" as const,
    isBlockingModalOpen: false,
    isSlotsActive: false,
    hasActiveSlotsSweep: false,
    isEventDragActive: false,
    committedThemeId: "remix" as const,
    previewThemeId: null,
    now: new Date("2026-12-24T17:55:00.000Z"),
  };

  // 1. IME marked text & text-input focus suppress single keys and Option chords, while allowing Cmd+K.
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "k",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isTextInputFocused: true,
        hasMarkedText: true,
      },
      baseCtx,
    ),
    { kind: "ignore" },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "c",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isTextInputFocused: true,
      },
      baseCtx,
    ),
    { kind: "ignore" },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "1",
        code: "Digit1",
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        isTextInputFocused: true,
      },
      baseCtx,
    ),
    { kind: "ignore" },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "k",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isTextInputFocused: true,
      },
      baseCtx,
    ),
    { kind: "dispatch", action: { type: "toggle-command-center" } },
  );

  // 2. Quick Create overlay: Cmd+2 switches writable account, Cmd+Shift+M toggles video even with focused input.
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "2",
        code: "Digit2",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isTextInputFocused: true,
      },
      { ...baseCtx, activeOverlay: "quick-create" },
    ),
    { kind: "quick-create-select-account-index", accountIndex: 2 },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "m",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        isTextInputFocused: true,
      },
      { ...baseCtx, activeOverlay: "quick-create" },
    ),
    { kind: "quick-create-toggle-video" },
  );

  // 3. Slots mode blocks 'c' (Quick Create) while handling Cmd+C copy and Esc sweep/exit.
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "c",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
      { ...baseCtx, activeOverlay: "slots", isSlotsActive: true },
    ),
    { kind: "ignore" },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "c",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
      { ...baseCtx, activeOverlay: "slots", isSlotsActive: true },
    ),
    { kind: "slots-copy" },
  );
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "Escape",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
      {
        ...baseCtx,
        activeOverlay: "slots",
        isSlotsActive: true,
        hasActiveSlotsSweep: true,
      },
    ),
    { kind: "slots-cancel-sweep" },
  );

  // 4. Context-sensitive 'm': Month view when unselected; Tentative RSVP when event is selected!
  const monthDec = evaluateMobileHardwareKeyEvent(
    {
      key: "m",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    },
    baseCtx,
  );
  assert.deepEqual(monthDec, {
    kind: "dispatch",
    action: { type: "set-view", viewMode: "month" },
  });

  const validPin = getParticipationKey(ev.participations[0]!);
  const tentativeDec = evaluateMobileHardwareKeyEvent(
    {
      key: "m",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    },
    {
      ...baseCtx,
      selectedMergeKey: ev.mergeKey,
      pinnedParticipationKey: validPin,
      isExplicitParticipationPin: true,
    },
  );
  assert.equal(tentativeDec.kind, "rsvp-pinned-or-selected");
  if (tentativeDec.kind === "rsvp-pinned-or-selected") {
    assert.equal(tentativeDec.responseStatus, "tentative");
    assert.equal(tentativeDec.explicitParticipationKey, validPin);
  }

  // 5. Fail-closed explicit participation pin: if pinned copy (acct-a) vanished on sync, NEVER RSVP on acct-b!
  const stalePinDec = evaluateMobileHardwareKeyEvent(
    {
      key: "y",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    },
    {
      ...baseCtx,
      selectedMergeKey: ev.mergeKey,
      pinnedParticipationKey: "acct-a::cal-a::ev-a-removed",
      isExplicitParticipationPin: true,
    },
  );
  assert.deepEqual(stalePinDec, { kind: "pinned-participation-missing" });

  // 6. 'v' strictly revalidates HTTPS conference URL (rejecting http:// link on selected event).
  const selectedNoHttpsVideo = evaluateMobileHardwareKeyEvent(
    {
      key: "v",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    },
    { ...baseCtx, selectedMergeKey: ev.mergeKey },
  );
  assert.deepEqual(selectedNoHttpsVideo, { kind: "no-verified-meeting-link" });

  // 7. '?' (Shift+/) toggles Shortcut HUD.
  assert.deepEqual(
    evaluateMobileHardwareKeyEvent(
      {
        key: "?",
        code: "Slash",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
      },
      baseCtx,
    ),
    { kind: "dispatch", action: { type: "toggle-shortcut-hud" } },
  );
});
