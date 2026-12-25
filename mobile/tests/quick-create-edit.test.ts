import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeCrossAccountEvents } from "../../src/client/accounts/mergeEvents";
import {
  detectConferenceProvider,
  sanitizeExternalUrl,
  tokenizeSafeDescription,
} from "../../src/client/layout/safeLinks";
import {
  buildAttendeeSuggestions,
  buildDayQuarterHourOptions,
  commitPendingQuickCreateTime,
  createSlotReselectionTimingState,
  draftToCreateEventRequest,
  escapeQuickCreateTimeEditor,
  evaluateQuickCreateTiming,
  filterAttendeeSuggestions,
  INITIAL_QUICK_CREATE_TIMING_STATE,
  openQuickCreateTimeEditor,
  parseQuickCreateTimeInput,
  parseQuickEvent,
  reconcileQuickCreateTimingOnInput,
  selectQuickCreateTimeOption,
  stepQuickCreateTimingState,
} from "../../src/client/nlp";
import {
  DEFAULT_VIDEO_CALL_PREFERENCES,
  loadVideoCallPreferences,
  MAX_CONFERENCE_URL_LENGTH,
  resolveEffectiveQuickCreateVideo,
  resolvePreferredVideoSelection,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
} from "../../src/client/video/videoCallPreferences";
import {
  getParticipationKey,
  resolveActiveParticipation,
} from "../../src/client/workspace/participations";
import {
  addEditFormAttendees,
  buildChangedUpdatePayload,
  createEditFormState,
  hasRecurringDestinationCollision,
  isValidCalendarDateKey,
  removeEditFormAttendee,
  resolveSingleRsvpParticipantIndex,
  setEditFormVideoCallMode,
  toggleEditFormAllDay,
  updateEditFormCustomConferenceUrl,
  updateEditFormEndLocal,
  updateEditFormStartLocal,
  zonedDatetimeLocalToIsoStrict,
} from "../../src/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../../src/types/calendar";
import {
  assertValidSecureStoreKey,
  KeychainVault,
  type SecureStoreAdapter,
  type SecureStoreWriteOptions,
} from "../src/auth/keychainVault";
import { WritebackError } from "../src/engine/errors";
import { computeStandaloneCreateRequestFingerprint } from "../src/engine/standaloneWriteback";
import {
  buildMobileWritableTargetOptions,
  computeAttendeeRsvpBreakdown,
  extractInlineAttendeeToken,
} from "../src/state/sheetHelpers";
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
import { MobilePreferencesStore } from "../src/storage/mobilePreferences";
import { CANONICAL_ACCOUNT_COLOR_PALETTE } from "../src/theme/nativeTheme";
import { createNodeSqliteOpener } from "./helpers/nodeSqliteDriver";

const TEST_CLIENT_ID = "12345678-ioswave5client.apps.googleusercontent.com";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `davecal-wave5-${prefix}-`));
}

class InMemorySecureStore implements SecureStoreAdapter {
  readonly afterFirstUnlockThisDeviceOnly = 7;
  readonly items = new Map<string, string>();
  locked = false;

