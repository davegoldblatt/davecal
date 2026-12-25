import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSplitRecurrenceRules,
  countScheduledRruleSlotsBefore,
} from "../../src/server/writeback/recurrence";
import {
  draftToCreateEventRequest,
  parseQuickEvent,
} from "../../src/client/nlp/parseQuickEvent";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  SubCalendarRecord,
} from "../../src/types/calendar";
import {
  CloudAuthRejectedError,
  type CloudAppStateAdapter,
} from "../src/auth/cloudConnection";
import {
  GoogleTokenManager,
} from "../src/auth/googlePkceOAuth";
import {
  assertValidSecureStoreKey,
  KeychainVault,
  type SecureStoreAdapter,
  type SecureStoreWriteOptions,
} from "../src/auth/keychainVault";
import { CloudCalendarRepository } from "../src/engine/cloudRepository";
import { WritebackError } from "../src/engine/errors";
import {
  didGainCachedEventVisibility,
  didLoseCachedEventVisibility,
  getCalendarAccessCapabilities,
  projectGoogleEventForRole,
} from "../src/engine/permissions";
import {
  computeStandaloneSyncWindow,
  syncAllStandaloneAccounts,
  syncStandaloneAccount,
} from "../src/engine/standaloneSync";
import {
  createStandaloneEvent,
  deleteStandaloneEvent,
  deriveDeterministicGoogleEventId,
  recoverPendingSplitJournals,
  rsvpStandaloneEvent,
  updateStandaloneEvent,
} from "../src/engine/standaloneWriteback";
import {
  MobileCalendarStore,
  type MobileTimerAdapter,
  type MobileTimerHandleLike,
} from "../src/state/useMobileCalendarStore";
import { ConnectionController } from "../src/storage/connectionController";
import { LocalCalendarDatabase } from "../src/storage/localDatabase";
import {
  STANDALONE_DATABASE_FILENAME,
  STANDALONE_NAMESPACE,
} from "../src/storage/migrations";
import { sha256Hex } from "../src/storage/sha256";
import {
  createNodeSqliteOpener,
  NodeSqliteDriver,
} from "./helpers/nodeSqliteDriver";

const TEST_CLIENT_ID = "12345678-ioswave3client.apps.googleusercontent.com";
const TEST_OWNER_SECRET = "owner-secret-wave3-verified-1234567890";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `davecal-wave3-${prefix}-`));
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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

  fireNextTimeout(): { fired: boolean; delayMs?: number } {
    const first = this.timeouts.entries().next();
    if (first.done) {
      return { fired: false };
    }
    const [id, entry] = first.value;
    this.timeouts.delete(id);
    entry.fn();
    return { fired: true, delayMs: entry.delayMs };
  }
}

test("GoogleTokenManager resolves version-change refresh without self-deadlock, invalidates first-ever inflight namespace refresh, and coalesces concurrent 401s", async () => {
  const secureStore = new InMemorySecureStore();
  const vault = new KeychainVault(secureStore);
  await vault.saveGoogleCredential({
    namespace: STANDALONE_NAMESPACE,
    accountId: "acct-1",
    providerSub: "sub-1",
    oauthClientId: TEST_CLIENT_ID,
    refreshToken: "rt-v1",
    scope: "https://www.googleapis.com/auth/calendar",
  });

  let refreshCallCount = 0;
  let releaseFirstRefresh!: () => void;
  const firstRefreshGate = new Promise<void>((resolve) => {
    releaseFirstRefresh = resolve;
  });

  const tokenManager = new GoogleTokenManager(vault, {
    fetchImpl: async (_url, init) => {
      refreshCallCount += 1;
      const bodyStr = String(init?.body ?? "");
      if (refreshCallCount === 1) {
        assert.match(bodyStr, /refresh_token=rt-v1/);
        // Simulate concurrent interactive reconnect bumping tokenVersion WITHOUT bumping tokenManager epoch!
        await vault.saveGoogleCredential({
          namespace: STANDALONE_NAMESPACE,
          accountId: "acct-1",
          providerSub: "sub-1",
          oauthClientId: TEST_CLIENT_ID,
          refreshToken: "rt-v2",
          scope: "https://www.googleapis.com/auth/calendar",
        });
        await firstRefreshGate;
        return jsonResponse(200, {
          access_token: "stale-at-v1",
          expires_in: 3600,
          refresh_token: "rt-rotated-stale",
        });
      }
      assert.match(bodyStr, /refresh_token=rt-v2/);
      return jsonResponse(200, {
        access_token: "fresh-at-v2",
        expires_in: 3600,
      });
    },
  });

  const pendingToken = tokenManager.getValidAccessToken({
    namespace: STANDALONE_NAMESPACE,
    accountId: "acct-1",
  });
  setTimeout(() => releaseFirstRefresh(), 10);
  const resolved = await Promise.race([
    pendingToken,
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error("Token refresh self-deadlocked")), 2_000),
    ),
  ]);
  assert.equal(resolved, "fresh-at-v2");
  assert.equal(refreshCallCount, 2);

  // Second defect check: invalidateNamespace during a first-ever refresh on a fresh manager
  // must prevent the pre-invalidation refresh token from remaining cached after credential removal.
  let releaseNsRefresh!: () => void;
  const nsGate = new Promise<void>((resolve) => {
    releaseNsRefresh = resolve;
  });
  const freshTm = new GoogleTokenManager(vault, {
    fetchImpl: async () => {
      await nsGate;
      return jsonResponse(200, { access_token: "pre-switch-token", expires_in: 3600 });
    },
  });

  const firstEverPromise = freshTm.getValidAccessToken({
    namespace: STANDALONE_NAMESPACE,
    accountId: "acct-1",
  });
  await new Promise((r) => setTimeout(r, 10));
  freshTm.invalidateNamespace(STANDALONE_NAMESPACE);
  await vault.deleteGoogleCredential(STANDALONE_NAMESPACE, "acct-1");
  releaseNsRefresh();
  await assert.rejects(
    firstEverPromise,
    /removed or connection changed|superseded|No stored Google credential/,
  );

  // Third check: concurrent 401s passing the same rejectedAccessToken coalesce onto 1 refresh!
  await vault.saveGoogleCredential({
    namespace: STANDALONE_NAMESPACE,
    accountId: "acct-2",
    providerSub: "sub-2",
    oauthClientId: TEST_CLIENT_ID,
    refreshToken: "rt-coalesce",
    scope: "https://www.googleapis.com/auth/calendar",
  });
  let coalesceRefreshes = 0;
  const coalesceTm = new GoogleTokenManager(vault, {
    fetchImpl: async () => {
      coalesceRefreshes += 1;
      await new Promise((r) => setTimeout(r, 15));
      return jsonResponse(200, { access_token: "at-after-401", expires_in: 3600 });
    },
  });
  coalesceTm.seedAccessToken({
    namespace: STANDALONE_NAMESPACE,
    accountId: "acct-2",
    accessToken: "at-expired",
    tokenVersion: 1,
  });

  const [tA, tB, tC] = await Promise.all([
    coalesceTm.getValidAccessToken({
      accountId: "acct-2",
      forceRefresh: true,
      rejectedAccessToken: "at-expired",
    }),
    coalesceTm.getValidAccessToken({
      accountId: "acct-2",
      forceRefresh: true,
      rejectedAccessToken: "at-expired",
    }),
    coalesceTm.getValidAccessToken({
      accountId: "acct-2",
      forceRefresh: true,
      rejectedAccessToken: "at-expired",
    }),
  ]);
  assert.equal(tA, "at-after-401");
  assert.equal(tB, "at-after-401");
  assert.equal(tC, "at-after-401");
  assert.equal(coalesceRefreshes, 1);
  // A laggard request arriving later with the already-rotated rejectedAccessToken reuses at-after-401 immediately!
  const tLate = await coalesceTm.getValidAccessToken({
    accountId: "acct-2",
    forceRefresh: true,
    rejectedAccessToken: "at-expired",
  });
  assert.equal(tLate, "at-after-401");
  assert.equal(coalesceRefreshes, 1);
});

test("Capability model enforces writerWithoutPrivateAccess, unknown-role fail-closed, visibility transitions, and hidden guest redaction", () => {
  assert.deepEqual(getCalendarAccessCapabilities("writerWithoutPrivateAccess"), {
    canReadFreeBusy: true,
    canReadOrdinaryDetails: true,
    canReadPrivateDetails: false,
    canWriteOrdinary: true,
  });
  assert.deepEqual(getCalendarAccessCapabilities("mysteryFutureRole"), {
    canReadFreeBusy: false,
    canReadOrdinaryDetails: false,
    canReadPrivateDetails: false,
    canWriteOrdinary: false,
  });

  assert.equal(didLoseCachedEventVisibility("writer", "writerWithoutPrivateAccess"), true);
  assert.equal(didLoseCachedEventVisibility("writerWithoutPrivateAccess", "reader"), false);
  assert.equal(didLoseCachedEventVisibility("freeBusyReader", "none"), true);
  assert.equal(didGainCachedEventVisibility("reader", "writer"), true);
  assert.equal(didGainCachedEventVisibility("freeBusyReader", "reader"), true);

  const secretEvent = {
    id: "g-priv",
    summary: "Executive Compensation Review",
    description: "Confidential notes",
    location: "Room 42",
    visibility: "private",
    guestsCanSeeOtherGuests: false,
    organizer: { email: "owner@example.com" },
    attendees: [
      { email: "owner@example.com", organizer: true, responseStatus: "accepted" },
      { email: "personal@example.com", responseStatus: "accepted" },
      { email: "secret-guest@example.com", responseStatus: "tentative" },
    ],
    start: { dateTime: "2026-12-26T18:00:00.000Z" },
    end: { dateTime: "2026-12-26T19:00:00.000Z" },
  };

  const projectedRestrictedWriter = projectGoogleEventForRole(
    secretEvent,
    "writerWithoutPrivateAccess",
  );
  assert.equal(projectedRestrictedWriter?.summary, "(No title)");
  assert.equal(projectedRestrictedWriter?.description, undefined);
  assert.equal(projectedRestrictedWriter?.attendees, undefined);

  assert.equal(projectGoogleEventForRole(secretEvent, "unknownRole"), null);

  // Public event with guestsCanSeeOtherGuests: false hides third-party guests on cross-account mirror.
  const hiddenGuestPublic = {
    ...secretEvent,
    visibility: "default",
  };
  const projectedMirror = projectGoogleEventForRole(hiddenGuestPublic, "owner", {
    stripSelf: true,
    isCrossAccountMirror: true,
    destinationAccountEmail: "personal@example.com",
  });
  assert.deepEqual(
    projectedMirror?.attendees?.map((a) => a.email),
    ["owner@example.com", "personal@example.com"],
  );
});

