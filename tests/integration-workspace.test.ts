import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../src/types/calendar";
import { DavecalWorkspace } from "../src/components/DavecalWorkspace";
import { getParticipationKey } from "../src/components/EventPopover";
import { mergeCrossAccountEvents } from "../src/client/accounts";
import { buildDateRange } from "../src/client/layout";
import { getZonedDateParts } from "../src/client/keyboard/dates";
import {
  addEditFormAttendees,
  buildChangedUpdatePayload,
  buildOptimisticEditedAttendees,
  createEditFormState,
  filterEventsForActiveHorizon,
  findSiblingCachedEventRecords,
  parseAttendeeEmailTokens,
  removeEditFormAttendee,
  resolveDefaultWriteAccountId,
  resolveEventAnchorDate,
  resolveTargetParticipationFailClosed,
  shouldAdvanceHorizonOnDayRollover,
  shouldScrollCurrentTimeOnAppView,
  shouldTriggerIdleBuildReload,
  toggleEditFormAllDay,
  updateEditFormEndLocal,
  updateEditFormStartLocal,
} from "../src/client/workspace/workspaceHelpers";
import { createDbClient } from "../src/server/db/client";
import { upsertConnectedGoogleAccount } from "../src/server/google/oauth";
import { upsertNormalizedGoogleEvent } from "../src/server/sync/engine";
import { generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";
import { updateCalendarEvent } from "../src/server/writeback";
import {
  DesktopCalendarStore,
  resolveMenuBarSnapshot,
} from "../electron/menubar";

const ACCOUNT_A: AccountRecord = {
  id: "acc-a",
  email: "personal@gmail.com",
  displayName: "Personal",
  shortLabel: "Personal",
  colorHex: "#2563EB",
  enabled: true,
  lastSyncedAt: "2026-12-11T18:00:00.000Z",
  syncError: null,
  changeSeq: "10",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-11T18:00:00.000Z",
};

const ACCOUNT_B: AccountRecord = {
  id: "acc-b",
  email: "alex@acme.example",
  displayName: "Acme Workspace",
  shortLabel: "Acme",
  colorHex: "#059669",
  enabled: true,
  lastSyncedAt: "2026-12-11T18:00:00.000Z",
  syncError: null,
  changeSeq: "11",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-11T18:00:00.000Z",
};

const CAL_A: SubCalendarRecord = {
  id: "cal-a",
  accountId: "acc-a",
  googleCalendarId: "personal@gmail.com",
  summary: "Personal",
  primary: true,
  accessRole: "owner",
  visible: true,
  muted: false,
  timeZone: "America/Los_Angeles",
  changeSeq: "12",
  updatedAt: "2026-12-11T18:00:00.000Z",
};

const CAL_B: SubCalendarRecord = {
  id: "cal-b",
  accountId: "acc-b",
  googleCalendarId: "alex@acme.example",
  summary: "Acme Workspace",
  primary: true,
  accessRole: "owner",
  visible: true,
  muted: false,
  timeZone: "America/Los_Angeles",
  changeSeq: "13",
  updatedAt: "2026-12-11T18:00:00.000Z",
};

function makeEvent(overrides: Partial<CalendarEventRecord> & { id: string; accountId: string; subCalendarId: string }): CalendarEventRecord {
  return {
    googleEventId: `g-${overrides.id}`,
    iCalUid: null,
    status: "confirmed",
    title: "Meeting",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-11T18:00:00.000Z",
    endIso: "2026-12-11T19:00:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "personal@gmail.com",
    selfResponseStatus: "accepted",
    attendees: [],
    recurringEventId: null,
    etag: `"etag-${overrides.id}"`,
    deletedAt: null,
    changeSeq: "20",
    updatedAt: "2026-12-11T18:00:00.000Z",
    ...overrides,
  };
}

test("DavecalWorkspace renders unified toolbar, AccountBar, and CalendarGrid deterministically via SSR", () => {
  const html = renderToStaticMarkup(React.createElement(DavecalWorkspace));
  assert.ok(html.includes("davecal"), "renders app header");
  assert.ok(html.includes("Unified calendar grid"), "renders CalendarGrid section");
  assert.ok(html.includes("Today"), "renders Today navigation control");
  assert.ok(html.includes("Slots"), "renders Slots mode toggle");
});

test("fail-closed target participation refuses Delete/Edit fallback when selected copy disappears on sync", () => {
  const evA = makeEvent({
    id: "ev-a",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    iCalUid: "shared-uid@google.com",
    title: "Shared Invite",
  });
  const evB = makeEvent({
    id: "ev-b",
    accountId: "acc-b",
    subCalendarId: "cal-b",
    iCalUid: "shared-uid@google.com",
    title: "Shared Invite",
  });

  const beforeSync = mergeCrossAccountEvents({
    events: [evA, evB],
    accounts: [ACCOUNT_A, ACCOUNT_B],
    calendars: [CAL_A, CAL_B],
  });
  assert.equal(beforeSync.length, 1);
  const partB = beforeSync[0].participations.find((p) => p.accountId === "acc-b")!;
  const pinnedKeyB = getParticipationKey(partB);

  // Sync removes Account B's copy, leaving only Account A's copy on the merged card.
  const afterSync = mergeCrossAccountEvents({
    events: [evA],
    accounts: [ACCOUNT_A, ACCOUNT_B],
    calendars: [CAL_A, CAL_B],
  });
  assert.equal(afterSync.length, 1);

  const resolvedAfterRemoval = resolveTargetParticipationFailClosed(
    afterSync[0],
    pinnedKeyB,
  );
  assert.equal(
    resolvedAfterRemoval,
    null,
    "must fail closed instead of targeting Account A when Account B's pinned copy vanished",
  );
});

test("editing Account B loads Account B's record and writes only changed fields to real Postgres", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();
  try {
    const { account: accA } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-a",
      email: ACCOUNT_A.email,
      displayName: ACCOUNT_A.displayName,
      refreshToken: "rt-a",
      envelopeKey,
    });
    const { account: accB } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-b",
      email: ACCOUNT_B.email,
      displayName: ACCOUNT_B.displayName,
      refreshToken: "rt-b",
      envelopeKey,
    });

    const calResA = await db.query<{ id: string }>(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES ('cal-db-a', $1, 'personal@gmail.com', 'Personal', true, 'owner', true, false, 'America/Los_Angeles', nextval('global_change_seq'))
       RETURNING id`,
      [accA.id],
    );
    const calResB = await db.query<{ id: string }>(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES ('cal-db-b', $1, 'alex@acme.example', 'Acme', true, 'owner', true, false, 'America/Los_Angeles', nextval('global_change_seq'))
       RETURNING id`,
      [accB.id],
    );

    const savedA = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accA.id,
        accountEmail: accA.email,
        subCalendarId: calResA.rows[0].id,
        calendarTimeZone: "America/Los_Angeles",
        item: {
          id: "g-shared-a",
          iCalUID: "shared-123@google.com",
          status: "confirmed",
          summary: "Account A Title",
          description: "Private description owned by Account A",
          location: "Room A",
          etag: '"etag-a-1"',
          start: { dateTime: "2026-12-11T18:00:00.000Z" },
          end: { dateTime: "2026-12-11T19:00:00.000Z" },
        },
      }),
    );

    const savedB = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accB.id,
        accountEmail: accB.email,
        subCalendarId: calResB.rows[0].id,
        calendarTimeZone: "America/Los_Angeles",
        item: {
          id: "g-shared-b",
          iCalUID: "shared-123@google.com",
          status: "confirmed",
          summary: "Account B Custom Title",
          description: "Confidential Account B notes",
          location: "Room B",
          etag: '"etag-b-1"',
          start: { dateTime: "2026-12-11T18:00:00.000Z" },
          end: { dateTime: "2026-12-11T19:00:00.000Z" },
        },
      }),
    );

    const merged = mergeCrossAccountEvents({
      events: [savedA, savedB],
      accounts: [accA, accB],
      calendars: [
        { ...CAL_A, id: calResA.rows[0].id, accountId: accA.id },
        { ...CAL_B, id: calResB.rows[0].id, accountId: accB.id },
      ],
    });
    assert.equal(merged.length, 1);

    const partB = merged[0].participations.find((p) => p.accountId === accB.id)!;
    const formState = createEditFormState({
      modalEpoch: 1,
      event: merged[0],
      participation: partB,
      rawRecord: savedB,
      timeZone: "America/Los_Angeles",
    })!;

    // Form must load B's own title and description, never A's merged primary copy.
    assert.equal(formState.title, "Account B Custom Title");
    assert.equal(formState.description, "Confidential Account B notes");

    // Saving without changing any field sends no PATCH at all.
    const unchangedDiff = buildChangedUpdatePayload(formState, "America/Los_Angeles");
    assert.deepEqual(unchangedDiff, { changed: false });

    // Editing only B's location emits a minimal PATCH { location } and preserves B's description in Postgres.
    const editedForm = { ...formState, location: "Updated Room B" };
    const locationDiff = buildChangedUpdatePayload(editedForm, "America/Los_Angeles");
    assert.ok("changed" in locationDiff && locationDiff.changed);
    assert.deepEqual(locationDiff.payload, { location: "Updated Room B" });

    let patchedBodySentToGoogle: Record<string, unknown> | null = null;
    const fakeGoogleFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok-b", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      patchedBodySentToGoogle = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "g-shared-b",
          iCalUID: "shared-123@google.com",
          status: "confirmed",
          summary: "Account B Custom Title",
          description: "Confidential Account B notes",
          location: patchedBodySentToGoogle.location ?? "Room B",
          etag: '"etag-b-2"',
          start: { dateTime: "2026-12-11T18:00:00.000Z" },
          end: { dateTime: "2026-12-11T19:00:00.000Z" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await updateCalendarEvent(db, savedB.id, locationDiff.payload, {
      expectedEtag: savedB.etag,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: fakeGoogleFetch,
    });

    assert.deepEqual(patchedBodySentToGoogle, { location: "Updated Room B" });
    assert.equal(result.event.description, "Confidential Account B notes");
    assert.equal(result.event.title, "Account B Custom Title");
    assert.equal(result.event.location, "Updated Room B");
  } finally {
    await db.close();
  }
});

