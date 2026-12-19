import test from "node:test";
import assert from "node:assert/strict";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../src/types/calendar";
import {
  buildPreMeetingHudWindowOptions,
  createPreMeetingHudTracker,
  DesktopCalendarStore,
  dismissHudOccurrence,
  evaluatePreMeetingHud,
  extractConferenceUrl,
  formatCountdownTitle,
  getOriginCacheFilename,
  makeOccurrenceKey,
  markHudOccurrenceJoined,
  mergeRawEventsForDesktop,
  resolveJoinTarget,
  resolveMenuBarSnapshot,
  validateConferenceUrl,
} from "../electron/menubar";
import { projectMergedEventsForDesktopIpc } from "../src/client/workspace/workspaceHelpers";

function makeAccount(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id: "acc-1",
    email: "owner@example.com",
    displayName: "Alex",
    shortLabel: "Personal",
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: null,
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeSubCal(overrides: Partial<SubCalendarRecord> = {}): SubCalendarRecord {
  return {
    id: "cal-1",
    accountId: "acc-1",
    googleCalendarId: "primary",
    summary: "Calendar",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CalendarEventRecord> = {}): CalendarEventRecord {
  return {
    id: "ev-1",
    accountId: "acc-1",
    subCalendarId: "cal-1",
    googleEventId: "g-1",
    iCalUid: null,
    status: "confirmed",
    title: "Standup",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-11T18:14:00Z",
    endIso: "2026-12-11T18:44:00Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "owner@example.com",
    selfResponseStatus: "accepted",
    attendees: [],
    recurringEventId: null,
    etag: null,
    deletedAt: null,
    changeSeq: "1",
    updatedAt: "2026-12-11T18:00:00Z",
    ...overrides,
  };
}

test("validateConferenceUrl and extractConferenceUrl enforce HTTPS, provider allowlist, and safe parameters", () => {
  assert.equal(
    validateConferenceUrl("https://meet.google.com/abc-defg-hij?authuser=1"),
    "https://meet.google.com/abc-defg-hij?authuser=1",
  );
  assert.equal(
    validateConferenceUrl("https://us02web.zoom.us/j/123456789?pwd=xyz"),
    "https://us02web.zoom.us/j/123456789?pwd=xyz",
  );
  assert.equal(
    validateConferenceUrl("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0"),
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0",
  );
  assert.equal(
    validateConferenceUrl("https://company.webex.com/meet/alice"),
    "https://company.webex.com/meet/alice",
  );

  assert.equal(validateConferenceUrl("http://meet.google.com/abc-defg-hij"), null);
  assert.equal(validateConferenceUrl("https://meet.google.com:8443/abc-defg-hij"), null);
  assert.equal(validateConferenceUrl("https://user:pass@meet.google.com/abc-defg-hij"), null);
  assert.equal(validateConferenceUrl("https://evil.com/j/123456"), null);
  assert.equal(validateConferenceUrl("javascript:alert(1)"), null);
  assert.equal(validateConferenceUrl("file:///Applications/Calculator.app"), null);

  // Extracts from location / description when conferenceUrl is absent, stripping trailing punctuation.
  assert.equal(
    extractConferenceUrl({
      conferenceUrl: "javascript:alert(1)",
      location: "Zoom",
      description: "Join at https://zoom.us/j/99887766?pwd=abc).",
    }),
    "https://zoom.us/j/99887766?pwd=abc",
  );
});

test("mergeRawEventsForDesktop solo overrides disabled account, keeps recurring UID occurrences distinct, and merges cross-account copies", () => {
  const accPersonal = makeAccount({ id: "acc-1", email: "personal@gmail.com", shortLabel: "Personal", colorHex: "#2563EB", enabled: true });
  const accWork = makeAccount({ id: "acc-2", email: "alex@work.example", shortLabel: "Work", colorHex: "#059669", enabled: false });
  const cal1 = makeSubCal({ id: "cal-1", accountId: "acc-1" });
  const cal2 = makeSubCal({ id: "cal-2", accountId: "acc-2" });

  const sharedOcc1Personal = makeEvent({
    id: "ev-p-1",
    accountId: "acc-1",
    subCalendarId: "cal-1",
    iCalUid: "shared-series@google.com",
    title: "Weekly Sync",
    startIso: "2026-12-11T19:00:00Z",
    endIso: "2026-12-11T19:30:00Z",
    conferenceUrl: null,
  });
  const sharedOcc1Work = makeEvent({
    id: "ev-w-1",
    accountId: "acc-2",
    subCalendarId: "cal-2",
    iCalUid: "shared-series@google.com",
    title: "Weekly Sync",
    startIso: "2026-12-11T19:00:00+00:00",
    endIso: "2026-12-11T19:30:00+00:00",
    conferenceUrl: "https://meet.google.com/xyz-abcd-efg",
  });
  const sharedOcc2Work = makeEvent({
    id: "ev-w-2",
    accountId: "acc-2",
    subCalendarId: "cal-2",
    iCalUid: "shared-series@google.com",
    title: "Weekly Sync",
    startIso: "2026-12-18T19:00:00Z",
    endIso: "2026-12-18T19:30:00Z",
    conferenceUrl: "https://meet.google.com/xyz-abcd-efg",
  });

  // Normal mode hides disabled accWork.
  const normalMerged = mergeRawEventsForDesktop({
    accounts: [accPersonal, accWork],
    calendars: [cal1, cal2],
    events: [sharedOcc1Personal, sharedOcc1Work, sharedOcc2Work],
    soloAccountId: null,
  });
  assert.equal(normalMerged.length, 1);
  assert.equal(normalMerged[0].primaryAccountId, "acc-1");

  // Soloing disabled accWork shows accWork's two distinct recurring occurrences.
  const soloMerged = mergeRawEventsForDesktop({
    accounts: [accPersonal, accWork],
    calendars: [cal1, cal2],
    events: [sharedOcc1Personal, sharedOcc1Work, sharedOcc2Work],
    soloAccountId: "acc-2",
  });
  assert.equal(soloMerged.length, 2);
  assert.equal(soloMerged[0].primaryAccountId, "acc-2");
  assert.equal(soloMerged[0].conferenceUrl, "https://meet.google.com/xyz-abcd-efg");
  assert.notEqual(
    makeOccurrenceKey(soloMerged[0]),
    makeOccurrenceKey(soloMerged[1]),
  );
});

test("resolveMenuBarSnapshot formats active and upcoming countdown titles and filters declined/all-day", () => {
  const nowMs = Date.parse("2026-12-11T18:00:00Z");
  const acc = makeAccount();
  const cal = makeSubCal();

  const upcomingMerged = mergeRawEventsForDesktop({
    accounts: [acc],
    calendars: [cal],
    events: [
      makeEvent({
        id: "ev-declined",
        title: "Declined Earlier",
        startIso: "2026-12-11T18:05:00Z",
        endIso: "2026-12-11T18:30:00Z",
        selfResponseStatus: "declined",
      }),
      makeEvent({
        id: "ev-allday",
        title: "PTO",
        startIso: "2026-12-11",
        endIso: "2026-12-12",
        isAllDay: true,
        conferenceUrl: null,
      }),
      makeEvent({
        id: "ev-standup",
        title: "Standup",
        startIso: "2026-12-11T18:14:00Z",
        endIso: "2026-12-11T18:30:00Z",
      }),
    ],
  });

  const snap1 = resolveMenuBarSnapshot(upcomingMerged, nowMs);
  assert.equal(snap1.trayTitle, "14m · Standup");
  assert.equal(snap1.activeEvent, null);
  assert.equal(snap1.nextEvent?.title, "Standup");
  assert.equal(snap1.agendaItems.some((item) => item.title === "PTO"), true);
  assert.equal(snap1.agendaItems.some((item) => item.title === "Declined Earlier"), false);

  const activeMerged = mergeRawEventsForDesktop({
    accounts: [acc],
    calendars: [cal],
    events: [
      makeEvent({
        id: "ev-design",
        title: "Design Review",
        startIso: "2026-12-11T17:50:00Z",
        endIso: "2026-12-11T18:18:00Z",
      }),
    ],
  });
  const snap2 = resolveMenuBarSnapshot(activeMerged, nowMs);
  assert.equal(snap2.trayTitle, "Now · 18m left · Design Review");
  assert.equal(formatCountdownTitle("upcoming", 90 * 60_000, "Roadmap Review"), "1h 30m · Roadmap Review");
});

test("resolveJoinTarget handles global shortcut fallback and HUD exact occurrenceKey isolation", () => {
  const nowMs = Date.parse("2026-12-11T18:00:00Z");
  const acc = makeAccount();
  const cal = makeSubCal();

  const events: MergedCalendarEvent[] = mergeRawEventsForDesktop({
    accounts: [acc],
    calendars: [cal],
    events: [
      makeEvent({
        id: "ev-active",
        title: "Focus Block",
        startIso: "2026-12-11T17:30:00Z",
        endIso: "2026-12-11T18:30:00Z",
        conferenceUrl: null,
      }),
      makeEvent({
        id: "ev-next",
        title: "1:1",
        startIso: "2026-12-11T18:00:45Z",
        endIso: "2026-12-11T18:30:00Z",
        conferenceUrl: "https://meet.google.com/one-twoo-thr",
      }),
    ],
  });

  // Global shortcut skips active Focus Block (no conferenceUrl) and picks upcoming 1:1.
  const globalTarget = resolveJoinTarget(events, nowMs);
  assert.equal(globalTarget?.title, "1:1");

  // When an active meeting does have a link, HUD for an upcoming call still joins the HUD's displayed occurrence.
  const bothWithLinks = mergeRawEventsForDesktop({
    accounts: [acc],
    calendars: [cal],
    events: [
      makeEvent({
        id: "ev-active-call",
        title: "Active Call",
        startIso: "2026-12-11T17:45:00Z",
        endIso: "2026-12-11T18:15:00Z",
        conferenceUrl: "https://meet.google.com/aaa-bbbb-ccc",
      }),
      makeEvent({
        id: "ev-next-call",
        title: "Next Call",
        startIso: "2026-12-11T18:00:40Z",
        endIso: "2026-12-11T18:30:00Z",
        conferenceUrl: "https://zoom.us/j/555666777",
      }),
    ],
  });

  const tracker = createPreMeetingHudTracker();
  const hudCandidate = evaluatePreMeetingHud(bothWithLinks, tracker, nowMs);
  assert.ok(hudCandidate);
  assert.equal(hudCandidate.title, "Next Call");

  const hudTarget = resolveJoinTarget(bothWithLinks, nowMs, hudCandidate.occurrenceKey);
  assert.equal(hudTarget?.title, "Next Call");
  assert.equal(hudTarget?.conferenceUrl, "https://zoom.us/j/555666777");

  dismissHudOccurrence(tracker, hudCandidate.occurrenceKey);
  assert.equal(evaluatePreMeetingHud(bothWithLinks, tracker, nowMs), null);

  markHudOccurrenceJoined(tracker, "other-key");
  assert.equal(tracker.joinedKeys.has("other-key"), true);
});

test("DesktopCalendarStore preserves solo selection across polls, prevents pre-hydration wipe, and scopes disk cache to origin", () => {
  const acc1 = makeAccount({ id: "acc-1", enabled: true });
  const acc2 = makeAccount({ id: "acc-2", email: "work@example.com", shortLabel: "Work", colorHex: "#059669", enabled: false });
  const cal1 = makeSubCal({ id: "cal-1", accountId: "acc-1" });
  const cal2 = makeSubCal({ id: "cal-2", accountId: "acc-2" });
  const evWork = makeEvent({
    id: "ev-work",
    accountId: "acc-2",
    subCalendarId: "cal-2",
    title: "Work Sync",
    conferenceUrl: "https://zoom.us/j/111222333",
  });

  const store = new DesktopCalendarStore("https://cal.example.com");
  store.applyPollBootstrap({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [evWork],
    cursor: "10",
    serverTimeIso: "2026-12-11T18:00:00Z",
  });

  // Pre-hydration renderer sync with empty events must not wipe polled events, while preserving solo.
  store.applyRendererSync({
    origin: "https://cal.example.com",
    documentId: "doc-1",
    isHydrated: false,
    revision: 1,
    serverCursor: null,
    soloAccountId: "acc-2",
    events: [],
    mergedEvents: [],
  });
  assert.equal(store.getSoloAccountId(), "acc-2");
  assert.equal(store.getEffectiveMergedEvents().length, 1);
  assert.equal(store.getEffectiveMergedEvents()[0].title, "Work Sync");

  // Pending poll arrives later: soloAccountId stays acc-2, new event merges for acc-2.
  const evWork2 = makeEvent({
    id: "ev-work-2",
    accountId: "acc-2",
    subCalendarId: "cal-2",
    title: "Work Followup",
    startIso: "2026-12-11T19:00:00Z",
    endIso: "2026-12-11T19:30:00Z",
  });
  store.applyPollDeltas({
    accounts: [],
    calendars: [],
    events: [evWork2],
    deletedEventIds: [],
    cursor: "11",
    resetRequired: false,
    serverTimeIso: "2026-12-11T18:01:00Z",
  });
  assert.equal(store.getSoloAccountId(), "acc-2");
  assert.equal(store.getEffectiveMergedEvents().length, 2);

  // Stale revision on same document is rejected.
  const staleRes = store.applyRendererSync({
    documentId: "doc-1",
    isHydrated: true,
    revision: 0,
    serverCursor: "11",
    soloAccountId: null,
  });
  assert.equal(staleRes.accepted, false);
  assert.equal(store.getSoloAccountId(), "acc-2");

  // Origin-scoped disk snapshot refuses importing across mismatched origins.
  const snapshot = store.exportDiskSnapshot("2026-12-11T18:02:00Z");
  const otherStore = new DesktopCalendarStore("http://localhost:3141");
  assert.equal(otherStore.importDiskSnapshot(snapshot), false);
  assert.notEqual(
    getOriginCacheFilename("https://cal.example.com"),
    getOriginCacheFilename("http://localhost:3141"),
  );

  const sameOriginStore = new DesktopCalendarStore("https://cal.example.com");
  assert.equal(sameOriginStore.importDiskSnapshot(snapshot), true);
  assert.equal(sameOriginStore.getCursor(), "11");

  // Hydrated syncState omitting accounts before first poll completes still retains soloAccountId until bootstrap arrives.
  const coldStore = new DesktopCalendarStore("https://cal.example.com");
  coldStore.applyRendererSync({
    documentId: "doc-cold",
    isHydrated: true,
    revision: 1,
    serverCursor: null,
    soloAccountId: "acc-2",
  });
  assert.equal(coldStore.getSoloAccountId(), "acc-2");
  coldStore.applyPollBootstrap({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [evWork],
    cursor: "1",
    serverTimeIso: "2026-12-11T18:00:00Z",
  });
  assert.equal(coldStore.getSoloAccountId(), "acc-2");
  assert.equal(coldStore.getEffectiveMergedEvents().length, 1);

  // Late poll carrying an older cursor (11 after 12) or wrong generation must be discarded without restoring deleted events.
  const delApply = store.applyPollDeltas({
    accounts: [],
    calendars: [],
    events: [],
    deletedEventIds: ["ev-work-2"],
    cursor: "12",
    resetRequired: false,
    serverTimeIso: "2026-12-11T18:03:00Z",
  });
  assert.equal(delApply.applied, true);
  assert.equal(store.getCursor(), "12");
  assert.equal(store.getEffectiveMergedEvents().some((e) => e.primaryEventId === "ev-work-2"), false);

  const latePollRes = store.applyPollDeltas({
    accounts: [],
    calendars: [],
    events: [evWork2],
    deletedEventIds: [],
    cursor: "11",
    resetRequired: false,
    serverTimeIso: "2026-12-11T18:01:00Z",
  });
  assert.equal(latePollRes.applied, false);
  assert.equal(store.getCursor(), "12");
  assert.equal(store.getEffectiveMergedEvents().some((e) => e.primaryEventId === "ev-work-2"), false);

  // Delayed renderer sync with older serverCursor=11 keeps local soloAccountId/enabled overrides but discards stale event rows.
  store.applyRendererSync({
    documentId: "doc-1",
    isHydrated: true,
    revision: 5,
    serverCursor: "11",
    soloAccountId: "acc-1",
    accounts: [{ ...acc1, enabled: true }, acc2],
    calendars: [cal1, cal2],
    events: [evWork2],
  });
  assert.equal(store.getSoloAccountId(), "acc-1");
  assert.equal(store.getEffectiveMergedEvents().some((e) => e.primaryEventId === "ev-work-2"), false);

  // Poll started before an origin switch must be rejected by expectedGeneration.
  const oldGen = store.getOriginGeneration();
  store.setOrigin("https://second.example.com");
  const crossOriginPoll = store.applyPollBootstrap(
    {
      accounts: [acc1],
      calendars: [cal1],
      events: [evWork],
      cursor: "50",
      serverTimeIso: "2026-12-11T18:04:00Z",
    },
    { expectedGeneration: oldGen },
  );
  assert.equal(crossOriginPoll.applied, false);
  assert.equal(store.getCursor(), null);
  assert.equal(store.getEffectiveMergedEvents().length, 0);
});

test("getInvitedMergedEvents keeps invited meetings + own self-created appointments, collapses cross-account duplicates, and excludes teammate/feed events", () => {
  const nowMs = Date.parse("2026-12-11T22:03:00Z");
  const accWork = makeAccount({ id: "acc-work", email: "alex@acme.example", shortLabel: "Work", enabled: true });
  const accPersonal = makeAccount({ id: "acc-pers", email: "alex.personal@gmail.com", shortLabel: "Personal", enabled: true });

  const calWorkPrimary = makeSubCal({ id: "cal-work", accountId: "acc-work", primary: true });
  const calTeammateShared = makeSubCal({
    id: "cal-teammate",
    accountId: "acc-work",
    googleCalendarId: "teammate@acme.example",
    summary: "teammate@acme.example",
    primary: false,
    accessRole: "reader",
  });
  const calPersPrimary = makeSubCal({ id: "cal-pers", accountId: "acc-pers", primary: true });
  const calSportsFeed = makeSubCal({
    id: "cal-sports",
    accountId: "acc-pers",
    googleCalendarId: "sports@import.calendar.google.com",
    summary: "Metro United FC",
    primary: false,
    accessRole: "reader",
  });

  // 1. Subscribed teammate meeting where Google marked the teammate `self: true` (not the owner) -> must BE excluded
  const teammateOnly = makeEvent({
    id: "ev-teammate-only",
    accountId: "acc-work",
    subCalendarId: "cal-teammate",
    title: "Campaign Planning",
    startIso: "2026-12-11T22:15:00Z",
    endIso: "2026-12-11T22:30:00Z",
    organizerEmail: "coordinator@acme.example",
    selfResponseStatus: "accepted",
    attendees: [
      { email: "coordinator@acme.example", organizer: true, responseStatus: "accepted" },
      { email: "teammate@acme.example", self: true, responseStatus: "accepted" },
    ],
  });

  // 2. Teammate 0-attendee solo reminder + subscribed sports schedule block -> must BE excluded
  const teammateSoloReminder = makeEvent({
    id: "ev-teammate-bill",
    accountId: "acc-work",
    subCalendarId: "cal-teammate",
    title: "Pay monthly utility bill (Auto-pay)",
    startIso: "2026-12-11T21:30:00Z",
    endIso: "2026-12-11T22:00:00Z",
    organizerEmail: "teammate@acme.example",
    attendees: [],
  });
  const sportsGame = makeEvent({
    id: "ev-sports",
    accountId: "acc-pers",
    subCalendarId: "cal-sports",
    title: "City Rovers at Metro United",
    startIso: "2026-12-11T22:20:00Z",
    endIso: "2026-12-11T23:50:00Z",
    organizerEmail: "sports@import.calendar.google.com",
    attendees: [],
  });

  // 3. Owner's own 0-attendee personal appointment ("Vision checkup") duplicated across Personal & Work with 2 iCalUids -> must BE included once
  const visionPersonal = makeEvent({
    id: "ev-vision-pers",
    accountId: "acc-pers",
    subCalendarId: "cal-pers",
    iCalUid: "uid-vision-personal@google.com",
    title: "Vision checkup",
    startIso: "2026-12-11T22:30:00Z",
    endIso: "2026-12-11T23:00:00Z",
    organizerEmail: "alex.personal@gmail.com",
    selfResponseStatus: null,
    attendees: [],
  });
  const visionWorkCopy = makeEvent({
    id: "ev-vision-work",
    accountId: "acc-work",
    subCalendarId: "cal-work",
    iCalUid: "uid-vision-work-copy@google.com",
    title: "Vision checkup",
    startIso: "2026-12-11T22:30:00Z",
    endIso: "2026-12-11T23:00:00Z",
    organizerEmail: "alex@acme.example",
    selfResponseStatus: null,
    attendees: [],
  });

  // 4. Real meeting owner is invited to on work email at the same 22:30Z slot -> must BE included
  const realInvite = makeEvent({
    id: "ev-release",
    accountId: "acc-work",
    subCalendarId: "cal-work",
    title: "Ship quarterly release package",
    startIso: "2026-12-11T22:30:00Z",
    endIso: "2026-12-11T23:00:00Z",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    organizerEmail: "lead@acme.example",
    selfResponseStatus: "accepted",
    attendees: [
      { email: "lead@acme.example", organizer: true, responseStatus: "accepted" },
      { email: "alex@acme.example", self: true, responseStatus: "accepted" },
    ],
  });

  // 5. Meeting owner declined -> must BE excluded
  const declinedInvite = makeEvent({
    id: "ev-declined-self",
    accountId: "acc-pers",
    subCalendarId: "cal-pers",
    title: "Declined Intro",
    startIso: "2026-12-11T22:10:00Z",
    endIso: "2026-12-11T22:25:00Z",
    selfResponseStatus: "declined",
    attendees: [
      { email: "someone@example.com", organizer: true, responseStatus: "accepted" },
      { email: "alex.personal@gmail.com", self: true, responseStatus: "declined" },
    ],
  });

  const store = new DesktopCalendarStore("https://calendar.example.com");
  store.applyPollBootstrap({
    accounts: [accWork, accPersonal],
    calendars: [calWorkPrimary, calTeammateShared, calPersPrimary, calSportsFeed],
    events: [
      teammateOnly,
      teammateSoloReminder,
      sportsGame,
      visionPersonal,
      visionWorkCopy,
      realInvite,
      declinedInvite,
    ],
    cursor: "100",
    serverTimeIso: "2026-12-11T22:03:00Z",
  });

  const invited = store.getInvitedMergedEvents();
  assert.deepEqual(
    invited.map((e) => e.title),
    ["Ship quarterly release package", "Vision checkup"],
  );
  const snap = resolveMenuBarSnapshot(invited, nowMs, {
    ownEmails: ["alex@acme.example", "alex.personal@gmail.com"],
  });
  assert.equal(snap.trayTitle, "27m · Ship quarterly r… / Vision checkup");
  assert.equal(snap.joinTarget?.title, "Ship quarterly release package");

  // Soloing Personal keeps Personal's Vision checkup while hiding Work's release invite.
  store.applyRendererSync({
    documentId: "doc-solo",
    revision: 1,
    isHydrated: true,
    serverCursor: "100",
    soloAccountId: "acc-pers",
    accounts: [accWork, accPersonal],
  });
  assert.deepEqual(
    store.getInvitedMergedEvents().map((e) => e.title),
    ["Vision checkup"],
  );
});

test("resolveMenuBarSnapshot prioritizes Accepted > Maybe > Unresponded, renders dual titles + (+N) on conflicts, and surfaces all overlapping joinTargets", () => {
  const nowMs = Date.parse("2026-12-11T18:48:00Z");
  const accWork = makeAccount({ id: "acc-work", email: "alex@acme.example", shortLabel: "Work", enabled: true });
  const accPers = makeAccount({ id: "acc-pers", email: "alex.personal@gmail.com", shortLabel: "Personal", enabled: true });
  const calWork = makeSubCal({ id: "cal-work", accountId: "acc-work" });
  const calPers = makeSubCal({ id: "cal-pers", accountId: "acc-pers" });

  // Unresponded invite with Zoom link at 19:00Z
  const unrespondedCall = makeEvent({
    id: "ev-unresp",
    accountId: "acc-pers",
    subCalendarId: "cal-pers",
    title: "Vendor Pitch",
    startIso: "2026-12-11T19:00:00Z",
    endIso: "2026-12-11T19:30:00Z",
    conferenceUrl: "https://zoom.us/j/111111111",
    selfResponseStatus: "needsAction",
    attendees: [{ email: "alex.personal@gmail.com", self: true, responseStatus: "needsAction" }],
  });

  // Accepted invite with Meet link at exact same 19:00Z
  const acceptedCall = makeEvent({
    id: "ev-acc",
    accountId: "acc-work",
    subCalendarId: "cal-work",
    title: "Investor Sync",
    startIso: "2026-12-11T19:00:00Z",
    endIso: "2026-12-11T19:45:00Z",
    conferenceUrl: "https://meet.google.com/inv-sync-now",
    selfResponseStatus: "accepted",
    attendees: [{ email: "alex@acme.example", self: true, responseStatus: "accepted" }],
  });

  // Tentative staggered overlap starting 19:15Z (inside Investor Sync's 19:00–19:45Z block)
  const staggeredMaybe = makeEvent({
    id: "ev-maybe",
    accountId: "acc-work",
    subCalendarId: "cal-work",
    title: "Design Check",
    startIso: "2026-12-11T19:15:00Z",
    endIso: "2026-12-11T19:45:00Z",
    conferenceUrl: "https://meet.google.com/des-chk-now",
    selfResponseStatus: "tentative",
    attendees: [{ email: "alex@acme.example", self: true, responseStatus: "tentative" }],
  });

  const mergedTwo = mergeRawEventsForDesktop({
    accounts: [accWork, accPers],
    calendars: [calWork, calPers],
    events: [unrespondedCall, acceptedCall],
  });

  const ownEmails = ["alex@acme.example", "alex.personal@gmail.com"];
  const snapTwo = resolveMenuBarSnapshot(mergedTwo, nowMs, { ownEmails });
  // Accepted wins over Unresponded even though Accepted ends later (19:45 vs 19:30), and both titles appear side-by-side.
  assert.equal(snapTwo.trayTitle, "12m · Investor Sync / Vendor Pitch");
  assert.equal(snapTwo.joinTarget?.title, "Investor Sync");
  assert.deepEqual(
    snapTwo.joinTargets.map((t) => t.title),
    ["Investor Sync", "Vendor Pitch"],
  );

  // Adding the 19:15Z staggered overlap appends (+1) and includes all 3 joinable overlapping calls.
  const mergedWithStagger = mergeRawEventsForDesktop({
    accounts: [accWork, accPers],
    calendars: [calWork, calPers],
    events: [unrespondedCall, acceptedCall, staggeredMaybe],
  });
  const snapThree = resolveMenuBarSnapshot(mergedWithStagger, nowMs, { ownEmails });
  assert.equal(snapThree.trayTitle, "12m · Investor Sync / Vendor Pitch (+1)");
  assert.deepEqual(
    snapThree.joinTargets.map((t) => t.title),
    ["Investor Sync", "Vendor Pitch", "Design Check"],
  );

  // Single upcoming meeting with a later staggered overlap shows `Title (+1)`
  const mergedSinglePlusStagger = mergeRawEventsForDesktop({
    accounts: [accWork, accPers],
    calendars: [calWork, calPers],
    events: [acceptedCall, staggeredMaybe],
  });
  const snapStaggerOnly = resolveMenuBarSnapshot(mergedSinglePlusStagger, nowMs, { ownEmails });
  assert.equal(snapStaggerOnly.trayTitle, "12m · Investor Sync (+1)");
});

test("DesktopCalendarStore enforces auth-lock generation fence against stale polls and renderer syncs, and detects unchanged deltas", () => {
  const origin = "https://calendar.example.com";
  const store = new DesktopCalendarStore(origin);
  const acc = makeAccount({ id: "acc-1", email: "owner@example.com" });
  const cal = makeSubCal({ id: "cal-1", accountId: "acc-1" });
  const evt = makeEvent({ id: "ev-1", accountId: "acc-1", subCalendarId: "cal-1" });

  store.applyPollBootstrap({
    accounts: [acc],
    calendars: [cal],
    events: [evt],
    cursor: "42",
    serverTimeIso: "2026-12-18T18:00:00.000Z",
  });

  const noopDelta = store.applyPollDeltas(
    {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "42",
      resetRequired: false,
      serverTimeIso: "2026-12-18T18:01:00.000Z",
    },
    { expectedGeneration: store.getOriginGeneration(), expectedSinceCursor: "42" },
  );
  assert.deepEqual(noopDelta, { applied: true, resetRequired: false, changed: false });

  const preLockGen = store.getOriginGeneration();
  store.clearForAuthLock();
  const lockedGen = store.getOriginGeneration();
  assert.equal(store.isAuthLocked(), true);
  assert.equal(lockedGen, preLockGen + 1);

  // Repeated clearForAuthLock while already empty & locked does not double-bump generation.
  store.clearForAuthLock();
  assert.equal(store.getOriginGeneration(), lockedGen);

  // Stale in-flight poll captured before clearForAuthLock cannot repopulate revoked data.
  const staleBoot = store.applyPollBootstrap(
    {
      accounts: [acc],
      calendars: [cal],
      events: [evt],
      cursor: "43",
      serverTimeIso: "2026-12-18T18:02:00.000Z",
    },
    { expectedGeneration: preLockGen },
  );
  assert.equal(staleBoot.applied, false);
  assert.equal(store.getEffectiveMergedEvents().length, 0);

  // Unverified renderer snapshot while authLocked is rejected until unlockAuth() or authenticated poll.
  const rejectedRenderer = store.applyRendererSync({
    origin,
    documentId: "doc-locked",
    revision: 1,
    isHydrated: true,
    authRequired: false,
    serverCursor: "43",
    soloAccountId: null,
    accounts: [acc],
    calendars: [cal],
    events: [evt],
  });
  assert.equal(rejectedRenderer.accepted, false);
  assert.equal(store.getEffectiveMergedEvents().length, 0);

  store.unlockAuth();
  assert.equal(store.isAuthLocked(), false);
  const acceptedAfterUnlock = store.applyRendererSync({
    origin,
    documentId: "doc-locked",
    revision: 2,
    isHydrated: true,
    authRequired: false,
    serverCursor: "43",
    soloAccountId: null,
    accounts: [acc],
    calendars: [cal],
    events: [evt],
  });
  assert.equal(acceptedAfterUnlock.accepted, true);
  assert.equal(store.getEffectiveMergedEvents().length, 1);
});

test("projectMergedEventsForDesktopIpc drops old history, keeps +200d join fallbacks, pre-extracts conference URLs, and trims guest lists safely", () => {
  const nowMs = Date.parse("2026-12-18T18:00:00.000Z");
  const acc = makeAccount({ id: "acc-1", email: "owner@example.com" });
  const cal = makeSubCal({ id: "cal-1", accountId: "acc-1" });

  const oldEnded = makeEvent({
    id: "ev-old",
    title: "Last Week Call",
    startIso: "2026-12-10T18:00:00.000Z",
    endIso: "2026-12-10T19:00:00.000Z",
  });
  const largeInvitedToday = makeEvent({
    id: "ev-today-large",
    title: "All-Hands",
    startIso: "2026-12-18T19:00:00.000Z",
    endIso: "2026-12-18T20:00:00.000Z",
    conferenceUrl: null,
    description: "Agenda doc https://docs.google.com/document/d/123 and call https://zoom.us/j/987654321.",
    attendees: [
      { email: "owner@example.com", self: true, responseStatus: "accepted" },
      ...Array.from({ length: 30 }, (_, i) => ({
        email: `guest${i}@company.test`,
        responseStatus: "accepted" as const,
      })),
    ],
  });
  const uninvitedTeamEvent = makeEvent({
    id: "ev-uninvited",
    title: "Other Team Standup",
    organizerEmail: "owner@example.com",
    startIso: "2026-12-18T18:15:00.000Z",
    endIso: "2026-12-18T18:45:00.000Z",
    attendees: Array.from({ length: 10 }, (_, i) => ({
      email: `teammate${i}@company.test`,
      responseStatus: "accepted" as const,
    })),
  });
  const distantJoinFallback = makeEvent({
    id: "ev-distant-join",
    title: "Q3 Planning",
    startIso: "2027-07-10T18:00:00.000Z",
    endIso: "2027-07-10T19:00:00.000Z",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    attendees: [{ email: "owner@example.com", self: true, responseStatus: "accepted" }],
  });

  const fullMerged = mergeRawEventsForDesktop({
    accounts: [acc],
    calendars: [cal],
    events: [oldEnded, largeInvitedToday, uninvitedTeamEvent, distantJoinFallback],
  });
  const projected = projectMergedEventsForDesktopIpc(fullMerged, nowMs, [acc]);

  assert.equal(projected.some((e) => e.primaryEventId === "ev-old"), false);
  const projectedToday = projected.find((e) => e.primaryEventId === "ev-today-large")!;
  assert.equal(projectedToday.conferenceUrl, "https://zoom.us/j/987654321");
  assert.equal(projectedToday.description, null);
  assert.equal(projectedToday.attendees.length, 1);

  // Uninvited multi-guest event keeps 1 sentinel guest so it is not misclassified as a 0-attendee self appointment.
  const storeFull = new DesktopCalendarStore("https://calendar.example.com");
  storeFull.applyRendererSync({
    origin: "https://calendar.example.com",
    documentId: "d1",
    revision: 1,
    isHydrated: true,
    serverCursor: "10",
    soloAccountId: null,
    accounts: [acc],
    calendars: [cal],
    mergedEvents: fullMerged,
  });

  const storeProjected = new DesktopCalendarStore("https://calendar.example.com");
  storeProjected.applyRendererSync({
    origin: "https://calendar.example.com",
    documentId: "d2",
    revision: 1,
    isHydrated: true,
    serverCursor: "10",
    soloAccountId: null,
    accounts: [acc],
    calendars: [cal],
    mergedEvents: projected,
  });

  assert.deepEqual(
    storeProjected.getInvitedMergedEvents().map((e) => e.primaryEventId),
    ["ev-today-large", "ev-distant-join"],
  );
  const snapFull = resolveMenuBarSnapshot(storeFull.getInvitedMergedEvents(), nowMs, {
    ownEmails: [acc.email],
  });
  const snapProj = resolveMenuBarSnapshot(storeProjected.getInvitedMergedEvents(), nowMs, {
    ownEmails: [acc.email],
  });
  assert.equal(snapProj.trayTitle, snapFull.trayTitle);
  assert.equal(snapProj.joinTarget?.conferenceUrl, "https://zoom.us/j/987654321");

  // Also verify >30d distant meeting remains reachable as joinTarget fallback when nearer meeting has no link.
  const distantOnly = projected.filter((e) => e.primaryEventId === "ev-distant-join");
  const distantTarget = resolveJoinTarget(distantOnly, nowMs, null, { ownEmails: [acc.email] });
  assert.equal(distantTarget?.conferenceUrl, "https://meet.google.com/abc-defg-hij");

  // Verify both reset orderings (Electron-first and Renderer-first) never redisplay withdrawn events.
  const resetStoreA = new DesktopCalendarStore("https://calendar.example.com");
  resetStoreA.applyPollBootstrap({
    accounts: [acc],
    calendars: [cal],
    events: [largeInvitedToday],
    cursor: "100",
    serverTimeIso: "2026-12-18T18:00:00.000Z",
  });
  resetStoreA.applyPollDeltas({
    accounts: [],
    calendars: [],
    events: [],
    deletedEventIds: [],
    cursor: "105",
    resetRequired: true,
    serverTimeIso: "2026-12-18T18:01:00.000Z",
  });
  // Stale renderer snapshot at pre-reset cursor 100 arriving while Electron awaits bootstrap is rejected.
  const staleRendererDuringReset = resetStoreA.applyRendererSync({
    origin: "https://calendar.example.com",
    documentId: "doc-r1",
    revision: 1,
    isHydrated: true,
    serverCursor: "100",
    soloAccountId: null,
    accounts: [acc],
    calendars: [cal],
    mergedEvents: projected,
  });
  assert.equal(staleRendererDuringReset.accepted, false);
  assert.equal(resetStoreA.getEffectiveMergedEvents().length, 0);

  // Renderer-first reset (`resetPending: true`) withdraws Electron's polled events immediately too.
  const resetStoreB = new DesktopCalendarStore("https://calendar.example.com");
  resetStoreB.applyPollBootstrap({
    accounts: [acc],
    calendars: [cal],
    events: [largeInvitedToday],
    cursor: "100",
    serverTimeIso: "2026-12-18T18:00:00.000Z",
  });
  const rendererResetAccepted = resetStoreB.applyRendererSync({
    origin: "https://calendar.example.com",
    documentId: "doc-r2",
    revision: 1,
    isHydrated: false,
    resetPending: true,
    serverCursor: null,
    soloAccountId: null,
    accounts: [],
    calendars: [],
    mergedEvents: [],
  });
  assert.equal(rendererResetAccepted.accepted, true);
  assert.equal(resetStoreB.getEffectiveMergedEvents().length, 0);
});

test("buildPreMeetingHudWindowOptions creates a non-activating, non-focusable panel on macOS that accepts the first click", () => {
  const macOpts = buildPreMeetingHudWindowOptions({
    platform: "darwin",
    preloadPath: "/app/electron/hud-preload.cjs",
  });
  assert.equal(macOpts.type, "panel");
  assert.equal(macOpts.focusable, false);
  assert.equal(macOpts.acceptFirstMouse, true);
  assert.equal(macOpts.hiddenInMissionControl, true);
  assert.equal(macOpts.alwaysOnTop, true);
  assert.equal(macOpts.fullscreenable, false);
  assert.equal(macOpts.skipTaskbar, true);
  assert.equal(macOpts.show, false);
  assert.equal(macOpts.webPreferences.preload, "/app/electron/hud-preload.cjs");
  assert.equal(macOpts.webPreferences.sandbox, true);
  assert.equal(macOpts.webPreferences.contextIsolation, true);
  assert.equal(macOpts.webPreferences.nodeIntegration, false);

  // Non-macOS omits macOS-only panel/Mission Control flags while staying non-focusable.
  const linuxOpts = buildPreMeetingHudWindowOptions({
    platform: "linux",
    preloadPath: "/app/electron/hud-preload.cjs",
  });
  assert.equal(linuxOpts.type, undefined);
  assert.equal(linuxOpts.hiddenInMissionControl, undefined);
  assert.equal(linuxOpts.focusable, false);
  assert.equal(linuxOpts.acceptFirstMouse, true);
});