test("Sub-Step 1 (standaloneSync): rolling-window extension across 6h steps + exact 24h threshold, >= +400d pruning, 410 recovery, role downgrades/upgrades, page-2 downgrade, syncStartSeq edit/delete protection, event-404 safety, and multi-account error isolation", async () => {
  const dir = makeTempDir("substep1-sync");
  try {
    const db = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, "standalone-sync.db"),
    );

    const { account: acctWork } = await db.upsertStandaloneAccount({
      providerSub: "sub-work",
      email: "work@example.com",
      displayName: "Work",
      generateId: () => "acct-work",
      nowIso: "2026-12-24T10:00:00.000Z",
    });
    const { account: acctBroken } = await db.upsertStandaloneAccount({
      providerSub: "sub-broken",
      email: "second@example.com",
      displayName: "Broken",
      generateId: () => "acct-broken",
      nowIso: "2026-12-24T10:00:01.000Z",
    });

    const t0 = new Date("2026-12-24T12:00:00.450Z");
    const win0 = computeStandaloneSyncWindow(t0);
    let calendarRole = "writer";
    let page2DowngradeRole: string | null = null;
    let trigger410Once = false;
    let failRecoveryPage2 = false;
    const requestedUrls: string[] = [];

    // Seed a historical (< -90d) event to verify retention vs 410 behavior.
    const calSeeded = await db.upsertStandaloneCalendar({
      id: "cal-work-1",
      accountId: acctWork.id,
      googleCalendarId: "work@example.com",
      summary: "Work Primary",
      primary: true,
      accessRole: "writer",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
    });
    await db.upsertStandaloneEvent({
      id: "ev-ancient",
      accountId: acctWork.id,
      subCalendarId: calSeeded.id,
      googleEventId: "g-ancient",
      iCalUid: "ancient@example.com",
      status: "confirmed",
      title: "Ancient Q1 Kickoff",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2025-01-10T18:00:00.000Z",
      endIso: "2025-01-10T19:00:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: "etag-ancient",
      deletedAt: null,
    });

    let googleStateMode: "bootstrap" | "incremental_idle" | "incremental_horizon" = "bootstrap";

    const getAccessToken = async (accountId: string) => {
      if (accountId === acctBroken.id) {
        throw new Error("Google rejected or expired this token (invalid_grant).");
      }
      return "tok-work";
    };

    const syncFetch = async (urlStr: string): Promise<Response> => {
      requestedUrls.push(urlStr);
      const url = new URL(urlStr);
      if (url.pathname.endsWith("/calendarList")) {
        return jsonResponse(200, {
          items: [
            {
              id: "work@example.com",
              summary: "Work Primary",
              primary: true,
              accessRole: calendarRole,
              timeZone: "America/Los_Angeles",
            },
          ],
        });
      }

      if (url.pathname.includes("/calendars/work%40example.com/events")) {
        const syncToken = url.searchParams.get("syncToken");
        const pageToken = url.searchParams.get("pageToken");
        const timeMin = url.searchParams.get("timeMin");
        const timeMax = url.searchParams.get("timeMax");

        if (trigger410Once && syncToken) {
          trigger410Once = false;
          return jsonResponse(410, {
            error: { code: 410, message: "Sync token is no longer valid" },
          });
        }

        if (syncToken) {
          if (googleStateMode === "incremental_idle") {
            return jsonResponse(200, {
              accessRole: calendarRole,
              items: [],
              nextSyncToken: "st-idle",
            });
          }
          // Return a recurring instance AT exact windowMax (exclusive boundary -> must be pruned!)
          // and a modified near-term event.
          const currentMaxIso = lastRequestedHorizonMaxIso ?? win0.windowMaxIso;
          return jsonResponse(200, {
            accessRole: calendarRole,
            items: [
              {
                id: "rec_exact_boundary",
                recurringEventId: "rec_master",
                summary: "Boundary Recurring Instance",
                start: { dateTime: currentMaxIso },
                end: {
                  dateTime: new Date(Date.parse(currentMaxIso) + 1800_000).toISOString(),
                },
                etag: "etag-rec-bound",
              },
            ],
            nextSyncToken: "st-after-horizon",
          });
        }

        // Window mode: either full bootstrap/recovery or rolling-window extension!
        if (timeMin && timeMax && Date.parse(timeMax) - Date.parse(timeMin) <= 48 * 3600_000) {
          // Rolling horizon extension request!
          lastRequestedHorizonMinIso = timeMin;
          lastRequestedHorizonMaxIso = timeMax;
          return jsonResponse(200, {
            accessRole: calendarRole,
            items: [
              {
                id: "g-newly-entering-400d",
                summary: "Annual Strategy Offsite (+400d)",
                start: { dateTime: new Date(Date.parse(timeMax) - 3600_000).toISOString() },
                end: { dateTime: new Date(Date.parse(timeMax) - 1800_000).toISOString() },
                etag: "etag-400d",
              },
            ],
            nextSyncToken: "window-extension-token-must-be-ignored",
          });
        }

        // Full -90d..+400d window bootstrap / recovery (2 pages)
        if (!pageToken) {
          return jsonResponse(200, {
            accessRole: calendarRole,
            items: [
              {
                id: "g-base-1",
                iCalUid: "base-1@example.com",
                summary: calendarRole === "reader" ? "(No title)" : "Private Board Prep",
                visibility: "private",
                description: calendarRole === "reader" ? undefined : "Top secret",
                start: { dateTime: "2026-12-25T18:00:00.000Z" },
                end: { dateTime: "2026-12-25T19:00:00.000Z" },
                etag: `etag-base-${calendarRole}`,
              },
            ],
            nextPageToken: "p2",
          });
        }

        if (failRecoveryPage2) {
          return jsonResponse(503, { error: { code: 503, message: "Backend unavailable" } });
        }

        return jsonResponse(200, {
          accessRole: page2DowngradeRole ?? calendarRole,
          items: [
            {
              id: "g-base-2",
              summary: "Team Standup",
              conferenceData: {
                entryPoints: [
                  { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
                ],
              },
              start: { dateTime: "2026-12-26T17:00:00.000Z" },
              end: { dateTime: "2026-12-26T17:30:00.000Z" },
              etag: "etag-base-2",
            },
          ],
          nextSyncToken: "st-boot-1",
        });
      }

      return jsonResponse(404, { error: { code: 404, message: "Not found" } });
    };

    let lastRequestedHorizonMinIso: string | null = null;
    let lastRequestedHorizonMaxIso: string | null = null;

    // 1. Multi-account sync: broken account records syncError without blocking healthy account bootstrap!
    const allResults = await syncAllStandaloneAccounts({
      db,
      getAccessToken,
      now: t0,
      fetchImpl: syncFetch,
    });
    assert.equal(allResults.length, 2);
    assert.equal(allResults[0].status, "synced");
    assert.equal(allResults[1].status, "partial_error");

    const accountsAfterBoot = await db.listAccounts();
    const brokenRow = accountsAfterBoot.find((a) => a.id === acctBroken.id)!;
    assert.match(brokenRow.syncError ?? "", /invalid_grant/);
    await db.patchStandaloneAccount(acctBroken.id, { enabled: false });

    let activeEvents = await db.listActiveEvents();
    assert.equal(activeEvents.some((e) => e.googleEventId === "g-base-1"), true);
    assert.equal(activeEvents.some((e) => e.googleEventId === "g-base-2"), true);
    assert.equal(
      activeEvents.find((e) => e.googleEventId === "g-base-2")?.conferenceUrl,
      "https://meet.google.com/abc-defg-hij",
    );

    // 2. Rolling-window horizon extension with 24h threshold across four 6-hour syncs:
    // Syncs at +6h, +12h, +18h skip extension AND preserve window_max; +24h exact fetches full 24h entering slice!
    const DAY_MS = 24 * 60 * 60 * 1000;
    googleStateMode = "incremental_idle";
    for (const hours of [6, 12, 18]) {
      const res = await syncStandaloneAccount(acctWork.id, {
        db,
        getAccessToken,
        now: new Date(t0.getTime() + hours * 3600_000),
        minHorizonAdvanceMs: DAY_MS,
        fetchImpl: syncFetch,
      });
      assert.equal(res.calendars[0].horizonExtended, false);
    }
    const cursorAt18h = await db.getSyncCursor(calSeeded.id);
    assert.equal(cursorAt18h?.windowMax, win0.windowMaxIso);

    googleStateMode = "incremental_horizon";
    const tPlus24h = new Date(t0.getTime() + DAY_MS);
    const win24h = computeStandaloneSyncWindow(tPlus24h);
    const res24h = await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      minHorizonAdvanceMs: DAY_MS,
      fetchImpl: syncFetch,
    });
    assert.equal(res24h.calendars[0].horizonExtended, true);
    assert.equal(lastRequestedHorizonMinIso, win0.windowMaxIso);
    assert.equal(lastRequestedHorizonMaxIso, win24h.windowMaxIso);

    const cursorAt24h = await db.getSyncCursor(calSeeded.id);
    // Authoritative incremental token retained (never overwritten with extension's token!).
    assert.equal(cursorAt24h?.syncToken, "st-after-horizon");
    assert.equal(cursorAt24h?.windowMax, win24h.windowMaxIso);

    activeEvents = await db.listActiveEvents();
    assert.equal(activeEvents.some((e) => e.googleEventId === "g-newly-entering-400d"), true);
    // Exclusive >= windowMax boundary recurring occurrence was pruned!
    assert.equal(activeEvents.some((e) => e.googleEventId === "rec_exact_boundary"), false);

    // 3. 410 Gone + failed recovery page 2 immediately withdraws stale published data so revoked info cannot linger.
    trigger410Once = true;
    failRecoveryPage2 = true;
    const failed410 = await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      fetchImpl: syncFetch,
    });
    assert.equal(failed410.status, "partial_error");
    assert.equal((await db.listActiveEvents()).length, 0);

    // Subsequent clean recovery repopulates the window.
    failRecoveryPage2 = false;
    const recovered410 = await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      fetchImpl: syncFetch,
    });
    assert.equal(recovered410.status, "synced");
    assert.equal(recovered410.calendars[0].mode, "full");
    assert.equal((await db.listActiveEvents()).length, 2);

    // 4. Page-2 mid-sync access downgrade (`calendarList` says writer, page 2 returns reader):
    // Private details from page 1 must be discarded, purged, and reloaded as reader ("(No title)").
    await db.upsertSyncCursor({
      subCalendarId: calSeeded.id,
      accountId: acctWork.id,
      syncToken: null,
    });
    page2DowngradeRole = "reader";
    const metaBeforeMidDowngrade = await db.getSyncMeta();
    const midDowngradeRes = await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      fetchImpl: syncFetch,
    });
    assert.equal(midDowngradeRes.status, "synced");
    calendarRole = "reader";
    page2DowngradeRole = null;

    const metaAfterMidDowngrade = await db.getSyncMeta();
    assert.ok(BigInt(metaAfterMidDowngrade.minValidSeq) > BigInt(metaBeforeMidDowngrade.minValidSeq));
    const downgradedPriv = (await db.listActiveEvents()).find(
      (e) => e.googleEventId === "g-base-1",
    );
    assert.equal(downgradedPriv?.title, "(No title)");
    assert.equal(downgradedPriv?.description, null);

    // 5. Role upgrade (`reader -> writer`) resets syncToken so private details re-hydrate!
    calendarRole = "writer";
    await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      fetchImpl: syncFetch,
    });
    const upgradedPriv = (await db.listActiveEvents()).find(
      (e) => e.googleEventId === "g-base-1",
    );
    assert.equal(upgradedPriv?.title, "Private Board Prep");
    assert.equal(upgradedPriv?.description, "Top secret");

    // 6. syncStartSeq concurrent-edit + concurrent-delete protection AND event-level 404 safety!
    let mutatedDuringSync = false;
    const conflictFetch = async (urlStr: string): Promise<Response> => {
      const url = new URL(urlStr);
      if (url.pathname.endsWith("/calendarList")) {
        return jsonResponse(200, {
          items: [
            {
              id: "work@example.com",
              summary: "Work Primary",
              primary: true,
              accessRole: "writer",
              timeZone: "America/Los_Angeles",
            },
          ],
        });
      }
      if (url.pathname.endsWith("/events") && url.searchParams.get("syncToken")) {
        if (!mutatedDuringSync) {
          mutatedDuringSync = true;
          // Simulate local writeback edit on g-base-1 AND local delete tombstone on g-base-2 AFTER syncStartSeq!
          const curEvents = await db.listActiveEvents();
          const e1 = curEvents.find((e) => e.googleEventId === "g-base-1")!;
          const e2 = curEvents.find((e) => e.googleEventId === "g-base-2")!;
          await db.upsertStandaloneEvent({
            ...e1,
            changeSeq: undefined,
            title: "Locally Edited Title (Newer)",
            etag: "etag-local-new",
          });
          await db.upsertStandaloneEvent({
            ...e2,
            changeSeq: undefined,
            status: "cancelled",
            deletedAt: new Date().toISOString(),
          });
        }
        // Return STALE pre-edit/pre-delete snapshots from the slow incremental response!
        return jsonResponse(200, {
          accessRole: "writer",
          items: [
            {
              id: "g-base-1",
              summary: "Stale Pre-Edit Title",
              start: { dateTime: "2026-12-25T18:00:00.000Z" },
              end: { dateTime: "2026-12-25T19:00:00.000Z" },
              etag: "etag-stale-old",
            },
            {
              id: "g-base-2",
              summary: "Stale Pre-Delete Standup",
              start: { dateTime: "2026-12-26T17:00:00.000Z" },
              end: { dateTime: "2026-12-26T17:30:00.000Z" },
              etag: "etag-base-2",
            },
          ],
          nextSyncToken: "st-post-conflict",
        });
      }
      // Direct conflict lookups: g-base-1 returns authoritative new version; g-base-2 returns 404 (deleted!).
      if (url.pathname.endsWith("/events/g-base-1")) {
        return jsonResponse(200, {
          id: "g-base-1",
          summary: "Locally Edited Title (Newer)",
          start: { dateTime: "2026-12-25T18:00:00.000Z" },
          end: { dateTime: "2026-12-25T19:00:00.000Z" },
          etag: "etag-local-new",
        });
      }
      if (url.pathname.endsWith("/events/g-base-2")) {
        return jsonResponse(404, { error: { code: 404, message: "Not Found" } });
      }
      return jsonResponse(404, {});
    };

    const conflictSyncRes = await syncStandaloneAccount(acctWork.id, {
      db,
      getAccessToken,
      now: tPlus24h,
      fetchImpl: conflictFetch,
    });
    assert.equal(conflictSyncRes.status, "synced", JSON.stringify(conflictSyncRes));
    const postConflictEvents = await db.listActiveEvents();
    // g-base-1 kept its newer edit, g-base-2 remained tombstoned (NOT resurrected!), and calendar was NOT revoked by event 404!
    assert.equal(postConflictEvents.length, 1);
    assert.equal(postConflictEvents[0].googleEventId, "g-base-1");
    assert.equal(postConflictEvents[0].title, "Locally Edited Title (Newer)");
    const calAfter404 = (await db.listCalendars()).find((c) => c.id === calSeeded.id)!;
    assert.equal(calAfter404.accessRole, "writer");

    await db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Sub-Step 2 (standaloneWriteback): SHA-256 deterministic create + Meet/custom URL + 409 unchanged vs externally-edited replay, RFC 5545 COUNT with EXDATE & >90d series, crash-safe split_recovery_journal across cold DB restarts, RSVP attendeesOmitted, and permission-filtered mirrors without fuzzy duplicate mutations", async () => {
  const dir = makeTempDir("substep2-writeback");
  const dbFilename = "standalone-writeback.db";
  try {
    // Verify RFC 5545 COUNT slot calculation with EXDATE and >90-day history directly first:
    // Daily Jan 1..5 COUNT=5 with Jan 2 EXDATE, split on Jan 4 -> 3 scheduled slots precede Jan 4 (Jan 1, 2, 3), leaving COUNT=2!
    const priorWithExdate = countScheduledRruleSlotsBefore({
      masterStart: { dateTime: "2026-01-01T17:00:00.000Z", timeZone: "UTC" },
      masterRecurrence: [
        "RRULE:FREQ=DAILY;COUNT=5",
        "EXDATE:20260102T170000Z",
      ],
      boundaryMs: Date.parse("2026-01-04T17:00:00.000Z"),
      calendarTimeZone: "UTC",
    });
    assert.equal(priorWithExdate, 3);

    // 365-day daily series starting 150 days ago: exact 150 scheduled slots precede day 151 (leaving 215, not 275!).
    const priorLongSeries = countScheduledRruleSlotsBefore({
      masterStart: { dateTime: "2026-06-01T15:00:00.000Z", timeZone: "UTC" },
      masterRecurrence: ["RRULE:FREQ=DAILY;COUNT=365"],
      boundaryMs: Date.parse("2026-06-01T15:00:00.000Z") + 150 * 86_400_000,
      calendarTimeZone: "UTC",
    });
    assert.equal(priorLongSeries, 150);

    let db = await LocalCalendarDatabase.open(NodeSqliteDriver.openInDirectory(dir, dbFilename));

    const { account: acctOwner } = await db.upsertStandaloneAccount({
      providerSub: "sub-owner",
      email: "owner@example.com",
      displayName: "Owner",
      generateId: () => "acct-owner",
    });
    const { account: acctPeer } = await db.upsertStandaloneAccount({
      providerSub: "sub-peer",
      email: "personal@example.com",
      displayName: "Peer",
      generateId: () => "acct-peer",
    });

    const calOwnerPrimary = await db.upsertStandaloneCalendar({
      id: "cal-owner-pri",
      accountId: acctOwner.id,
      googleCalendarId: "owner@example.com",
      summary: "Owner Primary",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
    });
    const calSharedOwner = await db.upsertStandaloneCalendar({
      id: "cal-shared-owner",
      accountId: acctOwner.id,
      googleCalendarId: "team-shared@group.calendar.google.com",
      summary: "Team Shared",
      primary: false,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
    });
    // Peer subscribes to the same shared Google Calendar with reader access AND has own primary calendar.
    const calSharedPeerReader = await db.upsertStandaloneCalendar({
      id: "cal-shared-peer-reader",
      accountId: acctPeer.id,
      googleCalendarId: "team-shared@group.calendar.google.com",
      summary: "Team Shared (Reader)",
      primary: false,
      accessRole: "reader",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
    });
    const calPeerPrimary = await db.upsertStandaloneCalendar({
      id: "cal-peer-pri",
      accountId: acctPeer.id,
      googleCalendarId: "personal@example.com",
      summary: "Peer Primary",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
    });

    // Remote mock Google Calendar state
    const remoteEvents = new Map<string, Record<string, unknown>>();
    const patchCalls: Array<{ calId: string; eventId: string; body: Record<string, unknown>; ifMatch: string | null }> = [];
    const deleteCalls: Array<{ calId: string; eventId: string }> = [];
    let simulateCrashAfterMasterTruncate = false;
    let simulateSplitInsert400 = false;

    const googleMockFetch = async (urlStr: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(urlStr);
      const method = (init?.method ?? "GET").toUpperCase();
      const m = /\/calendars\/([^/]+)\/events(?:\/([^/]+))?(?:\/(instances))?$/.exec(url.pathname);
      if (!m) return jsonResponse(404, {});
      const calId = decodeURIComponent(m[1]);
      const eventId = m[2] ? decodeURIComponent(m[2]) : null;
      const isInstances = m[3] === "instances";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = new Headers(init?.headers);
      const ifMatch = headers.get("if-match");

      if (method === "POST" && !eventId) {
        if (simulateSplitInsert400 && Array.isArray(body.recurrence)) {
          return jsonResponse(400, { error: { code: 400, message: "Rejected split payload" } });
        }
        const id = typeof body.id === "string" ? body.id : `gen-${remoteEvents.size + 1}`;
        const key = `${calId}::${id}`;
        if (remoteEvents.has(key)) {
          return jsonResponse(409, { error: { code: 409, message: "Requested identifier already exists" } });
        }
        const confVer = url.searchParams.get("conferenceDataVersion");
        const hasMeetReq = Boolean((body.conferenceData as { createRequest?: unknown } | undefined)?.createRequest);
        const created: Record<string, unknown> = {
          ...body,
          id,
          iCalUID: `${id}@google.com`,
          status: "confirmed",
          organizer: { email: "owner@example.com", self: true },
          etag: `"etag-${id}-v1"`,
          ...(confVer === "1" && hasMeetReq
            ? {
                conferenceData: {
                  entryPoints: [
                    { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
                  ],
                },
              }
            : {}),
        };
        remoteEvents.set(key, created);
        return jsonResponse(200, created);
      }

      if (method === "GET" && eventId && isInstances) {
        const master = remoteEvents.get(`${calId}::${eventId}`);
        if (!master) return jsonResponse(404, { error: { code: 404, message: "Not Found" } });
        // Synthesize 2 occurrences for any active recurring series inside window
        const startObj = master.start as { dateTime?: string };
        const baseMs = Date.parse(startObj?.dateTime ?? "2026-12-28T18:00:00.000Z");
        const occ1 = {
          ...master,
          id: `${eventId}_occ1`,
          recurringEventId: eventId,
          recurrence: undefined,
          start: { dateTime: new Date(baseMs).toISOString(), timeZone: "America/Los_Angeles" },
          end: { dateTime: new Date(baseMs + 1800_000).toISOString(), timeZone: "America/Los_Angeles" },
          etag: `"etag-${eventId}-occ1"`,
        };
        const occ2 = {
          ...master,
          id: `${eventId}_occ2`,
          recurringEventId: eventId,
          recurrence: undefined,
          start: { dateTime: new Date(baseMs + 86_400_000).toISOString(), timeZone: "America/Los_Angeles" },
          end: { dateTime: new Date(baseMs + 86_400_000 + 1800_000).toISOString(), timeZone: "America/Los_Angeles" },
          etag: `"etag-${eventId}-occ2"`,
        };
        return jsonResponse(200, { items: [occ1, occ2] });
      }

      if (method === "GET" && eventId) {
        const found = remoteEvents.get(`${calId}::${eventId}`);
        if (!found) return jsonResponse(404, { error: { code: 404, message: "Not Found" } });
        return jsonResponse(200, found);
      }

      if (method === "PATCH" && eventId) {
        const key = `${calId}::${eventId}`;
        const existing = remoteEvents.get(key);
        if (!existing) return jsonResponse(404, { error: { code: 404, message: "Not Found" } });
        if (ifMatch && existing.etag && ifMatch !== existing.etag) {
          return jsonResponse(412, { error: { code: 412, message: "Precondition Failed" } });
        }
        patchCalls.push({ calId, eventId, body, ifMatch });

        let mergedAttendees = body.attendees ?? existing.attendees;
        if (body.attendeesOmitted === true && Array.isArray(body.attendees) && Array.isArray(existing.attendees)) {
          const patchAtt = body.attendees[0] as { email?: string; responseStatus?: string };
          mergedAttendees = (existing.attendees as Array<Record<string, unknown>>).map((a) =>
            String(a.email).toLowerCase() === String(patchAtt.email).toLowerCase()
              ? { ...a, responseStatus: patchAtt.responseStatus }
              : a,
          );
        }

        const nextEtag = `"etag-${eventId}-v${patchCalls.length + 1}"`;
        const updated: Record<string, unknown> = {
          ...existing,
          ...body,
          attendees: mergedAttendees,
          etag: nextEtag,
        };
        remoteEvents.set(key, updated);
        if (simulateCrashAfterMasterTruncate && Array.isArray(body.recurrence)) {
          throw new Error("Simulated abrupt connection loss right after Google truncated master");
        }
        return jsonResponse(200, updated);
      }

      if (method === "DELETE" && eventId) {
        deleteCalls.push({ calId, eventId });
        remoteEvents.delete(`${calId}::${eventId}`);
        return new Response(null, { status: 204 });
      }

      return jsonResponse(404, {});
    };

    const getCtx = () => ({
      db,
      getAccessToken: async () => "tok-write",
      fetchImpl: googleMockFetch,
      now: new Date("2026-12-24T18:00:00.000Z"),
    });

    // 1. createStandaloneEvent: deterministic SHA-256 hex ID, Meet link, custom video URL, and 409 replays!
    const expectedDetId = deriveDeterministicGoogleEventId(
      `${acctOwner.id}:${calOwnerPrimary.googleCalendarId}`,
      "idem-create-1",
    );
    assert.match(expectedDetId, /^[0-9a-f]{32}$/);

    const createdMeet = await createStandaloneEvent(
      getCtx(),
      {
        accountId: acctOwner.id,
        subCalendarId: calOwnerPrimary.id,
        title: "Design Sync",
        startIso: "2026-12-25T18:00:00.000Z",
        endIso: "2026-12-25T18:45:00.000Z",
        videoCallMode: "google_meet",
      },
      { idempotencyKey: "idem-create-1" },
    );
    assert.equal(createdMeet.replayed, false);
    assert.equal(createdMeet.event.googleEventId, expectedDetId);
    assert.equal(createdMeet.event.conferenceUrl, "https://meet.google.com/abc-defg-hij");

    // External Google edit occurs after creation:
    const remoteKey = `${calOwnerPrimary.googleCalendarId}::${expectedDetId}`;
    remoteEvents.set(remoteKey, {
      ...remoteEvents.get(remoteKey)!,
      summary: "Design Sync (Edited in Google UI)",
      etag: '"etag-ext-edit"',
    });

    // 1a. Unchanged 409 replay returns existing event read-only (preserving external Google edit!).
    const unchangedReplay = await createStandaloneEvent(
      getCtx(),
      {
        accountId: acctOwner.id,
        subCalendarId: calOwnerPrimary.id,
        title: "Design Sync",
        startIso: "2026-12-25T18:00:00.000Z",
        endIso: "2026-12-25T18:45:00.000Z",
        videoCallMode: "google_meet",
      },
      { idempotencyKey: "idem-create-1" },
    );
    assert.equal(unchangedReplay.replayed, true);
    assert.equal(unchangedReplay.event.title, "Design Sync (Edited in Google UI)");

    // 1b. Revised draft retry with same idempotencyKey refuses to overwrite the external Google edit!
    await assert.rejects(
      async () => {
        await createStandaloneEvent(
          getCtx(),
          {
            accountId: acctOwner.id,
            subCalendarId: calOwnerPrimary.id,
            title: "Revised Local Draft Title",
            startIso: "2026-12-25T18:00:00.000Z",
            endIso: "2026-12-25T18:45:00.000Z",
            videoCallMode: "google_meet",
          },
          { idempotencyKey: "idem-create-1" },
        );
      },
      (err: unknown) => err instanceof WritebackError && err.status === 409 && err.code === "ETAG_CONFLICT",
    );

    // 1c. Custom video URL stored in extendedProperties.shared.davecalConferenceUrl + shared-calendar mirror!
    const createdCustomOnShared = await createStandaloneEvent(
      getCtx(),
      {
        accountId: acctOwner.id,
        subCalendarId: calSharedOwner.id,
        title: "Architecture Workshop",
        startIso: "2026-12-26T20:00:00.000Z",
        endIso: "2026-12-26T21:00:00.000Z",
        videoCallMode: "custom_url",
        customConferenceUrl: "https://zoom.us/j/9988776655",
      },
      { idempotencyKey: "idem-custom-shared" },
    );
    assert.equal(createdCustomOnShared.event.conferenceUrl, "https://zoom.us/j/9988776655");
    assert.equal(createdCustomOnShared.mirroredEvents.length, 1);
    assert.equal(createdCustomOnShared.mirroredEvents[0].accountId, acctPeer.id);

    // 2. Permission-filtered shared-calendar & organizer iCalUID mirrors + ZERO fuzzy duplicate mutations!
    // Mark shared event private on Google and update it -> Peer's `reader` mirror must redact to "(No title)"!
    const sharedRemoteKey = `${calSharedOwner.googleCalendarId}::${createdCustomOnShared.event.googleEventId}`;
    remoteEvents.set(sharedRemoteKey, {
      ...remoteEvents.get(sharedRemoteKey)!,
      visibility: "private",
    });
    const privUpdated = await updateStandaloneEvent(getCtx(), createdCustomOnShared.event.id, {
      title: "Confidential Acquisition Sync",
    });
    const peerMirrorAfterPriv = privUpdated.updatedEvents.find((e) => e.accountId === acctPeer.id)!;
    assert.equal(peerMirrorAfterPriv.title, "(No title)");
    assert.equal(peerMirrorAfterPriv.conferenceUrl, null);

    // Two UNRELATED appointments both titled "Lunch" at the exact same time with distinct iCalUIDs:
    remoteEvents.set(`${calSharedOwner.googleCalendarId}::g-lunch-a`, {
      id: "g-lunch-a",
      iCalUID: "lunch-a@example.com",
      summary: "Lunch",
      organizer: { email: "owner@example.com" },
      start: { dateTime: "2026-12-27T20:00:00.000Z" },
      end: { dateTime: "2026-12-27T20:30:00.000Z" },
      etag: '"etag-la"',
    });
    remoteEvents.set(`${calPeerPrimary.googleCalendarId}::g-lunch-b`, {
      id: "g-lunch-b",
      iCalUID: "lunch-b@example.com",
      summary: "Lunch",
      organizer: { email: "personal@example.com" },
      start: { dateTime: "2026-12-27T20:00:00.000Z" },
      end: { dateTime: "2026-12-27T20:30:00.000Z" },
      etag: '"etag-lb"',
    });
    const lunchA = await db.upsertStandaloneEvent({
      id: "ev-lunch-a",
      accountId: acctOwner.id,
      subCalendarId: calSharedOwner.id,
      googleEventId: "g-lunch-a",
      iCalUid: "lunch-a@example.com",
      status: "confirmed",
      title: "Lunch",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-27T20:00:00.000Z",
      endIso: "2026-12-27T20:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "owner@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: '"etag-la"',
      deletedAt: null,
    });
    const lunchB = await db.upsertStandaloneEvent({
      id: "ev-lunch-b",
      accountId: acctPeer.id,
      subCalendarId: calPeerPrimary.id,
      googleEventId: "g-lunch-b",
      iCalUid: "lunch-b@example.com",
      status: "confirmed",
      title: "Lunch",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-27T20:00:00.000Z",
      endIso: "2026-12-27T20:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "personal@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: '"etag-lb"',
      deletedAt: null,
    });

    deleteCalls.length = 0;
    await deleteStandaloneEvent(getCtx(), lunchA.id);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].eventId, "g-lunch-b" === deleteCalls[0].eventId ? "WRONG" : "g-lunch-a");
    assert.equal(
      (await db.listActiveEvents()).some((e) => e.id === lunchB.id),
      true,
      "Unrelated same-title appointment on another account must NEVER be deleted!",
    );

    // 3. RSVP uses attendeesOmitted: true and preserves concurrently added guests on Google!
    remoteEvents.set(`${calPeerPrimary.googleCalendarId}::g-invite-1`, {
      id: "g-invite-1",
      iCalUID: "invite-1@example.com",
      summary: "Cross-Team Demo",
      organizer: { email: "owner@example.com" },
      attendees: [
        { email: "owner@example.com", organizer: true, responseStatus: "accepted" },
        { email: "personal@example.com", self: true, responseStatus: "needsAction" },
        { email: "concurrent-new-guest@example.com", responseStatus: "accepted" },
      ],
      start: { dateTime: "2026-12-27T22:00:00.000Z" },
      end: { dateTime: "2026-12-27T22:30:00.000Z" },
      etag: '"etag-inv-1"',
    });
    const peerInvite = await db.upsertStandaloneEvent({
      id: "ev-peer-inv",
      accountId: acctPeer.id,
      subCalendarId: calPeerPrimary.id,
      googleEventId: "g-invite-1",
      iCalUid: "invite-1@example.com",
      status: "confirmed",
      title: "Cross-Team Demo",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-27T22:00:00.000Z",
      endIso: "2026-12-27T22:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "owner@example.com",
      selfResponseStatus: "needsAction",
      attendees: [
        { email: "owner@example.com", organizer: true, responseStatus: "accepted" },
        { email: "personal@example.com", self: true, responseStatus: "needsAction" },
      ],
      recurringEventId: null,
      etag: '"etag-inv-1"',
      deletedAt: null,
    });

    patchCalls.length = 0;
    const rsvped = await rsvpStandaloneEvent(getCtx(), peerInvite.id, {
      accountId: acctPeer.id,
      responseStatus: "accepted",
    });
    assert.equal(rsvped.event.selfResponseStatus, "accepted");
    assert.equal(patchCalls[0].body.attendeesOmitted, true);
    assert.equal((patchCalls[0].body.attendees as unknown[]).length, 1);
    assert.equal(rsvped.event.attendees.length, 3);

    // 4. Crash-safe split_recovery_journal across cold SQLite DB restarts!
    const seedRecurringSeries = async (masterId: string) => {
      remoteEvents.set(`${calOwnerPrimary.googleCalendarId}::${masterId}`, {
        id: masterId,
        iCalUID: `${masterId}@google.com`,
        summary: "Weekly Engineering Sync",
        recurrence: ["RRULE:FREQ=DAILY;COUNT=5"],
        start: { dateTime: "2026-12-25T18:00:00.000Z", timeZone: "America/Los_Angeles" },
        end: { dateTime: "2026-12-25T18:30:00.000Z", timeZone: "America/Los_Angeles" },
        etag: `"etag-${masterId}-orig"`,
      });
      const occId = `${masterId}_20261228T180000Z`;
      remoteEvents.set(`${calOwnerPrimary.googleCalendarId}::${occId}`, {
        id: occId,
        iCalUID: `${masterId}@google.com`,
        recurringEventId: masterId,
        summary: "Weekly Engineering Sync",
        originalStartTime: { dateTime: "2026-12-28T18:00:00.000Z", timeZone: "America/Los_Angeles" },
        start: { dateTime: "2026-12-28T18:00:00.000Z", timeZone: "America/Los_Angeles" },
        end: { dateTime: "2026-12-28T18:30:00.000Z", timeZone: "America/Los_Angeles" },
        etag: `"etag-${occId}"`,
      });
      return db.upsertStandaloneEvent({
        id: `local-${occId}`,
        accountId: acctOwner.id,
        subCalendarId: calOwnerPrimary.id,
        googleEventId: occId,
        iCalUid: `${masterId}@google.com`,
        status: "confirmed",
        title: "Weekly Engineering Sync",
        description: null,
        location: null,
        htmlLink: null,
        conferenceUrl: null,
        startIso: "2026-12-28T18:00:00.000Z",
        endIso: "2026-12-28T18:30:00.000Z",
        isAllDay: false,
        timeZone: "America/Los_Angeles",
        organizerEmail: "owner@example.com",
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: masterId,
        etag: `"etag-${occId}"`,
        deletedAt: null,
      });
    };

    // 4a. Crash in `master_truncating` (right after Google truncated master, BEFORE saving truncatedMasterEtag!)
    // -> Close DB, reopen from disk, run recoverPendingSplitJournals -> restores original master RRULE cleanly!
    const occCrashA = await seedRecurringSeries("series-crash-a");
    simulateCrashAfterMasterTruncate = true;
    await assert.rejects(() =>
      updateStandaloneEvent(getCtx(), occCrashA.id, {
        title: "Renamed Future Sync",
        scope: "following",
      }),
    );
    simulateCrashAfterMasterTruncate = false;

    const remoteMasterDuringCrash = remoteEvents.get(
      `${calOwnerPrimary.googleCalendarId}::series-crash-a`,
    )!;
    assert.match(String((remoteMasterDuringCrash.recurrence as string[])[0]), /UNTIL=/);

    // Simulate full app process kill & restart on disk!
    await db.close();
    db = await LocalCalendarDatabase.open(NodeSqliteDriver.openInDirectory(dir, dbFilename));
    const journalsOnDisk = await db.listSplitRecoveryEntries(acctOwner.id);
    assert.equal(journalsOnDisk.length, 1);
    assert.equal(journalsOnDisk[0].state, "master_truncating");
    assert.equal(journalsOnDisk[0].splitPayload.truncatedMasterEtag, null);

    const recoveredSummariesA = await recoverPendingSplitJournals(getCtx(), acctOwner.id);
    assert.equal(recoveredSummariesA[0].outcome, "restored_master");
    assert.equal((await db.listSplitRecoveryEntries(acctOwner.id)).length, 0);
    const restoredRemoteMasterA = remoteEvents.get(
      `${calOwnerPrimary.googleCalendarId}::series-crash-a`,
    )!;
    assert.deepEqual(restoredRemoteMasterA.recurrence, ["RRULE:FREQ=DAILY;COUNT=5"]);

    // 4b. Crash after truncation + EXTERNAL edit on master before restart -> refuses to overwrite external edit!
    const occCrashExt = await seedRecurringSeries("series-crash-ext");
    simulateCrashAfterMasterTruncate = true;
    await assert.rejects(() =>
      updateStandaloneEvent(getCtx(), occCrashExt.id, {
        title: "Attempted Split",
        scope: "following",
      }),
    );
    simulateCrashAfterMasterTruncate = false;

    // External collaborator modifies master title & ETag on Google while app is dead:
    const extKey = `${calOwnerPrimary.googleCalendarId}::series-crash-ext`;
    remoteEvents.set(extKey, {
      ...remoteEvents.get(extKey)!,
      summary: "Externally Renamed By Collaborator",
      etag: '"etag-external-collaborator"',
    });

    await db.close();
    db = await LocalCalendarDatabase.open(NodeSqliteDriver.openInDirectory(dir, dbFilename));
    const extOutcome = await recoverPendingSplitJournals(getCtx(), acctOwner.id);
    assert.equal(extOutcome[0].outcome, "conflict");
    assert.equal(
      remoteEvents.get(extKey)!.summary,
      "Externally Renamed By Collaborator",
    );
    // Subsequent interactive edit on that conflicted series fails closed without deadlocking!
    await assert.rejects(
      () => updateStandaloneEvent(getCtx(), occCrashExt.id, { title: "Blocked Edit" }),
      (err: unknown) =>
        err instanceof WritebackError && err.code === "SPLIT_RECOVERY_PENDING",
    );
    // Clean conflict entry before next sub-case
    for (const j of await db.listSplitRecoveryEntries()) {
      await db.deleteSplitRecoveryEntry(j.splitKey);
    }

    // 4c. Crash AFTER tail series was inserted on Google, BEFORE local SQLite updated -> completes forward on restart!
    const occCrashForward = await seedRecurringSeries("series-forward");
    const forwardSplitKey = `${acctOwner.id}:${calOwnerPrimary.id}:series-forward:${occCrashForward.googleEventId}:update:manual-fwd`;
    const forwardSplitId = deriveDeterministicGoogleEventId(
      `${acctOwner.id}:${calOwnerPrimary.googleCalendarId}:series-forward:split`,
      forwardSplitKey,
    );
    remoteEvents.set(`${calOwnerPrimary.googleCalendarId}::${forwardSplitId}`, {
      id: forwardSplitId,
      iCalUID: `${forwardSplitId}@google.com`,
      summary: "Completed Forward Split Series",
      recurrence: ["RRULE:FREQ=DAILY;COUNT=2"],
      extendedProperties: {
        private: { davecalSplitHash: sha256Hex(forwardSplitKey).slice(0, 32) },
      },
      start: { dateTime: "2026-12-28T19:00:00.000Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-28T19:30:00.000Z", timeZone: "America/Los_Angeles" },
      etag: '"etag-fwd-split"',
    });
    await db.upsertSplitRecoveryEntry({
      splitKey: forwardSplitKey,
      opKind: "update_following",
      accountId: acctOwner.id,
      subCalendarId: calOwnerPrimary.id,
      masterGoogleEventId: "series-forward",
      targetInstanceGoogleEventId: occCrashForward.googleEventId,
      deterministicSplitGoogleEventId: forwardSplitId,
      originalMasterRecurrence: ["RRULE:FREQ=DAILY;COUNT=5"],
      splitPayload: {
        opKind: "update_following",
        googleCalendarId: calOwnerPrimary.googleCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        originalStartBoundaryMs: Date.parse("2026-12-28T18:00:00.000Z"),
        truncatedMasterRecurrence: ["RRULE:FREQ=DAILY;UNTIL=20261228T175959Z"],
      },
      state: "master_truncated",
    });

    // Also verify mismatched splitKey reuse is rejected!
    await assert.rejects(
      () =>
        db.upsertSplitRecoveryEntry({
          splitKey: forwardSplitKey,
          accountId: acctOwner.id,
          subCalendarId: calOwnerPrimary.id,
          masterGoogleEventId: "different-master",
          targetInstanceGoogleEventId: "g-other",
          deterministicSplitGoogleEventId: "split-other",
          originalMasterRecurrence: ["RRULE:FREQ=DAILY"],
          splitPayload: {},
          state: "split_inserted",
        }),
      (err: unknown) => err instanceof WritebackError && err.code === "INVALID_SPLIT_KEY_REUSE",
    );

    await db.close();
    db = await LocalCalendarDatabase.open(NodeSqliteDriver.openInDirectory(dir, dbFilename));
    const fwdRecovered = await recoverPendingSplitJournals(getCtx(), acctOwner.id);
    assert.equal(fwdRecovered[0].outcome, "completed_forward");
    assert.equal((await db.listSplitRecoveryEntries()).length, 0);
    const liveAfterFwd = await db.listActiveEvents();
    assert.equal(
      liveAfterFwd.filter((e) => e.recurringEventId === forwardSplitId).length,
      2,
    );
    assert.equal(
      liveAfterFwd.some((e) => e.id === occCrashForward.id),
      false,
    );

    // 4d. Definitive 400 rejection on split insert restores master immediately with masterRestored: true!
    const occReject = await seedRecurringSeries("series-reject-400");
    simulateSplitInsert400 = true;
    await assert.rejects(
      () =>
        updateStandaloneEvent(getCtx(), occReject.id, {
          title: "Will Fail Insert",
          scope: "following",
        }),
      (err: unknown) =>
        err instanceof WritebackError &&
        err.code === "SPLIT_INSERT_FAILED" &&
        err.masterRestored === true,
    );
    simulateSplitInsert400 = false;
    assert.deepEqual(
      remoteEvents.get(`${calOwnerPrimary.googleCalendarId}::series-reject-400`)!.recurrence,
      ["RRULE:FREQ=DAILY;COUNT=5"],
    );

    await db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Sub-Step 3 (cloudRepository + MobileCalendarStore): 401 vs 403/partial_error, 64-bit cursors > 2^53, monotonic row & tombstone guards against delayed deltas/bootstraps, individual-op optimistic rollback, disabled solo guard, and America/Santiago skipped-midnight rollover", async () => {
  const dir = makeTempDir("substep3-cloud-store");
  try {
    const secureStore = new InMemorySecureStore();
    const vault = new KeychainVault(secureStore);
    const openDriver = createNodeSqliteOpener(dir);

    const HIGH_CURSOR_10 = "9007199254740993";
    const HIGH_CURSOR_11 = "9007199254740994";
    const HIGH_CURSOR_12 = "9007199254740995";
    const HIGH_CURSOR_15 = "9007199254740998";

    const cloudAccountA: AccountRecord = {
      id: "c-acct-a",
      provider: "google",
      email: "work@example.com",
      displayName: "Work",
      shortLabel: "WRK",
      colorHex: "#2563EB",
      enabled: true,
      lastSyncedAt: "2026-12-24T18:00:00.000Z",
      syncError: null,
      changeSeq: HIGH_CURSOR_10,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-12-24T18:00:00.000Z",
    };
    const cloudAccountB: AccountRecord = {
      id: "c-acct-b",
      provider: "google",
      email: "personal@example.com",
      displayName: "Personal",
      shortLabel: "PRS",
      colorHex: "#059669",
      enabled: false, // Disabled account for solo-write guard check!
      lastSyncedAt: "2026-12-24T18:00:00.000Z",
      syncError: null,
      changeSeq: HIGH_CURSOR_10,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-12-24T18:00:00.000Z",
    };
    const cloudCalA: SubCalendarRecord = {
      id: "c-cal-a",
      accountId: cloudAccountA.id,
      googleCalendarId: "work@example.com",
      summary: "Work",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Santiago",
      changeSeq: HIGH_CURSOR_10,
      updatedAt: "2026-12-24T18:00:00.000Z",
    };
    const cloudCalB: SubCalendarRecord = {
      id: "c-cal-b",
      accountId: cloudAccountB.id,
      googleCalendarId: "personal@example.com",
      summary: "Personal",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Santiago",
      changeSeq: HIGH_CURSOR_10,
      updatedAt: "2026-12-24T18:00:00.000Z",
    };
    const baseCloudEvent: CalendarEventRecord = {
      id: "c-ev-1",
      accountId: cloudAccountA.id,
      subCalendarId: cloudCalA.id,
      googleEventId: "g-c-1",
      iCalUid: "cloud-1@example.com",
      status: "confirmed",
      title: "Initial Cloud Title (v10)",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-09-05T19:00:00.000Z",
      endIso: "2026-09-05T19:45:00.000Z",
      isAllDay: false,
      timeZone: "America/Santiago",
      organizerEmail: "owner@example.com",
      selfResponseStatus: "needsAction",
      attendees: [
        { email: "owner@example.com", organizer: true, responseStatus: "accepted" },
        { email: "work@example.com", self: true, responseStatus: "needsAction" },
      ],
      recurringEventId: null,
      etag: "etag-v10",
      deletedAt: null,
      changeSeq: HIGH_CURSOR_10,
      updatedAt: "2026-09-05T18:00:00.000Z",
    };

    let nextBootstrapPayload: BootstrapResponse = {
      accounts: [cloudAccountA, cloudAccountB],
      calendars: [cloudCalA, cloudCalB],
      events: [baseCloudEvent],
      cursor: HIGH_CURSOR_10,
      serverTimeIso: "2026-09-05T18:00:00.000Z",
    };
    let nextDeltaPayload: DeltasResponse = {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: HIGH_CURSOR_10,
      resetRequired: false,
      serverTimeIso: "2026-09-05T18:00:00.000Z",
    };
    let return403OnPatch = false;
    let return401All = false;
    let holdCreateGate: Promise<void> | null = null;
    const seenHeaders: Array<{ path: string; disableFuzzy: string | null }> = [];

    const cloudFetch = async (urlStr: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(urlStr);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        path: url.pathname,
        disableFuzzy: headers.get("x-davecal-disable-fuzzy-duplicates"),
      });

      if (return401All) {
        return jsonResponse(401, { error: "Invalid authorization token" });
      }
      if (url.pathname === "/api/bootstrap") {
        return jsonResponse(200, nextBootstrapPayload);
      }
      if (url.pathname === "/api/deltas") {
        return jsonResponse(200, nextDeltaPayload);
      }
      if (url.pathname === "/api/sync" && method === "POST") {
        // Per-account Google failure returns HTTP 200 with partial_error, NOT 401!
        return jsonResponse(200, {
          ok: false,
          results: [
            { accountId: cloudAccountA.id, status: "synced" },
            {
              accountId: cloudAccountB.id,
              status: "partial_error",
              error: "Google refresh token expired (invalid_grant)",
            },
          ],
          syncedAt: "2026-09-05T18:02:00.000Z",
        });
      }
      if (url.pathname === "/api/events" && method === "POST") {
        if (holdCreateGate) {
          await holdCreateGate;
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          title: string;
          startIso: string;
          endIso: string;
          accountId: string;
          subCalendarId: string;
        };
        const created: CalendarEventRecord = {
          ...baseCloudEvent,
          id: "c-ev-created",
          googleEventId: "g-c-created",
          accountId: body.accountId,
          subCalendarId: body.subCalendarId,
          title: body.title,
          startIso: body.startIso,
          endIso: body.endIso,
          changeSeq: HIGH_CURSOR_12,
        };
        return jsonResponse(201, { event: created, replayed: false });
      }
      if (url.pathname === `/api/events/${baseCloudEvent.id}` && method === "PATCH") {
        if (return403OnPatch) {
          return jsonResponse(403, {
            error: "Calendar access role 'reader' does not allow modifications",
            code: "CALENDAR_READ_ONLY",
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          title?: string;
          startIso?: string;
          endIso?: string;
        };
        const updated: CalendarEventRecord = {
          ...baseCloudEvent,
          title: body.title ?? baseCloudEvent.title,
          startIso: body.startIso ?? baseCloudEvent.startIso,
          endIso: body.endIso ?? baseCloudEvent.endIso,
          etag: "etag-v12",
          changeSeq: HIGH_CURSOR_12,
        };
        return jsonResponse(200, { event: updated, updatedEvents: [updated] });
      }
      if (url.pathname === `/api/events/${baseCloudEvent.id}/rsvp` && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { responseStatus: "accepted" | "declined" | "tentative" };
        const updated: CalendarEventRecord = {
          ...baseCloudEvent,
          title: "Confirmed Move Title (v12)",
          selfResponseStatus: body.responseStatus,
          changeSeq: HIGH_CURSOR_15,
        };
        return jsonResponse(200, { event: updated });
      }
      if (url.pathname.startsWith("/api/events/") && method === "DELETE") {
        return jsonResponse(200, {
          deletedEventIds: ["c-ev-never-cached"],
          changeSeq: HIGH_CURSOR_15,
        });
      }
      return jsonResponse(404, {});
    };

    const controller = new ConnectionController({
      openDriver,
      vault,
      fetchImpl: cloudFetch,
    });
    await controller.initialize();
    await controller.switchToCloud({
      rawUrl: "https://calendar.example.com",
      rawOwnerSecret: TEST_OWNER_SECRET,
    });

    // Set clock to 2026-09-05 23:59:50 in America/Santiago (10 seconds before Sept 6, 2026 DST skipped midnight!)
    // At 2026-09-06 00:00 local in Santiago, clocks jump directly from 23:59:59 (-04) to 01:00:00 (-03) at 04:00:00.000Z!
    let fakeNowMs = Date.parse("2026-09-06T03:59:50.000Z"); // 2026-09-05 23:59:50 in Santiago!
    let activeTimeZone = "America/Santiago";
    const timers = new FakeTimerHarness();
    let appStateListener: ((state: string) => void) | null = null;
    const fakeAppState: CloudAppStateAdapter = {
      addEventListener(_type, listener) {
        appStateListener = listener;
        return {
          remove() {
            appStateListener = null;
          },
        };
      },
    };

    const store = new MobileCalendarStore({
      controller,
      appStateAdapter: fakeAppState,
      timerAdapter: timers,
      nowMs: () => fakeNowMs,
      resolveTimeZone: () => activeTimeZone,
      autoSyncOnReady: false,
    });
    await store.start();

    assert.equal(store.getSnapshot().todayKey, "2026-09-05");
    assert.equal(store.getSnapshot().anchorDateKey, "2026-09-05");
    assert.equal(store.getSnapshot().mergedEvents.length, 1);

    // 1. Disabled solo account must NOT be selected as defaultWriteAccountId or writable target!
    store.setSoloAccountId(cloudAccountB.id);
    assert.equal(store.getSnapshot().soloAccountId, cloudAccountB.id);
    assert.equal(store.getSnapshot().defaultWriteAccountId, cloudAccountA.id);
    store.setSoloAccountId(null);

    // 2. HTTP 403 CALENDAR_READ_ONLY rolls back ONLY that failed optimistic edit and NEVER wipes the Cloud cache!
    return403OnPatch = true;
    await assert.rejects(
      () => store.updateEvent(baseCloudEvent.id, { title: "Should Roll Back" }),
      (err: unknown) => err instanceof WritebackError && err.status === 403 && err.code === "CALENDAR_READ_ONLY",
    );
    return403OnPatch = false;
    assert.equal(store.getSnapshot().connection.invalidatedReason, null);
    assert.equal(store.getSnapshot().events.length, 1);
    assert.equal(store.getSnapshot().events[0].title, "Initial Cloud Title (v10)");

    // 3. Confirmed mutation at seq 12 resists overwrite by a delayed delta at cursor 11 AND delayed bootstrap at cursor 11!
    nextDeltaPayload = {
      accounts: [],
      calendars: [],
      events: [
        {
          ...baseCloudEvent,
          title: "Stale Delta Title (v11)",
          changeSeq: HIGH_CURSOR_11,
        },
      ],
      deletedEventIds: [],
      cursor: HIGH_CURSOR_11,
      resetRequired: false,
      serverTimeIso: "2026-09-05T18:01:00.000Z",
    };

    await store.updateEvent(baseCloudEvent.id, { title: "Confirmed Move Title (v12)" });
    // Wait for background delta catchup to run against nextDeltaPayload (cursor 11)
    await store.syncNow({ triggerProviderSync: false });

    assert.equal(
      seenHeaders.some(
        (h) => h.path === `/api/events/${baseCloudEvent.id}` && h.disableFuzzy === "1",
      ),
      true,
    );
    assert.equal(store.getSnapshot().events[0].title, "Confirmed Move Title (v12)");
    assert.equal(store.getSnapshot().events[0].changeSeq, HIGH_CURSOR_12);

    // Delayed non-reset bootstrap at cursor 11 also preserves the seq-12 confirmed row!
    nextBootstrapPayload = {
      ...nextBootstrapPayload,
      events: [{ ...baseCloudEvent, title: "Stale Bootstrap Title (v11)", changeSeq: HIGH_CURSOR_11 }],
      cursor: HIGH_CURSOR_11,
    };
    await controller.syncActiveCloudConnection({ forceBootstrap: true });
    assert.equal(store.getSnapshot().events[0].title, "Confirmed Move Title (v12)");

    // 4. Never-cached deleted event ID (`deleted_event_seqs` at seq 15) resists resurrection by older confirmation (seq 12)!
    const cloudRepo = new CloudCalendarRepository({ controller, fetchImpl: cloudFetch });
    await cloudRepo.deleteEvent("c-ev-never-cached");
    const activeScope = controller.getActiveScope()!;
    await activeScope.db.applyCloudConfirmedChanges({
      upsertEvents: [
        {
          ...baseCloudEvent,
          id: "c-ev-never-cached",
          googleEventId: "g-never-cached",
          title: "Ghost From Older Confirmation",
          changeSeq: HIGH_CURSOR_12,
        },
      ],
    });
    await controller.refreshActiveSnapshot();
    assert.equal(
      store.getSnapshot().events.some((e) => e.id === "c-ev-never-cached"),
      false,
    );

    // 5. Per-account Google syncError via POST /api/sync (200 partial_error) surfaces account banner without wiping cache!
    nextDeltaPayload = {
      accounts: [
        {
          ...cloudAccountB,
          syncError: "Google refresh token expired (invalid_grant)",
          changeSeq: HIGH_CURSOR_15,
        },
      ],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: HIGH_CURSOR_15,
      resetRequired: false,
      serverTimeIso: "2026-09-05T18:03:00.000Z",
    };
    await store.syncNow({ triggerProviderSync: true });
    assert.equal(store.getSnapshot().connection.invalidatedReason, null);
    assert.match(store.getSnapshot().connection.recoveryBannerMessage ?? "", /invalid_grant/);
    assert.equal(store.getSnapshot().events.length, 1);

    // 6. Verified create, +30m move, and RSVP through unified store!
    const createdViaStore = await store.createEvent({
      accountId: cloudAccountA.id,
      title: "New Mobile Event",
      startIso: "2026-09-06T15:00:00.000Z",
      endIso: "2026-09-06T15:30:00.000Z",
    });
    assert.equal(createdViaStore.title, "New Mobile Event");

    const moved = await store.moveTimedEventByMinutes( store.getSnapshot().mergedEvents[0], 30);
    assert.equal(moved?.startIso, "2026-09-05T19:30:00.000Z");
    assert.equal(moved?.endIso, "2026-09-05T20:15:00.000Z");

    const rsvped = await store.rsvpEvent(store.getSnapshot().mergedEvents[0], "accepted");
    assert.equal(rsvped.selfResponseStatus, "accepted");

    // 7. America/Santiago Sept 6, 2026 skipped-midnight rollover (`zonedDayStartMs` = 04:00:00Z, NOT 03:00:00Z!)
    const scheduledTimeouts = Array.from(timers.timeouts.values());
    assert.ok(scheduledTimeouts.length >= 1);
    // At 03:59:50Z, exact delay to 04:00:00Z (+50ms buffer) is 10_050ms!
    assert.equal(scheduledTimeouts[0].delayMs, 10_050);

    fakeNowMs = Date.parse("2026-09-06T04:00:01.000Z");
    timers.fireNextTimeout();
    assert.equal(store.getSnapshot().todayKey, "2026-09-06");
    assert.equal(store.getSnapshot().anchorDateKey, "2026-09-06");

    // AppState foreground transition refreshes device timezone & triggers delta pull!
    activeTimeZone = "America/Los_Angeles";
    assert.ok(appStateListener !== null);
    (appStateListener as (state: string) => void)("active");
    assert.equal(store.getSnapshot().timeZone, "America/Los_Angeles");

    // 8. Cloud resetRequired (or server cursor regression) wipes stale snapshot and atomically installs lower-cursor bootstrap!
    nextDeltaPayload = {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "4",
      resetRequired: true,
      serverTimeIso: "2026-09-06T05:00:00.000Z",
    };
    nextBootstrapPayload = {
      accounts: [{ ...cloudAccountA, changeSeq: "4" }],
      calendars: [{ ...cloudCalA, changeSeq: "4" }],
      events: [{ ...baseCloudEvent, title: "Post-Reset Server Event", changeSeq: "4" }],
      cursor: "4",
      serverTimeIso: "2026-09-06T05:00:01.000Z",
    };
    await store.syncNow({ triggerProviderSync: false });
    assert.equal(store.getSnapshot().connection.cloudCursor, "4");
    assert.equal(store.getSnapshot().events.length, 1);
    assert.equal(store.getSnapshot().events[0].title, "Post-Reset Server Event");

    // 9. In-flight optimistic create + HTTP 401 Owner Secret revocation wipes snapshot AND clears optimistic pendingOps,
    // and if the in-flight create resolves late after the 401 wipe, it CANNOT repopulate the revoked cache!
    let releaseLateCreate!: () => void;
    holdCreateGate = new Promise<void>((resolve) => {
      releaseLateCreate = resolve;
    });

    const lateCreatePromise = store.createEvent({
      accountId: cloudAccountA.id,
      title: "Optimistic Pre-401 Event",
      startIso: "2026-09-07T15:00:00.000Z",
      endIso: "2026-09-07T16:00:00.000Z",
    });
    assert.equal(store.getSnapshot().pendingMutationCount, 1);
    assert.equal(
      store.getSnapshot().events.some((e) => e.title === "Optimistic Pre-401 Event"),
      true,
    );

    // Owner Secret is revoked -> sync gets 401 -> immediately wipes cache AND clears optimistic overlay!
    return401All = true;
    await assert.rejects(
      () => cloudRepo.listAccounts(),
      (err: unknown) => err instanceof CloudAuthRejectedError && err.status === 401,
    );
    assert.equal(store.getSnapshot().connection.invalidatedReason, "auth_rejected");
    assert.equal(store.getSnapshot().pendingMutationCount, 0);
    assert.equal(store.getSnapshot().events.length, 0);

    // Late pre-401 create finishes with 201 after 401 wipe -> must NOT repopulate SQLite!
    return401All = false;
    holdCreateGate = null;
    releaseLateCreate();
    await lateCreatePromise.catch(() => {});
    await controller.refreshActiveSnapshot();
    assert.equal(store.getSnapshot().events.length, 0);
    assert.equal(store.getSnapshot().connection.invalidatedReason, "auth_rejected");

    store.stop();
    await controller.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Recurrence RFC 5545 edge cases, EXDATE shifting, Quick Create NLP fidelity, and concurrent sync/reset guards", async () => {
  // 1. All four RFC 5545 COUNT counting edge cases + EXDATE shifting on following time move
  assert.equal(
    countScheduledRruleSlotsBefore({
      masterStart: { dateTime: "2026-12-31T17:00:00Z", timeZone: "UTC" },
      masterRecurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=31;BYDAY=MO,TU,WE,TH,FR;COUNT=5"],
      boundaryMs: Date.parse("2027-03-31T17:00:00Z"),
      calendarTimeZone: "UTC",
    }),
    1,
  );
  assert.equal(
    countScheduledRruleSlotsBefore({
      masterStart: { dateTime: "2026-01-31T17:00:00Z", timeZone: "UTC" },
      masterRecurrence: ["RRULE:FREQ=DAILY;BYMONTHDAY=-1;COUNT=6"],
      boundaryMs: Date.parse("2026-03-31T17:00:00Z"),
      calendarTimeZone: "UTC",
    }),
    2,
  );
  assert.equal(
    countScheduledRruleSlotsBefore({
      masterStart: { dateTime: "2026-01-05T17:00:00Z", timeZone: "UTC" },
      masterRecurrence: ["RRULE:FREQ=YEARLY;BYDAY=MO;COUNT=10"],
      boundaryMs: Date.parse("2026-02-09T17:00:00Z"),
      calendarTimeZone: "UTC",
    }),
    5,
  );
  assert.equal(
    countScheduledRruleSlotsBefore({
      masterStart: {
        dateTime: "2026-03-07T02:30:00-08:00",
        timeZone: "America/Los_Angeles",
      },
      masterRecurrence: ["RRULE:FREQ=DAILY;COUNT=6"],
      boundaryMs: Date.parse("2026-03-10T02:30:00-07:00"),
      calendarTimeZone: "America/Los_Angeles",
    }),
    2,
  );

  const shiftedSplit = buildSplitRecurrenceRules({
    masterRecurrence: ["RRULE:FREQ=DAILY;COUNT=5", "EXDATE:20261228T170000Z"],
    originalStart: { dateTime: "2026-12-27T17:00:00Z", timeZone: "UTC" },
    newStart: { dateTime: "2026-12-27T17:30:00Z", timeZone: "UTC" },
    priorOccurrenceCount: 2,
    calendarTimeZone: "UTC",
  });
  assert.deepEqual(shiftedSplit.splitRecurrence, [
    "RRULE:FREQ=DAILY;COUNT=3",
    "EXDATE:20261228T173000Z",
  ]);

  // 2. Quick Create NLP -> draftToCreateEventRequest preserves guests and locations
  const parsedQuick = parseQuickEvent({
    input: "Demo tomorrow 2pm guest@example.com at Room 42",
    now: new Date("2026-12-24T18:00:00.000Z"),
    timeZone: "UTC",
  });
  const quickReq = draftToCreateEventRequest(parsedQuick, { accountId: "acct-1" });
  assert.equal(quickReq.location, "Room 42");
  assert.deepEqual(quickReq.attendeeEmails, ["guest@example.com"]);

  // 3. Standalone concurrency guards:
  //    - Pending edit discarded on calendar downgrade to freeBusyReader
  //    - Access upgrade preserves ETag when full sync 503s so delete still sends If-Match
  //    - Multi-calendar 410 on calA never discards calB incremental sync
  //    - Lost-response create retry without explicit key reuses idempotency key; revised retry refuses to clobber external guest/Meet
  //    - Rejected 412 initial master truncation deletes split_recovery_journal immediately
  const dir = makeTempDir("concurrency-guards");
  try {
    const secureStore = new InMemorySecureStore();
    const vault = new KeychainVault(secureStore);
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const now = new Date(nowMs);
    const nowIso = now.toISOString();

    let calARole = "writer";
    let calBRole = "reader";
    let failFullSync503 = false;
    let calA410Once = false;
    let holdPatchPromise: Promise<void> | null = null;
    let lastDeleteIfMatch: string | null = null;
    let loseNextInsertResponse = false;
    let insertCallCount = 0;
    let rejectMasterTruncate412 = false;

    const remoteByCal = new Map<string, Map<string, Record<string, unknown>>>();
    const getCalMap = (gCalId: string) => {
      let m = remoteByCal.get(gCalId);
      if (!m) {
        m = new Map();
        remoteByCal.set(gCalId, m);
      }
      return m;
    };

    getCalMap("primary").set("ev-priv-1", {
      id: "ev-priv-1",
      summary: "Confidential Salary Review",
      location: "Boardroom Secret",
      status: "confirmed",
      etag: '"etag-priv-1"',
      start: { dateTime: "2026-12-25T15:00:00.000Z" },
      end: { dateTime: "2026-12-25T15:30:00.000Z" },
    });
    getCalMap("primary").set("series-412", {
      id: "series-412",
      summary: "Daily Standup",
      status: "confirmed",
      etag: '"etag-master-v2"',
      start: { dateTime: "2026-12-24T17:00:00.000Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-24T17:30:00.000Z", timeZone: "UTC" },
      recurrence: ["RRULE:FREQ=DAILY;COUNT=4", "EXDATE:20261227T170000Z"],
    });
    getCalMap("primary").set("series-412_20261225T170000Z", {
      id: "series-412_20261225T170000Z",
      recurringEventId: "series-412",
      originalStartTime: { dateTime: "2026-12-25T17:00:00.000Z", timeZone: "UTC" },
      summary: "Daily Standup",
      status: "confirmed",
      etag: '"etag-occ-25"',
      start: { dateTime: "2026-12-25T17:00:00.000Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-25T17:30:00.000Z", timeZone: "UTC" },
    });

    getCalMap("team@group.calendar.google.com").set("ev-team-1", {
      id: "ev-team-1",
      summary: "Team Planning v1",
      status: "confirmed",
      etag: '"etag-team-v1"',
      start: { dateTime: "2026-12-25T18:00:00.000Z" },
      end: { dateTime: "2026-12-25T18:30:00.000Z" },
    });

    const standaloneFetch = async (urlInput: string | URL, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(urlInput));
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);

      if (u.hostname === "oauth2.googleapis.com") {
        return jsonResponse(200, {
          access_token: "at-guard",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }

      if (u.pathname.endsWith("/users/me/calendarList")) {
        return jsonResponse(200, {
          items: [
            {
              id: "primary",
              summary: "Primary",
              primary: true,
              accessRole: calARole,
              timeZone: "UTC",
            },
            {
              id: "team@group.calendar.google.com",
              summary: "Team",
              primary: false,
              accessRole: calBRole,
              timeZone: "UTC",
            },
          ],
        });
      }

      const instMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)\/instances$/.exec(
        u.pathname,
      );
      if (instMatch && method === "GET") {
        const gCalId = decodeURIComponent(instMatch[1]);
        const masterId = decodeURIComponent(instMatch[2]);
        const items = Array.from(getCalMap(gCalId).values()).filter(
          (ev) => ev.recurringEventId === masterId,
        );
        return jsonResponse(200, { items });
      }

      const listMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(u.pathname);
      if (listMatch && method === "GET") {
        const gCalId = decodeURIComponent(listMatch[1]);
        const syncToken = u.searchParams.get("syncToken");
        const accessRole = gCalId === "primary" ? calARole : calBRole;
        if (gCalId === "primary" && syncToken && calA410Once) {
          calA410Once = false;
          return jsonResponse(410, { error: { code: 410, message: "Sync token expired" } });
        }
        if (!syncToken && failFullSync503) {
          return jsonResponse(503, { error: { code: 503, message: "Service unavailable" } });
        }
        const rawItems = Array.from(getCalMap(gCalId).values()).filter(
          (ev) => !Array.isArray(ev.recurrence),
        );
        const projectedItems =
          accessRole === "freeBusyReader"
            ? rawItems.map((ev) => ({
                id: ev.id,
                status: ev.status,
                etag: ev.etag,
                start: ev.start,
                end: ev.end,
              }))
            : rawItems;
        return jsonResponse(200, {
          accessRole,
          items: projectedItems,
          nextSyncToken: `st-${gCalId}-${Date.now()}`,
        });
      }

      if (listMatch && method === "POST") {
        const gCalId = decodeURIComponent(listMatch[1]);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const id = typeof body.id === "string" ? body.id : `gen-${++insertCallCount}`;
        const map = getCalMap(gCalId);
        if (map.has(id)) {
          return jsonResponse(409, { error: { code: 409, message: "Duplicate event ID" } });
        }
        insertCallCount += 1;
        const created = {
          ...body,
          id,
          status: "confirmed",
          etag: `"etag-created-${insertCallCount}"`,
        };
        map.set(id, created);
        if (loseNextInsertResponse) {
          loseNextInsertResponse = false;
          throw new Error("Simulated lost HTTP response after Google accepted insert");
        }
        return jsonResponse(200, created);
      }

      const itemMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(u.pathname);
      if (itemMatch) {
        const gCalId = decodeURIComponent(itemMatch[1]);
        const evId = decodeURIComponent(itemMatch[2]);
        const map = getCalMap(gCalId);
        const existing = map.get(evId);

        if (method === "GET") {
          if (!existing) return jsonResponse(404, { error: { code: 404, message: "Not found" } });
          return jsonResponse(200, existing);
        }

        if (method === "PATCH") {
          if (holdPatchPromise) {
            await holdPatchPromise;
          }
          if (!existing) return jsonResponse(404, { error: { code: 404, message: "Not found" } });
          const ifMatch = headers.get("if-match");
          if (
            (evId === "series-412" && rejectMasterTruncate412) ||
            (ifMatch && existing.etag && ifMatch !== existing.etag)
          ) {
            return jsonResponse(412, { error: { code: 412, message: "Precondition Failed" } });
          }
          if ((gCalId === "primary" ? calARole : calBRole) === "freeBusyReader") {
            return jsonResponse(403, { error: { code: 403, message: "Forbidden" } });
          }
          const patch = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const updated = { ...existing, ...patch, etag: `"etag-patched-${Date.now()}"` };
          map.set(evId, updated);
          return jsonResponse(200, updated);
        }

        if (method === "DELETE") {
          lastDeleteIfMatch = headers.get("if-match");
          if (!existing) return jsonResponse(404, { error: { code: 404, message: "Not found" } });
          if (lastDeleteIfMatch && existing.etag && lastDeleteIfMatch !== existing.etag) {
            return jsonResponse(412, { error: { code: 412, message: "Precondition Failed" } });
          }
          map.delete(evId);
          return new Response(null, { status: 204 });
        }
      }

      return jsonResponse(404, { error: { code: 404, message: `Unhandled ${u.pathname}` } });
    };

    const controller = new ConnectionController({
      openDriver: createNodeSqliteOpener(dir),
      vault,
      fetchImpl: standaloneFetch,
      bundledClientId: TEST_CLIENT_ID,
    });
    await controller.initialize();
    const standDb = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, STANDALONE_DATABASE_FILENAME),
    );
    const { account: acct } = await standDb.upsertStandaloneAccount({
      provider: "google",
      providerSub: "sub-guard-1",
      email: "owner@example.com",
      displayName: "Owner",
      generateId: () => "acct-guard-1",
      nowIso,
    });
    await standDb.close();

    await vault.saveGoogleCredential({
      namespace: STANDALONE_NAMESPACE,
      accountId: acct.id,
      providerSub: "sub-guard-1",
      oauthClientId: TEST_CLIENT_ID,
      refreshToken: "rt-guard-1",
      scope: "https://www.googleapis.com/auth/calendar",
    });
    await controller.switchToStandalone();

    const store = new MobileCalendarStore({
      controller,
      timerAdapter: new FakeTimerHarness(),
      nowMs: () => nowMs,
      resolveTimeZone: () => "UTC",
      autoSyncOnReady: false,
    });
    await store.start();
    await store.syncNow({ triggerProviderSync: true });

    // 3a. Multi-calendar 410 on primary MUST NOT block team calendar incremental sync!
    calA410Once = true;
    getCalMap("team@group.calendar.google.com").set("ev-team-1", {
      id: "ev-team-1",
      summary: "Team Planning Rescheduled",
      status: "confirmed",
      etag: '"etag-team-v2"',
      start: { dateTime: "2026-12-25T19:00:00.000Z" },
      end: { dateTime: "2026-12-25T19:30:00.000Z" },
    });
    await store.syncNow({ triggerProviderSync: true });
    assert.equal(
      store.getSnapshot().events.find((e) => e.googleEventId === "ev-team-1")?.title,
      "Team Planning Rescheduled",
    );

    // 3b. Access upgrade (reader -> writer) + 503 on full sync preserves cached ETag so delete detects conflict!
    getCalMap("team@group.calendar.google.com").set("ev-team-1", {
      ...getCalMap("team@group.calendar.google.com").get("ev-team-1")!,
      etag: '"etag-team-v3-external"',
    });
    calBRole = "writer";
    failFullSync503 = true;
    await store.syncNow({ triggerProviderSync: true });
    const upgradedTeamEvent = store
      .getSnapshot()
      .events.find((e) => e.googleEventId === "ev-team-1")!;
    assert.equal(upgradedTeamEvent.etag, '"etag-team-v2"');
    await assert.rejects(
      () =>
        deleteStandaloneEvent(
          {
            db: controller.getActiveScope()!.db,
            getAccessToken: (id, opts) => controller.getValidStandaloneAccessToken(id, opts),
            fetchImpl: standaloneFetch,
            now,
          },
          upgradedTeamEvent.id,
        ),
      (err: unknown) => err instanceof WritebackError && err.code === "ETAG_CONFLICT",
    );
    assert.equal(lastDeleteIfMatch, '"etag-team-v2"');
    failFullSync503 = false;

    // 3c. Rejected 412 recurring master truncation deletes split_recovery_journal immediately!
    const occ25 = store
      .getSnapshot()
      .events.find((e) => e.googleEventId === "series-412_20261225T170000Z")!;
    rejectMasterTruncate412 = true;
    await assert.rejects(
      () =>
        updateStandaloneEvent(
          {
            db: controller.getActiveScope()!.db,
            getAccessToken: (id, opts) => controller.getValidStandaloneAccessToken(id, opts),
            fetchImpl: standaloneFetch,
            now,
          },
          occ25.id,
          {
            startIso: "2026-12-25T17:30:00.000Z",
            endIso: "2026-12-25T18:00:00.000Z",
            scope: "following",
          },
        ),
      (err: unknown) => err instanceof WritebackError && err.code === "ETAG_CONFLICT",
    );
    rejectMasterTruncate412 = false;
    assert.equal(
      (await controller.getActiveScope()!.db.listSplitRecoveryEntries()).length,
      0,
    );

    // 3d. Lost-response create retry without explicit idempotencyKey reuses original key (zero duplicates!),
    //     and revised create retry refuses to clobber externally added guests and Meet links!
    const beforeInserts = insertCallCount;
    loseNextInsertResponse = true;
    await assert.rejects(() =>
      store.createEvent({
        accountId: acct.id,
        title: "Board Sync",
        startIso: "2026-12-26T14:00:00.000Z",
        endIso: "2026-12-26T14:30:00.000Z",
      }),
    );
    const replayedCreated = await store.createEvent({
      accountId: acct.id,
      title: "Board Sync",
      startIso: "2026-12-26T14:00:00.000Z",
      endIso: "2026-12-26T14:30:00.000Z",
    });
    assert.equal(insertCallCount - beforeInserts, 1);
    assert.equal(replayedCreated.title, "Board Sync");

    // External guest + Meet added after lost create response -> revised retry must throw 409 ETAG_CONFLICT!
    const revKey = "rev-key-external-guest-meet";
    loseNextInsertResponse = true;
    await assert.rejects(() =>
      createStandaloneEvent(
        {
          db: controller.getActiveScope()!.db,
          getAccessToken: (id, opts) => controller.getValidStandaloneAccessToken(id, opts),
          fetchImpl: standaloneFetch,
          now,
        },
        {
          accountId: acct.id,
          title: "Draft v1",
          startIso: "2026-12-26T16:00:00.000Z",
          endIso: "2026-12-26T16:30:00.000Z",
        },
        { idempotencyKey: revKey },
      ),
    );
    const detId = deriveDeterministicGoogleEventId(`${acct.id}:primary`, revKey);
    const liveOnGoogle = getCalMap("primary").get(detId)!;
    getCalMap("primary").set(detId, {
      ...liveOnGoogle,
      attendees: [{ email: "vip@example.com", responseStatus: "needsAction" }],
      hangoutLink: "https://meet.google.com/abc-defg-hij",
      etag: '"etag-ext-guest-meet"',
    });
    await assert.rejects(
      () =>
        createStandaloneEvent(
          {
            db: controller.getActiveScope()!.db,
            getAccessToken: (id, opts) => controller.getValidStandaloneAccessToken(id, opts),
            fetchImpl: standaloneFetch,
            now,
          },
          {
            accountId: acct.id,
            title: "Draft v2 Revised",
            startIso: "2026-12-26T16:00:00.000Z",
            endIso: "2026-12-26T16:30:00.000Z",
          },
          { idempotencyKey: revKey },
        ),
      (err: unknown) => err instanceof WritebackError && err.code === "ETAG_CONFLICT",
    );
    assert.deepEqual(getCalMap("primary").get(detId)!.attendees, [
      { email: "vip@example.com", responseStatus: "needsAction" },
    ]);

    // 3e. Pending +30m move must NEVER restore private title/location after downgrade to freeBusyReader!
    const privRow = store
      .getSnapshot()
      .events.find((e) => e.googleEventId === "ev-priv-1")!;
    let releaseHeldPatch!: () => void;
    holdPatchPromise = new Promise<void>((resolve) => {
      releaseHeldPatch = resolve;
    });
    const pendingMove = store.moveTimedEventByMinutes(privRow.id, 30);

    // Downgrade primary to freeBusyReader and complete sync while PATCH is still held in flight!
    calARole = "freeBusyReader";
    await store.syncNow({ triggerProviderSync: true });
    const downgradedRendered = store
      .getSnapshot()
      .events.find((e) => e.googleEventId === "ev-priv-1")!;
    assert.equal(downgradedRendered.title, "(No title)");
    assert.equal(downgradedRendered.location, null);
    assert.equal(downgradedRendered.startIso, "2026-12-25T15:00:00.000Z");

    holdPatchPromise = null;
    releaseHeldPatch();
    await assert.rejects(() => pendingMove);

    store.stop();
    await controller.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. Cloud guards:
  //    - patchAccount role downgrade purges cached private events even when follow-up delta returns 503
  //    - Late pre-reset responses (account @11 after empty reset @12; event @11 after restore @4) are discarded
  //    - unique_conflict in applyCloudConfirmedChanges atomically invalidates without half-committing account changes
  //    - Failed resetRequired replacement bootstrap (503) recovers automatically on handleAppForeground()
  const cloudDir = makeTempDir("cloud-reset-guards");
  try {
    const secureStore = new InMemorySecureStore();
    const vault = new KeychainVault(secureStore);
    const origin = "https://cal.example.com";

    const acctCloud: AccountRecord = {
      id: "c-acct-1",
      provider: "google",
      email: "cloud@example.com",
      displayName: "Cloud Work",
      shortLabel: "CLD",
      colorHex: "#3B82F6",
      enabled: true,
      lastSyncedAt: "2026-12-25T10:00:00.000Z",
      syncError: null,
      changeSeq: "10",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    };
    const calCloud: SubCalendarRecord = {
      id: "c-cal-1",
      accountId: acctCloud.id,
      googleCalendarId: "primary",
      summary: "Cloud Primary",
      primary: true,
      accessRole: "writer",
      visible: true,
      muted: false,
      timeZone: "UTC",
      changeSeq: "10",
      updatedAt: "2026-12-25T10:00:00.000Z",
    };
    const evPrivateCloud: CalendarEventRecord = {
      id: "c-ev-priv",
      accountId: acctCloud.id,
      subCalendarId: calCloud.id,
      googleEventId: "g-c-priv",
      iCalUid: "g-c-priv@google.com",
      status: "confirmed",
      title: "Private Cloud Strategy",
      description: "Top secret",
      location: "Vault Room",
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-25T15:00:00.000Z",
      endIso: "2026-12-25T16:00:00.000Z",
      isAllDay: false,
      timeZone: "UTC",
      organizerEmail: acctCloud.email,
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: null,
      etag: '"c-etag-1"',
      deletedAt: null,
      changeSeq: "10",
      updatedAt: "2026-12-25T10:00:00.000Z",
    };

    let currentBootstrap: BootstrapResponse = {
      accounts: [acctCloud],
      calendars: [calCloud],
      events: [evPrivateCloud],
      cursor: "10",
      serverTimeIso: "2026-12-25T10:00:00.000Z",
    };
    let nextDelta: DeltasResponse | "503" = {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "10",
      resetRequired: false,
      serverTimeIso: "2026-12-25T10:00:00.000Z",
    };
    let bootstrapCalls = 0;
    const beforeForegroundBootstraps = () => bootstrapCalls;
    let failBootstrap503 = false;
    let holdAccountPatch: Promise<void> | null = null;
    let holdEventPatch: Promise<void> | null = null;
    let patchAccountResponseCalendars: SubCalendarRecord[] = [calCloud];
    let patchEventResponse: CalendarEventRecord = evPrivateCloud;

    const cloudFetch = async (urlInput: string | URL, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(urlInput));
      const method = (init?.method ?? "GET").toUpperCase();

      if (u.pathname === "/api/bootstrap") {
        bootstrapCalls += 1;
        if (failBootstrap503) {
          return jsonResponse(503, { error: "Bootstrap unavailable" });
        }
        return jsonResponse(200, currentBootstrap);
      }
      if (u.pathname === "/api/deltas") {
        if (nextDelta === "503") {
          return jsonResponse(503, { error: "Deltas unavailable" });
        }
        return jsonResponse(200, nextDelta);
      }
      if (u.pathname.startsWith("/api/accounts/") && method === "PATCH") {
        if (holdAccountPatch) await holdAccountPatch;
        return jsonResponse(200, {
          account: { ...acctCloud, shortLabel: "NEW", changeSeq: "11" },
          calendars: patchAccountResponseCalendars,
        });
      }
      if (u.pathname.startsWith("/api/events/") && method === "PATCH") {
        if (holdEventPatch) await holdEventPatch;
        return jsonResponse(200, {
          event: patchEventResponse,
          updatedEvents: [patchEventResponse],
          deletedEventIds: [],
        });
      }
      return jsonResponse(404, { error: "Not found" });
    };

    const appListeners = new Set<(state: string) => void>();
    const appStateAdapter: CloudAppStateAdapter = {
      addEventListener(_type, listener) {
        appListeners.add(listener);
        return {
          remove() {
            appListeners.delete(listener);
          },
        };
      },
    };

    const controller = new ConnectionController({
      openDriver: createNodeSqliteOpener(cloudDir),
      vault,
      fetchImpl: cloudFetch,
    });
    await controller.switchToCloud({
      rawUrl: origin,
      rawOwnerSecret: TEST_OWNER_SECRET,
    });
    const store = new MobileCalendarStore({
      controller,
      appStateAdapter,
      timerAdapter: new FakeTimerHarness(),
      nowMs: () => Date.parse("2026-12-25T10:05:00.000Z"),
      resolveTimeZone: () => "UTC",
      autoSyncOnReady: false,
    });
    await store.start();
    assert.equal(store.getSnapshot().events.length, 1);

    // 4a. Cloud permission downgrade on patchAccount immediately purges cached private events even when delta/bootstrap 503s!
    patchAccountResponseCalendars = [
      { ...calCloud, accessRole: "freeBusyReader", changeSeq: "11" },
    ];
    nextDelta = "503";
    failBootstrap503 = true;
    await store.patchAccount(acctCloud.id, { enabled: true });
    assert.equal(store.getSnapshot().events.length, 0);
    assert.equal(
      (await controller.getActiveScope()!.db.listActiveEvents()).length,
      0,
    );

    // Restore clean snapshot at cursor 10
    failBootstrap503 = false;
    await controller.syncActiveCloudConnection({
      forceBootstrap: true,
      allowCursorRegression: true,
      isResetRecovery: true,
    });
    assert.equal(store.getSnapshot().events.length, 1);

    // 4b. Hold an account PATCH @11, install an empty reset snapshot @12, then release @11 -> removed account stays gone!
    patchAccountResponseCalendars = [{ ...calCloud, changeSeq: "11" }];
    let releaseAcctPatch!: () => void;
    holdAccountPatch = new Promise<void>((resolve) => {
      releaseAcctPatch = resolve;
    });
    const lateAcctPromise = store.patchAccount(acctCloud.id, { shortLabel: "NEW" });
    nextDelta = {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "12",
      resetRequired: true,
      serverTimeIso: "2026-12-25T10:10:00.000Z",
    };
    currentBootstrap = {
      accounts: [],
      calendars: [],
      events: [],
      cursor: "12",
      serverTimeIso: "2026-12-25T10:10:00.000Z",
    };
    await store.syncNow({ triggerProviderSync: false });
    assert.equal(store.getSnapshot().accounts.length, 0);

    holdAccountPatch = null;
    releaseAcctPatch();
    await lateAcctPromise;
    assert.equal(store.getSnapshot().accounts.length, 0);
    assert.equal((await controller.getActiveScope()!.db.listAccounts()).length, 0);

    // 4c. Hold an event PATCH @11, restore server snapshot @4, release @11 -> restored @4 survives AND delta @5 applies!
    currentBootstrap = {
      accounts: [acctCloud],
      calendars: [calCloud],
      events: [evPrivateCloud],
      cursor: "10",
      serverTimeIso: "2026-12-25T10:11:00.000Z",
    };
    await controller.syncActiveCloudConnection({
      forceBootstrap: true,
      allowCursorRegression: true,
      isResetRecovery: true,
    });
    let releaseEvPatch!: () => void;
    holdEventPatch = new Promise<void>((resolve) => {
      releaseEvPatch = resolve;
    });
    patchEventResponse = {
      ...evPrivateCloud,
      title: "Dead Pre-Reset Timeline @11",
      changeSeq: "11",
    };
    const lateEvPromise = store.updateEvent(evPrivateCloud.id, {
      title: "Dead Pre-Reset Timeline @11",
    });

    nextDelta = {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "4",
      resetRequired: true,
      serverTimeIso: "2026-12-25T10:12:00.000Z",
    };
    currentBootstrap = {
      accounts: [{ ...acctCloud, changeSeq: "4" }],
      calendars: [{ ...calCloud, changeSeq: "4" }],
      events: [{ ...evPrivateCloud, title: "Restored Server @4", changeSeq: "4" }],
      cursor: "4",
      serverTimeIso: "2026-12-25T10:12:00.000Z",
    };
    await store.syncNow({ triggerProviderSync: false });

    holdEventPatch = null;
    releaseEvPatch();
    await lateEvPromise;
    assert.equal(store.getSnapshot().events[0].title, "Restored Server @4");

    nextDelta = {
      accounts: [],
      calendars: [],
      events: [{ ...evPrivateCloud, title: "Legitimate Post-Restore @5", changeSeq: "5" }],
      deletedEventIds: [],
      cursor: "5",
      resetRequired: false,
      serverTimeIso: "2026-12-25T10:13:00.000Z",
    };
    await store.syncNow({ triggerProviderSync: false });
    assert.equal(store.getSnapshot().events[0].title, "Legitimate Post-Restore @5");

    // 4d. unique_conflict in applyCloudConfirmedChanges + 503 replacement bootstrap atomically wipes without half-committing,
    //     and foregrounding the app automatically recovers from invalidatedReason === "reset_required"!
    patchAccountResponseCalendars = [
      { ...calCloud, id: "c-cal-replacement-id", changeSeq: "6" },
    ];
    failBootstrap503 = true;
    await assert.rejects(() => store.patchAccount(acctCloud.id, { shortLabel: "NEW" }));
    assert.equal(store.getSnapshot().connection.invalidatedReason, "reset_required");
    assert.equal((await controller.getActiveScope()!.db.listAccounts()).length, 0);
    assert.equal(store.getSnapshot().accounts.length, 0);

    // Restore connectivity and trigger AppState foreground -> automatic recovery bootstrap runs!
    failBootstrap503 = false;
    currentBootstrap = {
      accounts: [{ ...acctCloud, changeSeq: "7" }],
      calendars: [{ ...calCloud, id: "c-cal-replacement-id", changeSeq: "7" }],
      events: [
        {
          ...evPrivateCloud,
          subCalendarId: "c-cal-replacement-id",
          title: "Recovered On Foreground",
          changeSeq: "7",
        },
      ],
      cursor: "7",
      serverTimeIso: "2026-12-25T10:15:00.000Z",
    };
    const startBoots = beforeForegroundBootstraps();
    for (const l of appListeners) {
      l("active");
    }
    for (let spin = 0; spin < 40; spin += 1) {
      if (store.getSnapshot().connection.invalidatedReason === null) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(bootstrapCalls > startBoots, true);
    assert.equal(store.getSnapshot().connection.invalidatedReason, null);
    assert.equal(store.getSnapshot().events[0].title, "Recovered On Foreground");

    store.stop();
    await controller.close();
  } finally {
    fs.rmSync(cloudDir, { recursive: true, force: true });
  }
});