test("filterEventsForActiveHorizon scopes keyboard navigation strictly to the rendered grid horizon", () => {
  const weekRange = buildDateRange({
    mode: "week",
    anchorDate: new Date("2026-12-11T18:00:00.000Z"),
    timeZone: "America/Los_Angeles",
  });

  const inWeek = makeEvent({
    id: "ev-in-week",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    startIso: "2026-12-11T18:00:00.000Z",
    endIso: "2026-12-11T19:00:00.000Z",
  });
  const fortyDaysEarlier = makeEvent({
    id: "ev-old",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    startIso: "2026-11-01T18:00:00.000Z",
    endIso: "2026-11-01T19:00:00.000Z",
  });

  const merged = mergeCrossAccountEvents({
    events: [inWeek, fortyDaysEarlier],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const visible = filterEventsForActiveHorizon(merged, weekRange);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].primaryEventId, "ev-in-week");
});

test("DesktopCalendarStore wipes cached meeting titles immediately when authRequired lock arrives", () => {
  const store = new DesktopCalendarStore("http://127.0.0.1:3141");
  const secretMeeting = makeEvent({
    id: "ev-secret",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    title: "Board Acquisition Call",
    startIso: "2026-12-11T18:10:00.000Z",
    endIso: "2026-12-11T19:00:00.000Z",
  });

  store.applyPollBootstrap({
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
    events: [secretMeeting],
    cursor: "42",
    serverTimeIso: "2026-12-11T18:00:00.000Z",
  });

  const beforeLock = resolveMenuBarSnapshot(
    store.getEffectiveMergedEvents(),
    Date.parse("2026-12-11T18:00:00.000Z"),
  );
  assert.ok(beforeLock.trayTitle.includes("Board Acquisition"));

  // Renderer experiences a 401 and posts authRequired: true with cleared arrays and cursor: null.
  store.applyRendererSync({
    origin: "http://127.0.0.1:3141",
    documentId: "doc-1",
    revision: 1,
    isHydrated: true,
    authRequired: true,
    serverCursor: null,
    soloAccountId: null,
    accounts: [],
    calendars: [],
    events: [],
    mergedEvents: [],
  });

  assert.equal(store.getEffectiveMergedEvents().length, 0);
  const afterLock = resolveMenuBarSnapshot(
    store.getEffectiveMergedEvents(),
    Date.parse("2026-12-11T18:00:00.000Z"),
  );
  assert.ok(!afterLock.trayTitle.includes("Board Acquisition"));
  assert.equal(afterLock.agendaItems.length, 0);
});