  async getItemAsync(key: string): Promise<string | null> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
    return this.items.get(key) ?? null;
  }

  async setItemAsync(
    key: string,
    value: string,
    _options?: SecureStoreWriteOptions,
  ): Promise<void> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
    this.items.set(key, value);
  }

  async deleteItemAsync(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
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

interface SimulatedStandaloneGoogleEvent {
  id: string;
  iCalUID?: string;
  recurringEventId?: string;
  originalStartTime?: { date?: string; dateTime?: string; timeZone?: string };
  status: string;
  summary?: string;
  description?: string | null;
  location?: string | null;
  htmlLink?: string;
  hangoutLink?: string;
  visibility?: string;
  guestsCanSeeOtherGuests?: boolean;
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: Array<{
    email?: string;
    displayName?: string;
    responseStatus?: string;
    organizer?: boolean;
    self?: boolean;
  }>;
  attendeesOmitted?: boolean;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  recurrence?: string[];
  extendedProperties?: {
    private?: Record<string, string>;
    shared?: Record<string, string>;
  };
  conferenceData?: {
    createRequest?: { requestId: string; conferenceSolutionKey: { type: string } };
    entryPoints?: Array<{ entryPointType?: string; uri?: string }>;
  } | null;
  etag?: string;
  updated?: string;
}

function createStandaloneGoogleFetchSimulator() {
  let seq = 1;
  const eventsByCal = new Map<string, Map<string, SimulatedStandaloneGoogleEvent>>();
  const requests: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Record<string, unknown>;
  }> = [];
  let failNextPostNetwork = false;

  const jsonRes = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const parsedBody =
      typeof init?.body === "string" && init.body.startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({ method, url: urlStr, headers, body: parsedBody });

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      return jsonRes(200, {
        access_token: `access-token-${seq++}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }

    const instancesMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)\/instances$/.exec(
      url.pathname,
    );
    if (instancesMatch && method === "GET") {
      const calId = decodeURIComponent(instancesMatch[1]);
      const masterId = decodeURIComponent(instancesMatch[2]);
      const calMap = eventsByCal.get(calId) ?? new Map();
      const master = calMap.get(masterId);
      const items: SimulatedStandaloneGoogleEvent[] = [];
      for (const item of calMap.values()) {
        if (item.recurringEventId === masterId) {
          items.push(item);
        }
      }
      if (items.length === 0 && master?.recurrence?.length && master.start?.dateTime && master.end?.dateTime) {
        const startMs = Date.parse(master.start.dateTime);
        const endMs = Date.parse(master.end.dateTime);
        for (let i = 0; i < 3; i += 1) {
          const occStart = new Date(startMs + i * 7 * 86_400_000).toISOString();
          const occEnd = new Date(endMs + i * 7 * 86_400_000).toISOString();
          const suffix = occStart.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
          const inst: SimulatedStandaloneGoogleEvent = {
            ...master,
            id: `${masterId}_${suffix}`,
            recurringEventId: masterId,
            originalStartTime: { dateTime: occStart },
            start: { dateTime: occStart, timeZone: master.start.timeZone },
            end: { dateTime: occEnd, timeZone: master.end.timeZone },
            recurrence: undefined,
            etag: `"etag-${++seq}"`,
          };
          calMap.set(inst.id, inst);
          items.push(inst);
        }
      }
      return jsonRes(200, { items });
    }

    const eventMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (eventMatch) {
      const calId = decodeURIComponent(eventMatch[1]);
      const eventId = decodeURIComponent(eventMatch[2]);
      let calMap = eventsByCal.get(calId);
      if (!calMap) {
        calMap = new Map();
        eventsByCal.set(calId, calMap);
      }
      const existing = calMap.get(eventId);
      if (method === "GET") {
        if (!existing) {
          return jsonRes(404, { error: { code: 404, message: "Not Found" } });
        }
        return jsonRes(200, existing);
      }
      if (method === "PATCH") {
        if (!existing) {
          return jsonRes(404, { error: { code: 404, message: "Not Found" } });
        }
        const ifMatch = headers["if-match"];
        if (ifMatch && existing.etag && ifMatch !== existing.etag) {
          return jsonRes(412, { error: { code: 412, message: "Precondition Failed" } });
        }
        let mergedAttendees = existing.attendees;
        if (parsedBody && Array.isArray(parsedBody.attendees)) {
          const incoming = parsedBody.attendees as NonNullable<
            SimulatedStandaloneGoogleEvent["attendees"]
          >;
          if (parsedBody.attendeesOmitted === true && existing.attendees) {
            const patchByEmail = new Map(
              incoming.map((a) => [(a.email ?? "").toLowerCase(), a]),
            );
            mergedAttendees = existing.attendees.map((orig) => {
              const hit = patchByEmail.get((orig.email ?? "").toLowerCase());
              return hit ? { ...orig, ...hit } : orig;
            });
          } else {
            mergedAttendees = incoming;
          }
        }
        const next: SimulatedStandaloneGoogleEvent = {
          ...existing,
          ...(parsedBody as Partial<SimulatedStandaloneGoogleEvent>),
          attendees: mergedAttendees,
          etag: `"etag-${++seq}"`,
          updated: new Date().toISOString(),
        };
        if (parsedBody && "conferenceData" in parsedBody && parsedBody.conferenceData === null) {
          delete next.conferenceData;
          delete next.hangoutLink;
        } else if (
          url.searchParams.get("conferenceDataVersion") === "1" &&
          Boolean(
            (parsedBody as Partial<SimulatedStandaloneGoogleEvent> | null)?.conferenceData
              ?.createRequest,
          )
        ) {
          next.hangoutLink = "https://meet.google.com/abc-defg-hij";
          next.conferenceData = {
            entryPoints: [
              { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
            ],
          };
        }
        calMap.set(eventId, next);
        return jsonRes(200, next);
      }
      if (method === "DELETE") {
        if (!existing) {
          return jsonRes(404, { error: { code: 404, message: "Not Found" } });
        }
        calMap.delete(eventId);
        return new Response(null, { status: 204 });
      }
    }

    const insertMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
    if (insertMatch && method === "POST") {
      const calId = decodeURIComponent(insertMatch[1]);
      let calMap = eventsByCal.get(calId);
      if (!calMap) {
        calMap = new Map();
        eventsByCal.set(calId, calMap);
      }
      const body = (parsedBody ?? {}) as Partial<SimulatedStandaloneGoogleEvent>;
      const eventId = body.id || `g-${randomUUID().replace(/-/g, "")}`;
      if (calMap.has(eventId)) {
        return jsonRes(409, { error: { code: 409, message: "Duplicate event ID" } });
      }
      const wantsMeet =
        url.searchParams.get("conferenceDataVersion") === "1" &&
        Boolean(body.conferenceData?.createRequest);
      const created: SimulatedStandaloneGoogleEvent = {
        ...body,
        id: eventId,
        iCalUID: `${eventId}@google.com`,
        status: "confirmed",
        etag: `"etag-${++seq}"`,
        updated: new Date().toISOString(),
        ...(wantsMeet
          ? {
              hangoutLink: "https://meet.google.com/abc-defg-hij",
              conferenceData: {
                entryPoints: [
                  { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
                ],
              },
            }
          : {}),
      };
      calMap.set(eventId, created);
      if (failNextPostNetwork) {
        failNextPostNetwork = false;
        throw new Error("Simulated lost network response after Google insert");
      }
      return jsonRes(200, created);
    }

    return jsonRes(404, { error: { code: 404, message: `Unhandled ${urlStr}` } });
  };

  return {
    eventsByCal,
    requests,
    fetchImpl,
    setFailNextPostNetwork(flag: boolean) {
      failNextPostNetwork = flag;
    },
  };
}

async function seedStandaloneWorkspace(params: {
  dir: string;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  fetchImpl?: typeof fetch;
}) {
  const openDriver = createNodeSqliteOpener(params.dir);
  const secureStore = new InMemorySecureStore();
  const vault = new KeychainVault(secureStore);

  const bootStore = await BootConfigStore.open(await openDriver("davecal-boot-v1.db"));
  await vault.reconcileVaultOnStartup({
    localInstallId: null,
    persistLocalInstallId: (id) => bootStore.setInstallId(id),
    generateInstallId: () => "wave5-test-install-id",
  });
  await bootStore.setActiveConnection({ mode: "standalone" });
  await bootStore.close();

  const standaloneDb = await LocalCalendarDatabase.open(
    await openDriver(STANDALONE_DATABASE_FILENAME),
  );
  try {
    for (const acct of params.accounts) {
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
        windowMin: "2026-09-01T00:00:00.000Z",
        windowMax: "2028-02-01T00:00:00.000Z",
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
    fetchImpl: params.fetchImpl,
  });
  await controller.initialize();
  return { controller, openDriver, secureStore, vault };
}

test("MobilePreferencesStore SQLite kv_prefs persistence, 10-preset cap + eviction fallback, 1024-char limit, write-failure rollback, and onboarding/locked-Keychain hydration", async () => {
  const dir = makeTempDir("prefs");
  const openDriver = createNodeSqliteOpener(dir);
  const boot1 = await BootConfigStore.open(await openDriver("davecal-boot-v1.db"));
  const prefs1 = await MobilePreferencesStore.open(boot1);

  assert.equal(prefs1.getSnapshot().themeId, "remix");
  assert.equal(prefs1.getSnapshot().pinnedThemeId, "baseline");
  assert.deepEqual(prefs1.getSnapshot().videoCallPreferences, DEFAULT_VIDEO_CALL_PREFERENCES);
  assert.equal(prefs1.getSnapshot().preMeetingAlertLeadMinutes, 1);

  // Rejects http:// and > 1,024-char custom URLs
  const httpRes = await prefs1.upsertVideoPreset({ url: "http://example.com/insecure" });
  assert.equal(httpRes.ok, false);

  const oversizedUrl = `https://example.zoom.us/j/${"9".repeat(MAX_CONFERENCE_URL_LENGTH)}`;
  const oversizedRes = await prefs1.upsertVideoPreset({ url: oversizedUrl });
  assert.equal(oversizedRes.ok, false);
  assert.equal(
    upsertVideoCallPreset(DEFAULT_VIDEO_CALL_PREFERENCES, { url: oversizedUrl }).ok,
    false,
  );

  // Add 11 presets; make the oldest one preferred, then verify 10-preset cap evicts it and resets preferredProvider to "google_meet"
  const maxSavedPresets = 10;
  const firstAdded = await prefs1.upsertVideoPreset({
    url: "https://example.zoom.us/j/100000000",
    label: "Zoom Room 0",
    makePreferred: true,
  });
  assert.equal(firstAdded.ok, true);
  if (firstAdded.ok) {
    assert.equal(
      prefs1.getSnapshot().videoCallPreferences.preferredProvider,
      `preset:${firstAdded.preset.id}`,
    );
  }

  for (let i = 1; i <= maxSavedPresets; i += 1) {
    const added = await prefs1.upsertVideoPreset({
      url: `https://teams.microsoft.com/l/meetup-join/room-${i}`,
      label: `Teams Room ${i}`,
    });
    assert.equal(added.ok, true);
  }

  const cappedPrefs = prefs1.getSnapshot().videoCallPreferences;
  assert.equal(cappedPrefs.presets.length, maxSavedPresets);
  assert.equal(cappedPrefs.preferredProvider, "google_meet");
  const preferredSelection = resolvePreferredVideoSelection(cappedPrefs);
  assert.deepEqual(preferredSelection, { mode: "google_meet" });

  // Sync KeyValueStorageLike bridge + explicit autoAddPolicy, theme swap, 5 display timezones, and explicit 0-minute alert lead (Off)
  const kvAdapter = prefs1.createVideoPrefsStorageAdapter();
  const loadedViaAdapter = loadVideoCallPreferences(kvAdapter);
  assert.equal(loadedViaAdapter.presets.length, maxSavedPresets);
  const targetPreset = loadedViaAdapter.presets[0];
  saveVideoCallPreferences(
    {
      ...loadedViaAdapter,
      autoAddPolicy: "always",
      preferredProvider: `preset:${targetPreset.id}`,
    },
    kvAdapter,
  );
  await prefs1.flush();

  await prefs1.commitTheme("v1");
  await prefs1.setPinnedTheme("v2");
  const swapped = await prefs1.swapPinnedTheme();
  assert.deepEqual(swapped, {
    themeId: "v2",
    pinnedThemeId: "v1",
  });

  const displayZones = await prefs1.setDisplayTimeZones(
    [
      "America/Los_Angeles",
      "America/New_York",
      "Europe/London",
      "Europe/Berlin",
      "Asia/Tokyo",
      "Australia/Sydney",
    ],
    "America/Los_Angeles",
    { timezoneGutterOpen: true },
  );
  assert.equal(displayZones.length, 5);
  await prefs1.setPreMeetingAlertLeadMinutes(0);
  assert.equal(prefs1.getSnapshot().preMeetingAlertLeadMinutes, 0);

  await boot1.close();

  // Reopen via ConnectionController across BOTH onboarding (activeTarget === null) AND locked Keychain
  const secureStore = new InMemorySecureStore();
  const onboardingController = new ConnectionController({
    openDriver,
    vault: new KeychainVault(secureStore),
    bundledClientId: TEST_CLIENT_ID,
  });
  const onboardingState = await onboardingController.initialize();
  assert.equal(onboardingState.activeTarget, null);
  assert.equal(onboardingState.themeId, "v2");
  assert.equal(onboardingState.pinnedThemeId, "v1");
  assert.equal(onboardingState.timezoneGutterOpen, true);
  assert.equal(onboardingState.secondaryTimeZones.length, 4);
  assert.equal(onboardingState.videoCallPreferences.autoAddPolicy, "always");
  assert.equal(
    onboardingState.videoCallPreferences.preferredProvider,
    `preset:${targetPreset.id}`,
  );
  assert.equal(onboardingState.preMeetingAlertLeadMinutes, 0);
  await onboardingController.close();

  secureStore.locked = true;
  const lockedController = new ConnectionController({
    openDriver,
    vault: new KeychainVault(secureStore),
    bundledClientId: TEST_CLIENT_ID,
  });
  const lockedState = await lockedController.initialize();
  assert.notEqual(lockedState.keychainLockedError, null);
  assert.equal(lockedState.themeId, "v2");
  assert.equal(lockedState.videoCallPreferences.autoAddPolicy, "always");
  assert.equal(lockedState.preMeetingAlertLeadMinutes, 0);
  await lockedController.close();

  // Simulate SQLite write failure: in-memory snapshot rolls back to last confirmed state AND queue recovers for subsequent writes
  const rawDriver = await openDriver("davecal-boot-v1.db");
  let failNextTx = false;
  const origWithTx = rawDriver.withTransaction.bind(rawDriver);
  rawDriver.withTransaction = async (fn) => {
    if (failNextTx) {
      failNextTx = false;
      throw new Error("Simulated SQLite SQLITE_FULL error");
    }
    return origWithTx(fn);
  };
  const bootFail = await BootConfigStore.open(rawDriver);
  const prefsFail = await MobilePreferencesStore.open(bootFail);
  failNextTx = true;
  await assert.rejects(
    () => prefsFail.setPreMeetingAlertLeadMinutes(15),
    /SQLITE_FULL/,
  );
  assert.equal(prefsFail.getSnapshot().preMeetingAlertLeadMinutes, 0);

  // Subsequent write succeeds cleanly
  const recoveredLead = await prefsFail.setPreMeetingAlertLeadMinutes(10);
  assert.equal(recoveredLead, 10);
  assert.equal(prefsFail.getSnapshot().preMeetingAlertLeadMinutes, 10);
  await bootFail.close();
});

test("NLP Quick Create parsing, 15m DST-aware Start-Time Badge, Spring-Forward gap protection, passive blur All-Day safety, slot re-selection override, and attendee suggestions", () => {
  const timeZone = "America/Los_Angeles";
  const now = new Date("2026-12-14T17:00:00.000Z"); // 9:00 AM PST

  // 1) Live NLP parseQuickEvent: title, date, time, duration, @location, attendee emails, and inline conference link
  const parsed = parseQuickEvent({
    input:
      "Design Review tomorrow 2:30pm for 45m @StudioB with sam@example.com https://example.zoom.us/j/555444333",
    now,
    timeZone,
  });
  assert.equal(parsed.title, "Design Review");
  assert.equal(parsed.location, "StudioB");
  assert.deepEqual(parsed.attendeeEmails, ["sam@example.com"]);
  assert.deepEqual(parsed.inlineVideoCall, {
    mode: "custom_url",
    url: "https://example.zoom.us/j/555444333",
  });
  assert.equal(parsed.durationMinutes, 45);
  assert.equal(parsed.isAllDay, false);

  // Video auto-add policy resolution
  const oneOnOneDraft = parseQuickEvent({
    input: "1:1 with jordan@example.com tomorrow 10am",
    now,
    timeZone,
  });
  const guestsAuto = resolveEffectiveQuickCreateVideo({
    prefs: {
      ...DEFAULT_VIDEO_CALL_PREFERENCES,
      autoAddPolicy: "guests",
      preferredProvider: "google_meet",
    },
    hasAttendees: oneOnOneDraft.attendeeEmails.length > 0,
    inlineVideoCall: oneOnOneDraft.inlineVideoCall,
    manualOverride: null,
  });
  assert.deepEqual(guestsAuto, { mode: "google_meet" });

  const req = draftToCreateEventRequest(parsed, {
    accountId: "acct-work",
    subCalendarId: "cal-work-primary",
    videoCallMode: "custom_url",
    customConferenceUrl:
      parsed.inlineVideoCall?.mode === "custom_url"
        ? parsed.inlineVideoCall.url
        : undefined,
  });
  assert.equal(req.accountId, "acct-work");
  assert.equal(req.subCalendarId, "cal-work-primary");
  assert.equal(req.videoCallMode, "custom_url");
  assert.equal(req.customConferenceUrl, "https://example.zoom.us/j/555444333");

  // 2) DST Quarter-Hour options: incomplete date safe guard, Spring-Forward (92 options, no 2:00-2:45 AM), Fall-Back (100 options with PDT + PST)
  assert.deepEqual(buildDayQuarterHourOptions("2026-12-", timeZone), []);
  assert.deepEqual(buildDayQuarterHourOptions("2026-02-30", timeZone), []);

  const springOptions = buildDayQuarterHourOptions("2026-03-08", timeZone);
  assert.equal(springOptions.length, 92);
  assert.equal(
    springOptions.some((o) => o.minuteOfDay >= 120 && o.minuteOfDay < 180),
    false,
  );
  const springGapTyped = parseQuickCreateTimeInput("2:30am", "2026-03-08", timeZone);
  assert.equal(springGapTyped.ok, false);

  // commitPendingQuickCreateTime rejects an inherited manual override landing in a Spring-Forward gap
  const march7Draft = parseQuickEvent({
    input: "Standup 2026-03-07",
    now,
    timeZone,
  });
  const march7State = {
    ...INITIAL_QUICK_CREATE_TIMING_STATE,
    committedOverride: {
      dateKey: "2026-03-07",
      minuteOfDay: 150, // 2:30 AM existed on March 7, does NOT exist on March 8!
      disambiguate: "earlier" as const,
      baseTimeInstructionKey: march7Draft.timeInstructionKey,
      baseDateInstructionKey: march7Draft.dateInstructionKey,
    },
    timeEditorOpen: true,
  };
  const springRawDraft = parseQuickEvent({
    input: "Standup 2026-03-08",
    now,
    timeZone,
  });
  const gapOverrideState = reconcileQuickCreateTimingOnInput(
    march7State,
    springRawDraft,
    timeZone,
    now,
  );
  assert.equal(gapOverrideState.committedOverride?.dateKey, "2026-03-08");
  const gapCommit = commitPendingQuickCreateTime({
    state: gapOverrideState,
    rawParsedDraft: springRawDraft,
    timeZone,
    closeEditor: true,
  });
  assert.equal(gapCommit.ok, false);
  assert.match(gapCommit.error ?? "", /Daylight Saving Time/);

  const fallOptions = buildDayQuarterHourOptions("2026-11-01", timeZone);
  assert.equal(fallOptions.length, 100);
  const oneThirtyFall = fallOptions.filter((o) => o.minuteOfDay === 90);
  assert.equal(oneThirtyFall.length, 2);
  assert.notEqual(oneThirtyFall[0].epochMs, oneThirtyFall[1].epochMs);
  assert.match(oneThirtyFall[0].label, /PDT/);
  assert.match(oneThirtyFall[1].label, /PST/);

  // Selecting the second (PST) 1:30 AM option preserves exact UTC instant without collapsing to PDT
  const fallRaw = parseQuickEvent({
    input: "Night Deploy 2026-11-01",
    now,
    timeZone,
  });
  const selectedPstState = selectQuickCreateTimeOption({
    rawParsedDraft: fallRaw,
    option: oneThirtyFall[1],
  });
  const evalPst = evaluateQuickCreateTiming({
    rawParsedDraft: fallRaw,
    state: selectedPstState,
    timeZone,
  });
  assert.equal(Date.parse(evalPst.effectiveDraft.startIso), oneThirtyFall[1].epochMs);

  // Stepping +15m across midnight & Fall-Back boundary advances monotonic epoch instants cleanly
  const stepped1 = stepQuickCreateTimingState({
    state: selectedPstState,
    rawParsedDraft: fallRaw,
    direction: 1,
    timeZone,
  });
  const evalStepped1 = evaluateQuickCreateTiming({
    rawParsedDraft: fallRaw,
    state: stepped1,
    timeZone,
  });
  assert.equal(
    Date.parse(evalStepped1.effectiveDraft.startIso),
    oneThirtyFall[1].epochMs + 15 * 60_000,
  );

  // 3) Passive blur/Done on an untouched All-Day draft must NOT silently convert All-Day to 9:00 AM timed
  const allDayDraft = parseQuickEvent({
    input: "Company Offsite 2026-12-22",
    now,
    timeZone,
  });
  assert.equal(allDayDraft.isAllDay, true);
  const openedEditor = openQuickCreateTimeEditor(INITIAL_QUICK_CREATE_TIMING_STATE);
  const passiveClose = commitPendingQuickCreateTime({
    state: openedEditor,
    rawParsedDraft: allDayDraft,
    timeZone,
    closeEditor: true,
    confirmOpenDefault: false,
  });
  assert.equal(passiveClose.ok, true);
  assert.equal(passiveClose.nextState.committedOverride, null);
  const afterPassiveClose = evaluateQuickCreateTiming({
    rawParsedDraft: allDayDraft,
    state: passiveClose.nextState,
    timeZone,
  });
  assert.equal(afterPassiveClose.effectiveDraft.isAllDay, true);

  // Escape discards incomplete typed time and preserves prior committed state
  const escaped = escapeQuickCreateTimeEditor({
    ...selectedPstState,
    timeEditorOpen: true,
    pendingTimeText: "99:99",
  });
  assert.equal(escaped.pendingTimeText, null);
  assert.equal(escaped.timeEditorOpen, false);
  assert.deepEqual(escaped.committedOverride, selectedPstState.committedOverride);

  // 4) Re-tapping a grid slot while Quick Create is open moves EVEN a draft with typed "at 3pm" or "in 15m",
  // and editing the typed time afterward takes back precedence!
  const typedThreePm = parseQuickEvent({
    input: "Product Sync at 3pm",
    now,
    timeZone,
  });
  const newSlot = {
    startIso: "2026-12-16T18:30:00.000Z", // 10:30 AM PST on Dec 16
    endIso: "2026-12-16T19:15:00.000Z",
  };
  const reselectedState = createSlotReselectionTimingState({
    slotRange: newSlot,
    isAllDay: false,
    rawParsedDraft: typedThreePm,
    timeZone,
  });
  const evalReselected = evaluateQuickCreateTiming({
    rawParsedDraft: typedThreePm,
    state: reselectedState,
    timeZone,
  });
  assert.equal(evalReselected.effectiveDraft.startIso, "2026-12-16T18:30:00.000Z");

  // User then edits text to "Product Sync at 4pm" -> typed time wins again!
  const typedFourPm = parseQuickEvent({
    input: "Product Sync at 4pm",
    now,
    timeZone,
    initialSlotRange: newSlot,
  });
  const reconciledAfterType = reconcileQuickCreateTimingOnInput(
    reselectedState,
    typedFourPm,
    timeZone,
    now,
  );
  assert.equal(reconciledAfterType.committedOverride, null);

  // 5) Frequency + recency attendee autocomplete suggestions & inline token extractor
  const token = extractInlineAttendeeToken("Coffee with sam");
  assert.deepEqual(token, { query: "sam", startIdx: 12, endIdx: 15 });

  const historyEvents: CalendarEventRecord[] = [
    {
      id: "h1",
      accountId: "acct-work",
      subCalendarId: "cal-work",
      googleEventId: "g-h1",
      iCalUid: "uid-h1",
      status: "confirmed",
      title: "1:1",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-10T18:00:00.000Z",
      endIso: "2026-12-10T18:30:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "work@example.com", self: true, organizer: true, responseStatus: "accepted" },
        { email: "sam@example.com", displayName: "Sam Patel", responseStatus: "accepted" },
        { email: "taylor@example.com", displayName: "Taylor Kim", responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: '"h1"',
      deletedAt: null,
      changeSeq: "1",
      updatedAt: "2026-12-10T18:00:00.000Z",
    },
    {
      id: "h2",
      accountId: "acct-work",
      subCalendarId: "cal-work",
      googleEventId: "g-h2",
      iCalUid: "uid-h2",
      status: "confirmed",
      title: "Sprint",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-12T18:00:00.000Z",
      endIso: "2026-12-12T18:30:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "work@example.com", self: true, organizer: true, responseStatus: "accepted" },
        { email: "sam@example.com", displayName: "Sam Patel", responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: '"h2"',
      deletedAt: null,
      changeSeq: "2",
      updatedAt: "2026-12-12T18:00:00.000Z",
    },
  ];
  const selfAccount: AccountRecord = {
    id: "acct-work",
    provider: "google",
    email: "work@example.com",
    displayName: "Work",
    shortLabel: "WRK",
    colorHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    enabled: true,
    lastSyncedAt: now.toISOString(),
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: now.toISOString(),
  };
  const suggestions = buildAttendeeSuggestions(historyEvents, [selfAccount]);
  assert.equal(suggestions[0].email, "sam@example.com");
  const filtered = filterAttendeeSuggestions(suggestions, "patel", []);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].email, "sam@example.com");
});

test("Event Detail, Edit, RSVP, Solo create guard, retry deduplication, optimistic privacy redaction, STALE_EDIT_BASE, and recurring single/following mutations", async () => {
  const dir = makeTempDir("sheets");
  const timeZone = "America/Los_Angeles";
  const nowIso = "2026-12-15T17:00:00.000Z";
  const googleSim = createStandaloneGoogleFetchSimulator();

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
      createdAt: "2026-01-01T00:00:00.000Z",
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
      timeZone,
      changeSeq: "1",
    },
    {
      id: "cal-work-team",
      accountId: "acct-work",
      googleCalendarId: "team-cal@group.calendar.google.com",
      summary: "Team Limited",
      primary: false,
      accessRole: "writerWithoutPrivateAccess",
      visible: true,
      muted: false,
      timeZone,
      changeSeq: "2",
    },
    {
      id: "cal-work-ro",
      accountId: "acct-work",
      googleCalendarId: "ro@group.calendar.google.com",
      summary: "Read Only",
      primary: false,
      accessRole: "reader",
      visible: true,
      muted: false,
      timeZone,
      changeSeq: "3",
    },
    {
      id: "cal-personal-LimitedMirror",
      accountId: "acct-personal",
      googleCalendarId: "work@example.com",
      summary: "Work Shared (Limited)",
      primary: false,
      accessRole: "writerWithoutPrivateAccess",
      visible: true,
      muted: false,
      timeZone,
      changeSeq: "4",
    },
    {
      id: "cal-personal-primary",
      accountId: "acct-personal",
      googleCalendarId: "personal@example.com",
      summary: "Personal",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone,
      changeSeq: "5",
    },
  ];

  // Seed recurring series + merged private event on simulated Google & local SQLite
  const workMap = new Map<string, SimulatedStandaloneGoogleEvent>();
  const personalMap = new Map<string, SimulatedStandaloneGoogleEvent>();
  googleSim.eventsByCal.set("work@example.com", workMap);
  googleSim.eventsByCal.set("personal@example.com", personalMap);

  workMap.set("priv_evt_1", {
    id: "priv_evt_1",
    iCalUID: "priv-shared@google.com",
    status: "confirmed",
    summary: "Confidential Roadmap",
    description: "Join https://meet.google.com/abc-defg-hij or ignore javascript:alert(1)",
    location: "Room 404",
    htmlLink: "https://calendar.google.com/calendar/event?eid=priv1",
    hangoutLink: "https://meet.google.com/abc-defg-hij",
    visibility: "private",
    organizer: { email: "work@example.com", self: true },
    attendees: [
      { email: "work@example.com", organizer: true, self: true, responseStatus: "accepted" },
      { email: "personal@example.com", responseStatus: "needsAction" },
      { email: "sam@example.com", responseStatus: "tentative" },
      { email: "jordan@example.com", responseStatus: "declined" },
    ],
    start: { dateTime: "2026-12-16T18:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-16T19:00:00.000Z", timeZone },
    etag: '"priv-etag-1"',
  });

  personalMap.set("priv_personal_copy", {
    id: "priv_personal_copy",
    iCalUID: "priv-shared@google.com",
    status: "confirmed",
    summary: "Confidential Roadmap",
    htmlLink: "https://calendar.google.com/calendar/event?eid=privpers",
    hangoutLink: "https://meet.google.com/abc-defg-hij",
    organizer: { email: "work@example.com" },
    attendees: [
      { email: "work@example.com", organizer: true, responseStatus: "accepted" },
      { email: "personal@example.com", self: true, responseStatus: "needsAction" },
    ],
    start: { dateTime: "2026-12-16T18:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-16T19:00:00.000Z", timeZone },
    etag: '"priv-pers-etag-1"',
  });

  workMap.set("series_master", {
    id: "series_master",
    iCalUID: "series-master@google.com",
    status: "confirmed",
    summary: "Weekly Architecture",
    location: "https://example.zoom.us/j/222333444",
    extendedProperties: {
      shared: { davecalConferenceUrl: "https://example.zoom.us/j/222333444" },
    },
    start: { dateTime: "2026-12-10T17:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-10T17:30:00.000Z", timeZone },
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
    etag: '"series-master-1"',
  });
  const occ1Moved: SimulatedStandaloneGoogleEvent = {
    id: "series_master_20261210T170000Z",
    iCalUID: "series-master@google.com",
    recurringEventId: "series_master",
    originalStartTime: { dateTime: "2026-12-10T17:00:00.000Z" },
    status: "confirmed",
    summary: "Weekly Architecture",
    location: "https://example.zoom.us/j/222333444",
    // Original start Dec 10, moved forward to Dec 19 (after Dec 17 split/delete cutoff!)
    start: { dateTime: "2026-12-19T17:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-19T17:30:00.000Z", timeZone },
    etag: '"occ1-etag"',
  };
  const occ2: SimulatedStandaloneGoogleEvent = {
    id: "series_master_20261217T170000Z",
    iCalUID: "series-master@google.com",
    recurringEventId: "series_master",
    originalStartTime: { dateTime: "2026-12-17T17:00:00.000Z" },
    status: "confirmed",
    summary: "Weekly Architecture",
    location: "https://example.zoom.us/j/222333444",
    start: { dateTime: "2026-12-17T17:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-17T17:30:00.000Z", timeZone },
    etag: '"occ2-etag"',
  };
  const occ3: SimulatedStandaloneGoogleEvent = {
    id: "series_master_20261224T170000Z",
    iCalUID: "series-master@google.com",
    recurringEventId: "series_master",
    originalStartTime: { dateTime: "2026-12-24T17:00:00.000Z" },
    status: "confirmed",
    summary: "Weekly Architecture",
    location: "https://example.zoom.us/j/222333444",
    start: { dateTime: "2026-12-24T17:00:00.000Z", timeZone },
    end: { dateTime: "2026-12-24T17:30:00.000Z", timeZone },
    etag: '"occ3-etag"',
  };
  workMap.set(occ1Moved.id, occ1Moved);
  workMap.set(occ2.id, occ2);
  workMap.set(occ3.id, occ3);

  const initialEvents: CalendarEventRecord[] = [
    {
      id: "ev-priv-work",
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      googleEventId: "priv_evt_1",
      iCalUid: "priv-shared@google.com",
      status: "confirmed",
      title: "Confidential Roadmap",
      description: "Join https://meet.google.com/abc-defg-hij or ignore javascript:alert(1)",
      location: "Room 404",
      htmlLink: "https://calendar.google.com/calendar/event?eid=priv1",
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-16T18:00:00.000Z",
      endIso: "2026-12-16T19:00:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "work@example.com", organizer: true, self: true, responseStatus: "accepted" },
        { email: "personal@example.com", responseStatus: "needsAction" },
        { email: "sam@example.com", responseStatus: "tentative" },
        { email: "jordan@example.com", responseStatus: "declined" },
      ],
      recurringEventId: null,
      etag: '"priv-etag-1"',
      deletedAt: null,
      changeSeq: "10",
      updatedAt: nowIso,
    },
    {
      id: "ev-priv-limited-mirror",
      accountId: "acct-personal",
      subCalendarId: "cal-personal-LimitedMirror",
      googleEventId: "priv_evt_1",
      iCalUid: "priv-shared@google.com",
      status: "confirmed",
      title: "(No title)",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-16T18:00:00.000Z",
      endIso: "2026-12-16T19:00:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: null,
      selfResponseStatus: null,
      attendees: [],
      recurringEventId: null,
      etag: '"priv-etag-1"',
      deletedAt: null,
      changeSeq: "11",
      updatedAt: nowIso,
    },
    {
      id: "ev-priv-personal",
      accountId: "acct-personal",
      subCalendarId: "cal-personal-primary",
      googleEventId: "priv_personal_copy",
      iCalUid: "priv-shared@google.com",
      status: "confirmed",
      title: "Confidential Roadmap",
      description: null,
      location: null,
      htmlLink: "https://calendar.google.com/calendar/event?eid=privpers",
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-16T18:00:00.000Z",
      endIso: "2026-12-16T19:00:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "needsAction",
      attendees: [
        { email: "work@example.com", organizer: true, responseStatus: "accepted" },
        { email: "personal@example.com", self: true, responseStatus: "needsAction" },
      ],
      recurringEventId: null,
      etag: '"priv-pers-etag-1"',
      deletedAt: null,
      changeSeq: "12",
      updatedAt: nowIso,
    },
    {
      id: "ev-occ-1",
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      googleEventId: occ1Moved.id,
      iCalUid: "series-master@google.com",
      status: "confirmed",
      title: "Weekly Architecture",
      description: null,
      location: "https://example.zoom.us/j/222333444",
      htmlLink: null,
      conferenceUrl: "https://example.zoom.us/j/222333444",
      startIso: "2026-12-19T17:00:00.000Z",
      endIso: "2026-12-19T17:30:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "series_master",
      etag: '"occ1-etag"',
      deletedAt: null,
      changeSeq: "13",
      updatedAt: nowIso,
    },
    {
      id: "ev-occ-2",
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      googleEventId: occ2.id,
      iCalUid: "series-master@google.com",
      status: "confirmed",
      title: "Weekly Architecture",
      description: null,
      location: "https://example.zoom.us/j/222333444",
      htmlLink: null,
      conferenceUrl: "https://example.zoom.us/j/222333444",
      startIso: "2026-12-17T17:00:00.000Z",
      endIso: "2026-12-17T17:30:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "series_master",
      etag: '"occ2-etag"',
      deletedAt: null,
      changeSeq: "14",
      updatedAt: nowIso,
    },
    {
      id: "ev-occ-3",
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      googleEventId: occ3.id,
      iCalUid: "series-master@google.com",
      status: "confirmed",
      title: "Weekly Architecture",
      description: null,
      location: "https://example.zoom.us/j/222333444",
      htmlLink: null,
      conferenceUrl: "https://example.zoom.us/j/222333444",
      startIso: "2026-12-24T17:00:00.000Z",
      endIso: "2026-12-24T17:30:00.000Z",
      isAllDay: false,
      timeZone,
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "series_master",
      etag: '"occ3-etag"',
      deletedAt: null,
      changeSeq: "15",
      updatedAt: nowIso,
    },
  ];

  const { controller } = await seedStandaloneWorkspace({
    dir,
    accounts,
    calendars,
    events: initialEvents,
    fetchImpl: googleSim.fetchImpl,
  });
  const timerHarness = new FakeTimerHarness();
  const store = new MobileCalendarStore({
    controller,
    appStateAdapter: null,
    timerAdapter: timerHarness,
    nowMs: () => Date.parse(nowIso),
    resolveTimeZone: () => timeZone,
    autoSyncOnReady: false,
  });
  await store.start();

  try {
    // 1) Writable target options include writerWithoutPrivateAccess, exclude reader, and obey Solo mode
    const allTargets = buildMobileWritableTargetOptions({
      accounts: store.getSnapshot().accounts,
      calendars: store.getSnapshot().calendars,
      soloAccountId: null,
    });
    assert.equal(allTargets.length, 2);
    const workWritableIds = allTargets
      .find((t) => t.account.id === "acct-work")!
      .writableCalendars.map((c) => c.id);
    assert.deepEqual(workWritableIds, ["cal-work-primary", "cal-work-team"]);

    store.toggleSoloAccount("acct-work");
    assert.equal(store.getSnapshot().soloAccountId, "acct-work");
    const soloTargets = buildMobileWritableTargetOptions({
      accounts: store.getSnapshot().accounts,
      calendars: store.getSnapshot().calendars,
      soloAccountId: store.getSnapshot().soloAccountId,
    });
    assert.deepEqual(soloTargets.map((t) => t.account.id), ["acct-work"]);

    await assert.rejects(
      () =>
        store.createEvent({
          accountId: "acct-personal",
          subCalendarId: "cal-personal-primary",
          title: "Blocked Solo Create",
          startIso: "2026-12-16T20:00:00.000Z",
          endIso: "2026-12-16T20:30:00.000Z",
          isAllDay: false,
          timeZone,
        }),
      (err: unknown) => err instanceof WritebackError && err.code === "SOLO_ACCOUNT_MISMATCH",
    );
    store.showAllAccounts();

    // 2) Lost-response Quick Create retry with SAME idempotencyKey + previousRequestFingerprint + revised title deduplicates and updates existing event!
    const v1CreateRequest = {
      accountId: "acct-work",
      subCalendarId: "cal-work-primary",
      title: "Draft Title v1",
      startIso: "2026-12-18T18:00:00.000Z",
      endIso: "2026-12-18T18:45:00.000Z",
      isAllDay: false,
      timeZone,
      videoCallMode: "google_meet" as const,
    };
    const v1Fingerprint = computeStandaloneCreateRequestFingerprint(
      v1CreateRequest,
      "work@example.com",
      timeZone,
    );
    googleSim.setFailNextPostNetwork(true);
    await assert.rejects(() =>
      store.createEvent(v1CreateRequest, {
        idempotencyKey: "mobile-quick-create-retry-1",
      }),
    );
    const recoveredCreated = await store.createEvent(
      {
        ...v1CreateRequest,
        title: "Draft Title v2",
      },
      {
        idempotencyKey: "mobile-quick-create-retry-1",
        previousRequestFingerprint: v1Fingerprint,
      },
    );
    assert.equal(recoveredCreated.title, "Draft Title v2");
    assert.equal(recoveredCreated.conferenceUrl, "https://meet.google.com/abc-defg-hij");
    const matchingOnGoogle = Array.from(workMap.values()).filter((e) =>
      (e.summary ?? "").startsWith("Draft Title"),
    );
    assert.equal(matchingOnGoogle.length, 1);

    // 3) Fail-closed participation resolution, RSVP breakdown, safe description links, and single-attendee RSVP
    const mergedPriv = store
      .getSnapshot()
      .mergedEvents.find((m) => m.primaryEventId === "ev-priv-work")!;
    assert.ok(mergedPriv);
    assert.equal(mergedPriv.participations.length, 3);

    // Fail-closed when explicitly pinned participation disappears
    assert.equal(
      resolveActiveParticipation(mergedPriv, "acct-missing:cal-missing:ev-missing"),
      null,
    );

    const workRec = store.getSnapshot().events.find((e) => e.id === "ev-priv-work")!;
    assert.deepEqual(computeAttendeeRsvpBreakdown(workRec.attendees), {
      accepted: 1,
      tentative: 1,
      declined: 1,
      needsAction: 1,
    });
    assert.equal(detectConferenceProvider(workRec.conferenceUrl), "Google Meet");
    assert.equal(sanitizeExternalUrl("javascript:alert(1)"), null);
    const tokens = tokenizeSafeDescription(workRec.description).flat();
    assert.equal(
      tokens.some((t) => t.type === "link" && t.href === "https://meet.google.com/abc-defg-hij"),
      true,
    );
    assert.equal(
      tokens.some((t) => t.type === "link" && t.href.startsWith("javascript:")),
      false,
    );

    // RSVP on personal participation patches ONLY the self attendee (attendeesOmitted: true)
    const personalPart = mergedPriv.participations.find(
      (p) => p.eventId === "ev-priv-personal",
    )!;
    const rsvped = await store.rsvpEvent(mergedPriv, "accepted", {
      accountId: "acct-personal",
      explicitParticipationKey: getParticipationKey(personalPart),
    });
    assert.equal(rsvped.selfResponseStatus, "accepted");
    const lastPatchReq = [...googleSim.requests]
      .reverse()
      .find((r) => r.method === "PATCH");
    assert.equal(lastPatchReq?.body?.attendeesOmitted, true);
    assert.equal((lastPatchReq?.body?.attendees as unknown[])?.length, 1);

    // resolveSingleRsvpParticipantIndex prefers att.self -> accountEmail -> googleCalendarId
    assert.equal(
      resolveSingleRsvpParticipantIndex(
        [
          { email: "team-cal@group.calendar.google.com" },
          { email: "other@example.com", self: true },
        ],
        "work@example.com",
        "team-cal@group.calendar.google.com",
      ),
      1,
    );
    assert.equal(
      resolveSingleRsvpParticipantIndex(
        [{ email: "team-cal@group.calendar.google.com" }],
        "work@example.com",
        "team-cal@group.calendar.google.com",
      ),
      0,
    );

    // 4) Optimistic privacy redaction & hidden-guest protection: while editing Confidential Roadmap on work primary
    // (including adding a new guest), the redacted limited mirror (`ev-priv-limited-mirror`) MUST stay "(No title)"
    // AND the cross-account personal copy (`ev-priv-personal`) MUST NOT temporarily expose hidden third-party guests!
    let sawRedactedLimitedMirrorDuringEdit = false;
    let sawProtectedCrossAccountGuestsDuringEdit = false;
    const unsubStore = store.subscribe(() => {
      const snap = store.getSnapshot();
      if (snap.pendingMutationCount > 0) {
        const limMirror = snap.events.find((e) => e.id === "ev-priv-limited-mirror");
        if (limMirror && limMirror.title === "(No title)" && limMirror.description === null) {
          sawRedactedLimitedMirrorDuringEdit = true;
        }
        const persCopy = snap.events.find((e) => e.id === "ev-priv-personal");
        if (
          persCopy &&
          persCopy.attendees.length === 2 &&
          !persCopy.attendees.some((a) => a.email === "secret-guest@example.com")
        ) {
          sawProtectedCrossAccountGuestsDuringEdit = true;
        }
      }
    });
    const workPart = mergedPriv.participations.find((p) => p.eventId === "ev-priv-work")!;
    await store.updateEvent(
      mergedPriv,
      {
        title: "Confidential Roadmap Q1",
        attendeeEmails: [
          "work@example.com",
          "personal@example.com",
          "sam@example.com",
          "jordan@example.com",
          "secret-guest@example.com",
        ],
      },
      {
        explicitParticipationKey: getParticipationKey(workPart),
        expectedEtag: workRec.etag,
        expectedChangeSeq: workRec.changeSeq,
      },
    );
    unsubStore();
    assert.equal(sawRedactedLimitedMirrorDuringEdit, true);
    assert.equal(sawProtectedCrossAccountGuestsDuringEdit, true);

    // 5) STALE_EDIT_BASE conflict when baselineEtag/baselineChangeSeq no longer matches latest cached record
    await assert.rejects(
      () =>
        store.updateEvent(
          "ev-priv-work",
          { title: "Stale Overwrite" },
          {
            expectedEtag: '"priv-etag-1"', // outdated after Q1 update!
            expectedChangeSeq: workRec.changeSeq,
          },
        ),
      (err: unknown) => err instanceof WritebackError && err.code === "STALE_EDIT_BASE",
    );

    // 6) EditEventFormState strict calendar date, Spring-Forward gap rejection, Fall-Back PDT->PST disambiguation,
    // All-Day toggle, attendee add/remove, video call switching, and 1,024-char custom URL limit
    assert.equal(isValidCalendarDateKey("2026-02-30"), false);
    assert.equal(isValidCalendarDateKey("2026-12-16"), true);

    const springEdit = zonedDatetimeLocalToIsoStrict("2026-03-08T02:15", timeZone);
    assert.equal(springEdit.ok, false);

    const fallEarlier = zonedDatetimeLocalToIsoStrict("2026-11-01T01:30", timeZone, {
      disambiguate: "earlier",
    });
    const fallLater = zonedDatetimeLocalToIsoStrict("2026-11-01T01:30", timeZone, {
      disambiguate: "later",
    });
    assert.equal(fallEarlier.ok && fallLater.ok, true);
    if (fallEarlier.ok && fallLater.ok) {
      assert.equal(Date.parse(fallLater.iso) - Date.parse(fallEarlier.iso), 3_600_000);
    }

    const occ2Rec = store.getSnapshot().events.find((e) => e.id === "ev-occ-2")!;
    const mergedOcc2 = mergeCrossAccountEvents({
      events: [occ2Rec],
      accounts,
      calendars,
    })[0];
    let editForm = createEditFormState({
      modalEpoch: 1,
      event: mergedOcc2,
      participation: mergedOcc2.participations[0],
      rawRecord: occ2Rec,
      timeZone,
    })!;
    assert.ok(editForm);
    assert.equal(editForm.isRecurring, true);
    assert.equal(editForm.videoCallMode, "custom_url");

    // Fall-Back PDT -> PST switch on same wall clock string marks timingEdited and produces new UTC instant
    const fallPdtRecord: CalendarEventRecord = {
      ...occ2Rec,
      recurringEventId: null,
      startIso: fallEarlier.ok ? fallEarlier.iso : occ2Rec.startIso,
      endIso: fallEarlier.ok
        ? new Date(Date.parse(fallEarlier.iso) + 1_800_000).toISOString()
        : occ2Rec.endIso,
    };
    const mergedFall = mergeCrossAccountEvents({
      events: [fallPdtRecord],
      accounts,
      calendars,
    })[0];
    let fallForm = createEditFormState({
      modalEpoch: 2,
      event: mergedFall,
      participation: mergedFall.participations[0],
      rawRecord: fallPdtRecord,
      timeZone,
    })!;
    assert.equal(fallForm.startDisambiguate, "earlier");
    fallForm = updateEditFormStartLocal(fallForm, "2026-11-01T01:30", timeZone, "later");
    const builtFall = buildChangedUpdatePayload(fallForm, timeZone);
    assert.equal("changed" in builtFall && builtFall.changed, true);
    if ("changed" in builtFall && builtFall.changed && fallLater.ok) {
      assert.equal(builtFall.payload.startIso, fallLater.iso);
    }

    // Moving Nov 2 1:30 AM PST -> Nov 1 1:30 AM stores resolved startDisambiguate so display and save agree 100%!
    const nov2Record: CalendarEventRecord = {
      ...occ2Rec,
      recurringEventId: null,
      startIso: "2026-11-02T09:30:00.000Z", // 1:30 AM PST on Nov 2
      endIso: "2026-11-02T10:00:00.000Z",
    };
    const mergedNov2 = mergeCrossAccountEvents({
      events: [nov2Record],
      accounts,
      calendars,
    })[0];
    let nov2Form = createEditFormState({
      modalEpoch: 3,
      event: mergedNov2,
      participation: mergedNov2.participations[0],
      rawRecord: nov2Record,
      timeZone,
    })!;
    nov2Form = updateEditFormStartLocal(nov2Form, "2026-11-01T01:30", timeZone);
    assert.ok(nov2Form.startDisambiguate !== undefined);
    const displayStrict = zonedDatetimeLocalToIsoStrict(
      nov2Form.startLocal,
      timeZone,
      { disambiguate: nov2Form.startDisambiguate },
    );
    const savedNov1Diff = buildChangedUpdatePayload(nov2Form, timeZone);
    assert.equal(displayStrict.ok && "changed" in savedNov1Diff && savedNov1Diff.changed, true);
    if (displayStrict.ok && "changed" in savedNov1Diff && savedNov1Diff.changed) {
      assert.equal(savedNov1Diff.payload.startIso, displayStrict.iso);
    }

    // Title-only edit opened in Los Angeles with non-zero seconds, then saved after device timezone shifts to New York,
    // preserves original timestamps untouched without moving the event!
    const nonZeroSecRecord: CalendarEventRecord = {
      ...occ2Rec,
      recurringEventId: null,
      startIso: "2026-12-16T18:00:37.000Z",
      endIso: "2026-12-16T18:30:37.000Z",
    };
    const mergedTravel = mergeCrossAccountEvents({
      events: [nonZeroSecRecord],
      accounts,
      calendars,
    })[0];
    const travelForm = {
      ...createEditFormState({
        modalEpoch: 4,
        event: mergedTravel,
        participation: mergedTravel.participations[0],
        rawRecord: nonZeroSecRecord,
        timeZone: "America/Los_Angeles",
      })!,
      title: "Renamed In New York",
    };
    const travelDiff = buildChangedUpdatePayload(travelForm, "America/New_York");
    assert.equal("changed" in travelDiff && travelDiff.changed, true);
    if ("changed" in travelDiff && travelDiff.changed) {
      assert.equal(travelDiff.payload.startIso, undefined);
      assert.equal(travelDiff.payload.endIso, undefined);
      assert.equal(travelDiff.nextStartIso, "2026-12-16T18:00:37.000Z");
    }

    // Invalid date 2026-02-30 rejected in All-Day mode
    const allDayInvalid = toggleEditFormAllDay(editForm, true, timeZone);
    const badAllDay = buildChangedUpdatePayload(
      { ...allDayInvalid, startLocal: "2026-02-30", endLocal: "2026-02-30" },
      timeZone,
    );
    assert.equal("error" in badAllDay, true);

    // Oversized custom URL > 1,024 chars rejected
    const hugeForm = updateEditFormCustomConferenceUrl(
      editForm,
      `https://example.zoom.us/j/${"1".repeat(MAX_CONFERENCE_URL_LENGTH)}`,
    );
    const hugeBuilt = buildChangedUpdatePayload(hugeForm, timeZone);
    assert.equal("error" in hugeBuilt, true);

    // Switch recurring editForm from custom Zoom -> Google Meet, add guest, and split "following"
    editForm = addEditFormAttendees(editForm, ["sam@example.com"]);
    editForm = removeEditFormAttendee(editForm, "nonexistent@example.com");
    editForm = setEditFormVideoCallMode(editForm, "google_meet");
    editForm = updateEditFormEndLocal(editForm, editForm.endLocal, timeZone);
    editForm = { ...editForm, scope: "following" };
    const splitBuilt = buildChangedUpdatePayload(editForm, timeZone);
    assert.equal("changed" in splitBuilt && splitBuilt.changed, true);
    if (!("changed" in splitBuilt) || !splitBuilt.changed) {
      throw new Error("Expected changed split payload");
    }
    assert.equal(splitBuilt.payload.scope, "following");
    assert.equal(splitBuilt.payload.videoCallMode, "google_meet");
    // Old Zoom location was cleared because Location only held the old custom URL
    assert.equal(splitBuilt.payload.location, "");

    // 7) hasRecurringDestinationCollision catches timed collision on Dec 24 AND nextIsAllDay conversion
    // onto an existing all-day exception, while allowing cross-account copies of the SAME occurrence slot!
    assert.equal(
      hasRecurringDestinationCollision({
        movingRecords: [occ2Rec],
        nextStartIso: "2026-12-24T17:00:00.000Z",
        nextIsAllDay: false,
        events: store.getSnapshot().events,
        scope: "single",
        calendars: store.getSnapshot().calendars,
      }),
      true,
    );
    const allDayExceptionOnDec31: CalendarEventRecord = {
      ...occ2Rec,
      id: "ev-occ-4-allday",
      googleEventId: "series_master_20261231T170000Z",
      startIso: "2026-12-31",
      endIso: "2027-01-01",
      isAllDay: true,
    };
    assert.equal(
      hasRecurringDestinationCollision({
        movingRecords: [occ2Rec],
        nextStartIso: "2026-12-31",
        nextIsAllDay: true,
        events: [...store.getSnapshot().events, allDayExceptionOnDec31],
        scope: "single",
        calendars: store.getSnapshot().calendars,
      }),
      true,
    );
    const crossAccountSameOccAllDay: CalendarEventRecord = {
      ...occ2Rec,
      id: "ev-occ-2-personal-allday",
      accountId: "acct-personal",
      subCalendarId: "cal-personal-primary",
      googleEventId: "pers_series_20261217T170000Z",
      startIso: "2026-12-17",
      endIso: "2026-12-18",
      isAllDay: true,
    };
    assert.equal(
      hasRecurringDestinationCollision({
        movingRecords: [occ2Rec],
        nextStartIso: "2026-12-17",
        nextIsAllDay: true,
        events: [...store.getSnapshot().events, crossAccountSameOccAllDay],
        scope: "single",
        calendars: store.getSnapshot().calendars,
      }),
      false,
    );

    const splitResult = await store.updateEvent(mergedOcc2, splitBuilt.payload, {
      explicitParticipationKey: editForm.participationKey,
      idempotencyKey: editForm.idempotencyKey,
      expectedEtag: editForm.baselineEtag,
      expectedChangeSeq: editForm.baselineChangeSeq,
    });
    assert.ok(splitResult.event);
    assert.equal(splitResult.event?.conferenceUrl, "https://meet.google.com/abc-defg-hij");
    // occ1Moved (originalStart Dec 10, moved to Dec 19) MUST survive the Dec 17 following split!
    assert.equal(
      store.getSnapshot().events.some((e) => e.id === "ev-occ-1"),
      true,
    );

    // 8) Recurring "following" delete truncates from selected occurrence's originalStart without deleting earlier occurrences!
    const tailSeriesEvents = store
      .getSnapshot()
      .events.filter(
        (e) =>
          e.subCalendarId === "cal-work-primary" &&
          e.recurringEventId === splitResult.event!.recurringEventId &&
          e.deletedAt === null,
      );
    assert.equal(tailSeriesEvents.length >= 2, true);
    const secondTailOcc = tailSeriesEvents[1];
    await store.deleteEvent(secondTailOcc.id, {
      scope: "following",
      expectedEtag: secondTailOcc.etag,
      expectedChangeSeq: secondTailOcc.changeSeq,
    });
    const remainingTail = store
      .getSnapshot()
      .events.filter(
        (e) =>
          e.subCalendarId === "cal-work-primary" &&
          e.recurringEventId === splitResult.event!.recurringEventId &&
          e.deletedAt === null,
      );
    assert.equal(remainingTail.length, 1);
    assert.equal(remainingTail[0].id, tailSeriesEvents[0].id);
  } finally {
    store.stop();
    await controller.close();
  }
});