test("edit timing conversions preserve Los Angeles dates across All-Day toggles and Fall-Back DST", () => {
  const tz = "America/Los_Angeles";

  // 1) Dec 11, 2026 8:00pm LA is 2026-12-12T04:00:00.000Z in UTC.
  const eveningRecord = makeEvent({
    id: "ev-evening",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    startIso: "2026-12-12T04:00:00.000Z",
    endIso: "2026-12-12T05:00:00.000Z",
    isAllDay: false,
  });
  const [mergedEvening] = mergeCrossAccountEvents({
    events: [eveningRecord],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const eveningForm = createEditFormState({
    modalEpoch: 1,
    event: mergedEvening,
    participation: mergedEvening.participations[0],
    rawRecord: eveningRecord,
    timeZone: tz,
  })!;
  const toggledToAllDay = toggleEditFormAllDay(eveningForm, true, tz);
  assert.equal(toggledToAllDay.startLocal, "2026-12-11");
  assert.equal(toggledToAllDay.endLocal, "2026-12-11");
  const allDayDiff = buildChangedUpdatePayload(toggledToAllDay, tz);
  assert.ok("changed" in allDayDiff && allDayDiff.changed);
  assert.equal(allDayDiff.payload.startIso, "2026-12-11");
  assert.equal(allDayDiff.payload.endIso, "2026-12-12");

  // 2) Dec 11 All-Day toggled to Timed in LA lands on Dec 11 9am–10am LA (17:00Z–18:00Z), not Dec 10 4pm.
  const allDayRecord = makeEvent({
    id: "ev-allday",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    startIso: "2026-12-11",
    endIso: "2026-12-12",
    isAllDay: true,
  });
  const [mergedAllDay] = mergeCrossAccountEvents({
    events: [allDayRecord],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const allDayForm = createEditFormState({
    modalEpoch: 2,
    event: mergedAllDay,
    participation: mergedAllDay.participations[0],
    rawRecord: allDayRecord,
    timeZone: tz,
  })!;
  const toggledToTimed = toggleEditFormAllDay(allDayForm, false, tz);
  assert.equal(toggledToTimed.startLocal, "2026-12-11T09:00");
  assert.equal(toggledToTimed.endLocal, "2026-12-11T10:00");
  const timedDiff = buildChangedUpdatePayload(toggledToTimed, tz);
  assert.ok("changed" in timedDiff && timedDiff.changed);
  assert.equal(timedDiff.payload.startIso, "2026-12-11T17:00:00.000Z");
  assert.equal(timedDiff.payload.endIso, "2026-12-11T18:00:00.000Z");

  // 3) Second 1:30am of Nov 1, 2026 Fall-Back (09:30Z = 1:30am PST, after 08:30Z = 1:30am PDT):
  // editing title omits startIso/endIso and preserves the exact second-1:30am instant.
  const secondFallBack = makeEvent({
    id: "ev-dst-2",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    startIso: "2026-11-01T09:30:00.000Z",
    endIso: "2026-11-01T10:00:00.000Z",
    isAllDay: false,
  });
  const [mergedDst] = mergeCrossAccountEvents({
    events: [secondFallBack],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const dstForm = createEditFormState({
    modalEpoch: 3,
    event: mergedDst,
    participation: mergedDst.participations[0],
    rawRecord: secondFallBack,
    timeZone: tz,
  })!;
  const dstTitleEdited = buildChangedUpdatePayload(
    { ...dstForm, title: "Renamed DST Event" },
    tz,
  );
  assert.ok("changed" in dstTitleEdited && dstTitleEdited.changed);
  assert.deepEqual(dstTitleEdited.payload, { title: "Renamed DST Event" });
  assert.equal(dstTitleEdited.nextStartIso, "2026-11-01T09:30:00.000Z");

  // 4) Tray jump to 2026-12-11 all-day event lands on 2026-12-11 in Los Angeles, not 2026-12-10.
  const jumpDate = resolveEventAnchorDate(mergedAllDay, tz)!;
  const laParts = getZonedDateParts(jumpDate, tz);
  assert.equal(`${laParts.year}-${String(laParts.month).padStart(2, "0")}-${String(laParts.day).padStart(2, "0")}`, "2026-12-11");

  // 5) Active Solo account overrides stale cancelled Quick Create account selection.
  assert.equal(
    resolveDefaultWriteAccountId({
      soloAccountId: "acc-a",
      manualAccountId: "acc-b",
      visibleAccounts: [ACCOUNT_A],
      orderedAccounts: [ACCOUNT_A, ACCOUNT_B],
    }),
    "acc-a",
  );
});

test("updating Start in Edit Event auto-updates End while preserving timed duration and multi-day spans", () => {
  const tz = "America/Los_Angeles";

  // 1) Timed 45-minute event: Pet Vet Checkup 12/12/2026 12:00 PM – 12:45 PM PT
  const vetCheckupRecord = makeEvent({
    id: "ev-vet-checkup",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    title: "Pet Vet Checkup",
    startIso: "2026-12-12T20:00:00.000Z",
    endIso: "2026-12-12T20:45:00.000Z",
    isAllDay: false,
  });
  const [mergedVetCheckup] = mergeCrossAccountEvents({
    events: [vetCheckupRecord],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const initialForm = createEditFormState({
    modalEpoch: 1,
    event: mergedVetCheckup,
    participation: mergedVetCheckup.participations[0],
    rawRecord: vetCheckupRecord,
    timeZone: tz,
  })!;
  assert.equal(initialForm.startLocal, "2026-12-12T12:00");
  assert.equal(initialForm.endLocal, "2026-12-12T12:45");

  // Simulate intermediate empty or incomplete 4-digit year keystrokes before landing on 2026-12-19T12:00
  const midCleared = updateEditFormStartLocal(initialForm, "", tz);
  const midPartialYear = updateEditFormStartLocal(midCleared, "0002-12-19T12:00", tz);
  const movedNextWeek = updateEditFormStartLocal(midPartialYear, "2026-12-19T12:00", tz);
  assert.equal(movedNextWeek.startLocal, "2026-12-19T12:00");
  assert.equal(movedNextWeek.endLocal, "2026-12-19T12:45");

  const movedDiff = buildChangedUpdatePayload(movedNextWeek, tz);
  assert.ok("changed" in movedDiff && movedDiff.changed);
  assert.equal(movedDiff.payload.startIso, "2026-12-19T20:00:00.000Z");
  assert.equal(movedDiff.payload.endIso, "2026-12-19T20:45:00.000Z");

  // 2) Manually lengthening End to 90 minutes (1:30 PM) updates preserved duration for subsequent Start moves
  const lengthened = updateEditFormEndLocal(movedNextWeek, "2026-12-19T13:30", tz);
  const movedAgain = updateEditFormStartLocal(lengthened, "2026-12-20T14:00", tz);
  assert.equal(movedAgain.endLocal, "2026-12-20T15:30");

  // 3) Toggling All-Day on and back off after moving to 12/19 keeps 12/19 instead of snapping back to 12/12
  const allDayOn19 = toggleEditFormAllDay(movedNextWeek, true, tz);
  assert.equal(allDayOn19.startLocal, "2026-12-19");
  assert.equal(allDayOn19.endLocal, "2026-12-19");
  const backToTimedOn19 = toggleEditFormAllDay(allDayOn19, false, tz);
  assert.equal(backToTimedOn19.startLocal, "2026-12-19T12:00");
  assert.equal(backToTimedOn19.endLocal, "2026-12-19T12:45");

  // 4) Multi-day All-Day event (3 days inclusive: Dec 12..Dec 14, stored exclusively as Dec 12..Dec 15)
  const tripRecord = makeEvent({
    id: "ev-trip",
    accountId: "acc-a",
    subCalendarId: "cal-a",
    title: "Conference Trip",
    startIso: "2026-12-12",
    endIso: "2026-12-15",
    isAllDay: true,
  });
  const [mergedTrip] = mergeCrossAccountEvents({
    events: [tripRecord],
    accounts: [ACCOUNT_A],
    calendars: [CAL_A],
  });
  const tripForm = createEditFormState({
    modalEpoch: 2,
    event: mergedTrip,
    participation: mergedTrip.participations[0],
    rawRecord: tripRecord,
    timeZone: tz,
  })!;
  assert.equal(tripForm.startLocal, "2026-12-12");
  assert.equal(tripForm.endLocal, "2026-12-14");

  const movedTrip = updateEditFormStartLocal(tripForm, "2026-12-19", tz);
  assert.equal(movedTrip.startLocal, "2026-12-19");
  assert.equal(movedTrip.endLocal, "2026-12-21");
});

test("Edit Event attendee management adds/removes guests, auto-commits pending input, and writes back to real Postgres", async () => {
  const tz = "America/Los_Angeles";
  const envelopeKey = generateEnvelopeKeyBase64();
  const db = await createDbClient({ ephemeral: true });

  try {
    const { account: acc } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-org-att",
      email: "personal@gmail.com",
      displayName: "Personal",
      refreshToken: "rt-att",
      envelopeKey,
    });
    const calRes = await db.query<{ id: string }>(
      `INSERT INTO calendars (
         id, account_id, google_calendar_id, summary, is_primary, access_role,
         visible, muted, time_zone, change_seq
       )
       VALUES ('cal-att', $1, 'personal@gmail.com', 'Personal', TRUE, 'owner', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq'))
       RETURNING id`,
      [acc.id],
    );
    const subCalId = calRes.rows[0].id;

    const saved = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: acc.id,
        accountEmail: acc.email,
        subCalendarId: subCalId,
        calendarTimeZone: tz,
        item: {
          id: "g-vet-checkup",
          iCalUID: "vet-checkup-123@google.com",
          status: "confirmed",
          summary: "Pet Vet Checkup",
          etag: '"etag-mel-1"',
          organizer: { email: "personal@gmail.com", self: true },
          start: { dateTime: "2026-12-12T20:00:00.000Z" },
          end: { dateTime: "2026-12-12T20:45:00.000Z" },
          attendees: [
            {
              email: "emma@example.com",
              displayName: "Emma",
              responseStatus: "accepted",
            },
            {
              email: "personal@gmail.com",
              self: true,
              organizer: true,
              responseStatus: "accepted",
            },
          ],
        },
      }),
    );
    await db.query(`UPDATE events SET organizer_email = 'personal@gmail.com' WHERE id = $1`, [
      saved.id,
    ]);
    const savedWithOrg: CalendarEventRecord = {
      ...saved,
      organizerEmail: "personal@gmail.com",
    };

    const calRecord: SubCalendarRecord = {
      id: subCalId,
      accountId: acc.id,
      googleCalendarId: "personal@gmail.com",
      summary: "Personal",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: tz,
      changeSeq: "2",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };

    const [merged] = mergeCrossAccountEvents({
      events: [savedWithOrg],
      accounts: [acc],
      calendars: [calRecord],
    });
    const form = createEditFormState({
      modalEpoch: 1,
      event: merged,
      participation: merged.participations[0],
      rawRecord: savedWithOrg,
      timeZone: tz,
    })!;

    // Organizer is locked separately; editable guest list starts with Emma.
    assert.equal(form.organizerEmail, "personal@gmail.com");
    assert.deepEqual(form.guestEmails, ["emma@example.com"]);
    assert.deepEqual(buildChangedUpdatePayload(form, tz), { changed: false });

    // Parse angle-bracket + comma-separated pasted contacts
    const parsedPaste = parseAttendeeEmailTokens(
      "Dennis <dennis@example.com>, Sarah <sarah@example.com>",
    );
    assert.deepEqual(parsedPaste, {
      emails: ["dennis@example.com", "sarah@example.com"],
      invalid: [],
    });

    // Malformed text left in attendeeInput rejects safely instead of silently dropping
    const badPending = buildChangedUpdatePayload(
      { ...form, attendeeInput: "broken-email@" },
      tz,
    );
    assert.ok("error" in badPending);

    // Adding Dennis via chip + leaving Carol typed in attendeeInput commits BOTH on Save Changes
    const withDennis = addEditFormAttendees(form, [
      { email: "dennis@example.com", displayName: "Dennis" },
    ]);
    const withPendingCarol = { ...withDennis, attendeeInput: "carol@example.com" };
    const addDiff = buildChangedUpdatePayload(withPendingCarol, tz);
    assert.ok("changed" in addDiff && addDiff.changed);
    assert.deepEqual(addDiff.payload.attendeeEmails, [
      "personal@gmail.com",
      "emma@example.com",
      "dennis@example.com",
      "carol@example.com",
    ]);

    const optimistic = buildOptimisticEditedAttendees(
      savedWithOrg,
      addDiff.payload.attendeeEmails!,
      withPendingCarol.attendeeMetaByEmail,
    );
    assert.equal(
      optimistic.find((a) => a.email === "emma@example.com")?.responseStatus,
      "accepted",
    );
    assert.equal(
      optimistic.find((a) => a.email === "dennis@example.com")?.displayName,
      "Dennis",
    );

    let patchedGoogleBody: Record<string, unknown> | null = null;
    const fakeGoogleFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok-att", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      patchedGoogleBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "g-vet-checkup",
          iCalUID: "vet-checkup-123@google.com",
          status: "confirmed",
          summary: "Pet Vet Checkup",
          etag: '"etag-mel-2"',
          start: { dateTime: "2026-12-12T20:00:00.000Z" },
          end: { dateTime: "2026-12-12T20:45:00.000Z" },
          attendees: patchedGoogleBody.attendees,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const updated = await updateCalendarEvent(db, savedWithOrg.id, addDiff.payload, {
      expectedEtag: savedWithOrg.etag,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: fakeGoogleFetch,
    });

    assert.equal(updated.event.attendees.length, 4);
    assert.equal(updated.event.selfResponseStatus, "accepted");
    assert.equal(
      updated.event.attendees.find((a) => a.email === "emma@example.com")?.responseStatus,
      "accepted",
    );
    assert.equal(
      updated.event.attendees.find((a) => a.email === "carol@example.com")?.responseStatus,
      "needsAction",
    );

    // Removing all guests on a self-organized event emits `attendeeEmails: []`
    const clearedGuests = removeEditFormAttendee(form, "emma@example.com");
    const clearDiff = buildChangedUpdatePayload(clearedGuests, tz);
    assert.ok("changed" in clearDiff && clearDiff.changed);
    assert.deepEqual(clearDiff.payload.attendeeEmails, []);
  } finally {
    await db.close();
  }
});

test("updating an event propagates immediately across all subscribed mirrors of the same Google Calendar and duplicate own-calendar copies", async () => {
  const tz = "America/Los_Angeles";
  const envelopeKey = generateEnvelopeKeyBase64();
  const db = await createDbClient({ ephemeral: true });

  try {
    // Connect 4 accounts subscribing to the same personal calendar with varying roles
    const { account: accPers } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-m-1",
      email: "alex.personal@gmail.com",
      displayName: "Personal",
      refreshToken: "rt-1",
      envelopeKey,
    });
    const { account: accSite } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-m-2",
      email: "alex@site.example",
      displayName: "Site",
      refreshToken: "rt-2",
      envelopeKey,
    });
    const { account: accWork } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-m-3",
      email: "alex@acme.example",
      displayName: "Work",
      refreshToken: "rt-3",
      envelopeKey,
    });
    const { account: accStudio } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-m-4",
      email: "alex@studio.example",
      displayName: "Studio",
      refreshToken: "rt-4",
      envelopeKey,
    });

    // All 4 accounts subscribe to `alex.personal@gmail.com` with owner / owner / reader / freeBusyReader,
    // plus Work has its own primary calendar (`alex@acme.example`) for testing duplicate personal blocks.
    await db.query(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES
         ('cal-p-pri', $1, 'alex.personal@gmail.com', 'alex.personal@gmail.com', TRUE, 'owner', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq')),
         ('cal-s-sub', $2, 'alex.personal@gmail.com', 'Alex Morgan', FALSE, 'owner', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq')),
         ('cal-m-sub', $3, 'alex.personal@gmail.com', 'Alex Morgan', FALSE, 'reader', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq')),
         ('cal-v-sub', $4, 'alex.personal@gmail.com', 'Alex Morgan', FALSE, 'freeBusyReader', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq')),
         ('cal-m-pri', $3, 'alex@acme.example', 'alex@acme.example', TRUE, 'owner', TRUE, FALSE, 'America/Los_Angeles', nextval('global_change_seq'))`,
      [accPers.id, accSite.id, accWork.id, accStudio.id],
    );

    const sharedCheckupGoogleItem = {
      id: "evt_shared_checkup_20261212T200000Z",
      iCalUID: "evt-shared-checkup@google.com",
      status: "confirmed",
      summary: "Pet Vet Checkup",
      etag: '"etag-checkup-dec12"',
      organizer: { email: "alex.personal@gmail.com", self: true },
      start: { dateTime: "2026-12-12T20:00:00.000Z" },
      end: { dateTime: "2026-12-12T20:45:00.000Z" },
      attendees: [
        { email: "taylor.guest@example.com", responseStatus: "accepted" },
        { email: "alex.personal@gmail.com", self: true, organizer: true, responseStatus: "accepted" },
      ],
    };

    const rowPers = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accPers.id,
        accountEmail: accPers.email,
        subCalendarId: "cal-p-pri",
        calendarTimeZone: tz,
        item: sharedCheckupGoogleItem,
      }),
    );
    const rowSite = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accSite.id,
        accountEmail: accSite.email,
        subCalendarId: "cal-s-sub",
        calendarTimeZone: tz,
        item: sharedCheckupGoogleItem,
      }),
    );
    const rowWorkMirror = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accWork.id,
        accountEmail: accWork.email,
        subCalendarId: "cal-m-sub",
        calendarTimeZone: tz,
        item: sharedCheckupGoogleItem,
      }),
    );
    const rowStudioFreeBusy = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accStudio.id,
        accountEmail: accStudio.email,
        subCalendarId: "cal-v-sub",
        calendarTimeZone: tz,
        item: {
          id: sharedCheckupGoogleItem.id,
          iCalUID: sharedCheckupGoogleItem.iCalUID,
          status: "confirmed",
          summary: "(No title)",
          etag: '"etag-checkup-fb"',
          start: sharedCheckupGoogleItem.start,
          end: sharedCheckupGoogleItem.end,
        },
      }),
    );

    // Also insert a manually-duplicated copy on Work's primary calendar with a distinct iCalUid
    const rowWorkDuplicate = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accWork.id,
        accountEmail: accWork.email,
        subCalendarId: "cal-m-pri",
        calendarTimeZone: tz,
        item: {
          id: "work-copy-checkup",
          iCalUID: "work-copy-checkup@google.com",
          status: "confirmed",
          summary: "Pet Vet Checkup",
          etag: '"etag-work-copy-1"',
          organizer: { email: "alex@acme.example", self: true },
          start: { dateTime: "2026-12-12T20:00:00.000Z" },
          end: { dateTime: "2026-12-12T20:45:00.000Z" },
        },
      }),
    );

    const calRecords: SubCalendarRecord[] = [
      { id: "cal-p-pri", accountId: accPers.id, googleCalendarId: "alex.personal@gmail.com", summary: "Personal", primary: true, accessRole: "owner", visible: true, muted: false, timeZone: tz, changeSeq: "1", updatedAt: "2026-12-12T00:00:00Z" },
      { id: "cal-s-sub", accountId: accSite.id, googleCalendarId: "alex.personal@gmail.com", summary: "Alex Morgan", primary: false, accessRole: "owner", visible: true, muted: false, timeZone: tz, changeSeq: "1", updatedAt: "2026-12-12T00:00:00Z" },
      { id: "cal-m-sub", accountId: accWork.id, googleCalendarId: "alex.personal@gmail.com", summary: "Alex Morgan", primary: false, accessRole: "reader", visible: true, muted: false, timeZone: tz, changeSeq: "1", updatedAt: "2026-12-12T00:00:00Z" },
      { id: "cal-v-sub", accountId: accStudio.id, googleCalendarId: "alex.personal@gmail.com", summary: "Alex Morgan", primary: false, accessRole: "freeBusyReader", visible: true, muted: false, timeZone: tz, changeSeq: "1", updatedAt: "2026-12-12T00:00:00Z" },
      { id: "cal-m-pri", accountId: accWork.id, googleCalendarId: "alex@acme.example", summary: "Work", primary: true, accessRole: "owner", visible: true, muted: false, timeZone: tz, changeSeq: "1", updatedAt: "2026-12-12T00:00:00Z" },
    ];

    // Optimistic client helper finds all 4 sibling rows immediately
    const optimisticSiblings = findSiblingCachedEventRecords({
      targetRecord: rowPers,
      events: [rowPers, rowSite, rowWorkMirror, rowStudioFreeBusy, rowWorkDuplicate],
      calendars: calRecords,
      accounts: [accPers, accSite, accWork, accStudio],
    });
    assert.equal(optimisticSiblings.length, 4);

    const patchedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok-multi", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      patchedUrls.push(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const isWorkCopy = url.includes("work-copy-checkup");
      return new Response(
        JSON.stringify({
          id: isWorkCopy ? "work-copy-checkup" : sharedCheckupGoogleItem.id,
          iCalUID: isWorkCopy ? "work-copy-checkup@google.com" : sharedCheckupGoogleItem.iCalUID,
          status: "confirmed",
          summary: (body.summary as string | undefined) ?? "Pet Vet Checkup",
          etag: '"etag-dec19"',
          start: body.start ?? { dateTime: "2026-12-19T20:00:00.000Z" },
          end: body.end ?? { dateTime: "2026-12-19T20:45:00.000Z" },
          attendees: isWorkCopy ? [] : sharedCheckupGoogleItem.attendees,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await updateCalendarEvent(
      db,
      rowPers.id,
      {
        startIso: "2026-12-19T20:00:00.000Z",
        endIso: "2026-12-19T20:45:00.000Z",
      },
      {
        expectedEtag: rowPers.etag,
        envelopeKey,
        clientId: "cid",
        clientSecret: "csec",
        fetchFn: fakeFetch,
      },
    );

    // All 5 rows (primary + 3 mirrors of alex.personal@gmail.com + 1 duplicate on Work primary) moved to Dec 19.
    assert.equal(result.updatedEvents.length, 5);
    assert.equal(patchedUrls.length, 2); // Patched alex.personal@gmail.com AND alex@acme.example

    const remainingDec12 = await db.query(
      `SELECT id FROM events WHERE start_iso LIKE '2026-12-12%' AND deleted_at IS NULL`,
    );
    assert.equal(remainingDec12.rows.length, 0);

    const movedRows = await db.query<{ sub_calendar_id: string; title: string; start_iso: string }>(
      `SELECT sub_calendar_id, title, start_iso FROM events WHERE deleted_at IS NULL`,
    );
    assert.equal(movedRows.rows.length, 5);
    for (const r of movedRows.rows) {
      assert.equal(r.start_iso, "2026-12-19T20:00:00.000Z");
      if (r.sub_calendar_id === "cal-v-sub") {
        // freeBusyReader mirror moved to Dec 19 while keeping "(No title)" privacy.
        assert.equal(r.title, "(No title)");
      } else {
        assert.equal(r.title, "Pet Vet Checkup");
      }
    }
  } finally {
    await db.close();
  }
});

test("workspace app-view scroll and overnight rollover helpers keep current-time view synced without disrupting edits or clicks", () => {
  // Normal open / focus / tab-visible state in Week, Day, and N-Day views scrolls current time into view.
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "week",
      activeOverlay: "none",
      selectedMergeKey: null,
      isGridPointerDown: false,
    }),
    true,
  );
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "day",
      activeOverlay: "none",
      selectedMergeKey: null,
      isGridPointerDown: false,
    }),
    true,
  );

  // Never jump scroll during Month view, unmounted SSR pass, active overlays/selections, or direct grid pointerdown clicks.
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: false,
      viewMode: "week",
      activeOverlay: "none",
      selectedMergeKey: null,
      isGridPointerDown: false,
    }),
    false,
  );
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "month",
      activeOverlay: "none",
      selectedMergeKey: null,
      isGridPointerDown: false,
    }),
    false,
  );
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "week",
      activeOverlay: "quick-create",
      selectedMergeKey: null,
      isGridPointerDown: false,
    }),
    false,
  );
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "week",
      activeOverlay: "none",
      selectedMergeKey: "evt-selected",
      isGridPointerDown: false,
    }),
    false,
  );
  assert.equal(
    shouldScrollCurrentTimeOnAppView({
      isClientMounted: true,
      viewMode: "week",
      activeOverlay: "none",
      selectedMergeKey: null,
      isGridPointerDown: true,
    }),
    false,
  );

  // Saturday -> Sunday midnight rollover advances Week view when the user was on Saturday's week.
  const satWeekRange = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-19",
    todayKey: "2026-12-19",
    timeZone: "America/Los_Angeles",
  });
  assert.equal(satWeekRange.rangeStartKey, "2026-12-13");
  assert.equal(satWeekRange.rangeEndKey, "2026-12-19");

  assert.equal(
    shouldAdvanceHorizonOnDayRollover({
      prevTodayKey: "2026-12-19",
      nextTodayKey: "2026-12-20",
      activeRange: satWeekRange,
      hasActiveOverlay: false,
    }),
    true,
  );

  // Intra-week rollover (Sunday -> Monday) keeps the existing week range without forcing an anchor jump.
  const sunWeekRange = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-20",
    todayKey: "2026-12-20",
    timeZone: "America/Los_Angeles",
  });
  assert.equal(
    shouldAdvanceHorizonOnDayRollover({
      prevTodayKey: "2026-12-20",
      nextTodayKey: "2026-12-21",
      activeRange: sunWeekRange,
      hasActiveOverlay: false,
    }),
    false,
  );

  // Browsing a future week (e.g. Jan 2027) is preserved across midnight rollover.
  const futureRange = buildDateRange({
    mode: "week",
    anchorDate: "2027-01-15",
    todayKey: "2026-12-19",
    timeZone: "America/Los_Angeles",
  });
  assert.equal(
    shouldAdvanceHorizonOnDayRollover({
      prevTodayKey: "2026-12-19",
      nextTodayKey: "2026-12-20",
      activeRange: futureRange,
      hasActiveOverlay: false,
    }),
    false,
  );
});

test("shouldTriggerIdleBuildReload defers while user has open draft/overlay and reloads at most once per build when idle", () => {
  assert.deepEqual(
    shouldTriggerIdleBuildReload({
      clientBuildId: "dev",
      serverBuildId: "dpl_new",
      isBusy: false,
    }),
    { action: "none" },
  );
  assert.deepEqual(
    shouldTriggerIdleBuildReload({
      clientBuildId: "dpl_v1",
      serverBuildId: "dpl_v1",
      isBusy: false,
    }),
    { action: "none" },
  );
  assert.deepEqual(
    shouldTriggerIdleBuildReload({
      clientBuildId: "dpl_v1",
      serverBuildId: "dpl_v2",
      isBusy: true,
    }),
    { action: "defer", targetBuildId: "dpl_v2" },
  );
  assert.deepEqual(
    shouldTriggerIdleBuildReload({
      clientBuildId: "dpl_v1",
      serverBuildId: "dpl_v2",
      isBusy: false,
    }),
    { action: "reload", targetBuildId: "dpl_v2" },
  );
  assert.deepEqual(
    shouldTriggerIdleBuildReload({
      clientBuildId: "dpl_v1",
      serverBuildId: "dpl_v2",
      alreadyReloadedBuildId: "dpl_v2",
      isBusy: false,
    }),
    { action: "none" },
  );
});
