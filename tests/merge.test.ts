import test from "node:test";
import assert from "node:assert/strict";
import { mergeCrossAccountEvents } from "../src/client/accounts/mergeEvents";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../src/types/calendar";

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  return {
    email: `${overrides.id}@example.com`,
    displayName: overrides.id,
    shortLabel: overrides.id,
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: "2026-12-11T10:00:00Z",
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function makeCalendar(
  overrides: Partial<SubCalendarRecord> & { id: string; accountId: string },
): SubCalendarRecord {
  return {
    googleCalendarId: `${overrides.id}@group.calendar.google.com`,
    summary: "Primary",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function makeEvent(
  overrides: Partial<CalendarEventRecord> & {
    id: string;
    accountId: string;
    subCalendarId: string;
  },
): CalendarEventRecord {
  return {
    googleEventId: `g-${overrides.id}`,
    iCalUid: null,
    status: "confirmed",
    title: "Meeting",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-15T18:00:00Z",
    endIso: "2026-12-15T19:00:00Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: null,
    selfResponseStatus: "accepted",
    attendees: [],
    recurringEventId: null,
    etag: null,
    deletedAt: null,
    changeSeq: "1",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

test("mergeCrossAccountEvents collapses equivalent timed instants sharing iCalUid and preserves order invariance", () => {
  const personal = makeAccount({
    id: "acc-personal",
    email: "personal@gmail.com",
    shortLabel: "Personal",
    colorHex: "#2563EB",
    createdAt: "2026-12-01T00:00:00Z",
  });
  const work = makeAccount({
    id: "acc-work",
    email: "alex@acme.example",
    shortLabel: "Work",
    colorHex: "#059669",
    createdAt: "2026-12-02T00:00:00Z",
  });

  const personalCal = makeCalendar({
    id: "cal-personal",
    accountId: personal.id,
    accessRole: "reader",
    primary: false,
  });
  const workCal = makeCalendar({
    id: "cal-work",
    accountId: work.id,
    accessRole: "owner",
    primary: true,
  });

  const personalCopy = makeEvent({
    id: "evt-personal",
    accountId: personal.id,
    subCalendarId: personalCal.id,
    iCalUid: "shared-standup@google.com",
    title: "Weekly Sync",
    startIso: "2026-12-15T10:00:00-08:00",
    endIso: "2026-12-15T10:30:00-08:00",
    selfResponseStatus: "declined",
    conferenceUrl: null,
    attendees: [{ email: "personal@gmail.com", self: true, responseStatus: "declined" }],
  });

  const workCopy = makeEvent({
    id: "evt-work",
    accountId: work.id,
    subCalendarId: workCal.id,
    iCalUid: "shared-standup@google.com",
    title: "Weekly Sync",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T18:30:00.000Z",
    organizerEmail: "alex@acme.example",
    selfResponseStatus: "accepted",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    attendees: [
      {
        email: "alex@acme.example",
        organizer: true,
        self: true,
        responseStatus: "accepted",
      },
    ],
  });

  const forward = mergeCrossAccountEvents({
    accounts: [personal, work],
    calendars: [personalCal, workCal],
    events: [personalCopy, workCopy],
  });

  const reversed = mergeCrossAccountEvents({
    accounts: [work, personal],
    calendars: [workCal, personalCal],
    events: [workCopy, personalCopy],
  });

  assert.equal(forward.length, 1);
  assert.deepEqual(forward, reversed);

  const merged = forward[0];
  assert.equal(merged.primaryAccountId, "acc-work");
  assert.equal(merged.primaryEventId, "evt-work");
  assert.equal(merged.primaryColorHex, "#059669");
  assert.equal(merged.primaryShortLabel, "Work");
  assert.equal(merged.conferenceUrl, "https://meet.google.com/abc-defg-hij");
  assert.equal(merged.isDeclinedAll, false);
  assert.equal(merged.isTentativeOnly, false);
  assert.equal(merged.isMutedOnly, false);
  assert.deepEqual(
    merged.participations.map((p) => ({
      accountId: p.accountId,
      eventId: p.eventId,
      colorHex: p.colorHex,
      shortLabel: p.shortLabel,
      selfResponseStatus: p.selfResponseStatus,
    })),
    [
      {
        accountId: "acc-work",
        eventId: "evt-work",
        colorHex: "#059669",
        shortLabel: "Work",
        selfResponseStatus: "accepted",
      },
      {
        accountId: "acc-personal",
        eventId: "evt-personal",
        colorHex: "#2563EB",
        shortLabel: "Personal",
        selfResponseStatus: "declined",
      },
    ],
  );
});

test("mergeCrossAccountEvents keeps recurring occurrences, all-day vs timed, and null/blank UIDs distinct", () => {
  const acc1 = makeAccount({ id: "acc-1", shortLabel: "A1" });
  const acc2 = makeAccount({ id: "acc-2", shortLabel: "A2", colorHex: "#059669" });
  const cal1 = makeCalendar({ id: "cal-1", accountId: acc1.id });
  const cal2 = makeCalendar({ id: "cal-2", accountId: acc2.id });

  const events: CalendarEventRecord[] = [
    makeEvent({
      id: "occ-1",
      accountId: acc1.id,
      subCalendarId: cal1.id,
      iCalUid: "rec-uid@google.com",
      startIso: "2026-12-15T18:00:00Z",
      endIso: "2026-12-15T19:00:00Z",
    }),
    makeEvent({
      id: "occ-2",
      accountId: acc2.id,
      subCalendarId: cal2.id,
      iCalUid: "rec-uid@google.com",
      startIso: "2026-12-22T18:00:00Z",
      endIso: "2026-12-22T19:00:00Z",
    }),
    makeEvent({
      id: "allday-1",
      accountId: acc1.id,
      subCalendarId: cal1.id,
      iCalUid: "same-uid-allday@google.com",
      isAllDay: true,
      startIso: "2026-12-15",
      endIso: "2026-12-16",
    }),
    makeEvent({
      id: "timed-same-day",
      accountId: acc2.id,
      subCalendarId: cal2.id,
      iCalUid: "same-uid-allday@google.com",
      isAllDay: false,
      startIso: "2026-12-15T00:00:00Z",
      endIso: "2026-12-15T01:00:00Z",
    }),
    makeEvent({
      id: "null-uid-1",
      accountId: acc1.id,
      subCalendarId: cal1.id,
      iCalUid: null,
      startIso: "2026-12-16T18:00:00Z",
      endIso: "2026-12-16T19:00:00Z",
    }),
    makeEvent({
      id: "blank-uid-2",
      accountId: acc2.id,
      subCalendarId: cal2.id,
      iCalUid: "   ",
      startIso: "2026-12-16T18:00:00Z",
      endIso: "2026-12-16T19:00:00Z",
    }),
  ];

  const merged = mergeCrossAccountEvents({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events,
  });

  assert.equal(merged.length, 6);
  const allDay = merged.find((e) => e.primaryEventId === "allday-1");
  assert.ok(allDay);
  assert.equal(allDay.endIso, "2026-12-16");
  assert.equal(allDay.isAllDay, true);
});

test("mergeCrossAccountEvents deduplicates by event.id before filtering cancellations in either order", () => {
  const acc = makeAccount({ id: "acc-1" });
  const cal = makeCalendar({ id: "cal-1", accountId: acc.id });

  const staleActive = makeEvent({
    id: "evt-dup",
    accountId: acc.id,
    subCalendarId: cal.id,
    iCalUid: "uid-1",
    status: "confirmed",
    changeSeq: "10",
    updatedAt: "2026-12-11T10:00:00Z",
  });
  const newerCancelled = makeEvent({
    id: "evt-dup",
    accountId: acc.id,
    subCalendarId: cal.id,
    iCalUid: "uid-1",
    status: "cancelled",
    changeSeq: "15",
    updatedAt: "2026-12-11T10:05:00Z",
  });

  assert.equal(
    mergeCrossAccountEvents({
      accounts: [acc],
      calendars: [cal],
      events: [staleActive, newerCancelled],
    }).length,
    0,
  );
  assert.equal(
    mergeCrossAccountEvents({
      accounts: [acc],
      calendars: [cal],
      events: [newerCancelled, staleActive],
    }).length,
    0,
  );
});

test("mergeCrossAccountEvents filters hidden accounts/calendars and solo before flags and metadata selection", () => {
  const acc1 = makeAccount({
    id: "acc-1",
    shortLabel: "Personal",
    colorHex: "#2563EB",
    enabled: false,
  });
  const acc2 = makeAccount({
    id: "acc-2",
    shortLabel: "Work",
    colorHex: "#059669",
    enabled: true,
  });
  const acc3 = makeAccount({
    id: "acc-3",
    shortLabel: "Studio",
    colorHex: "#D97706",
    enabled: true,
  });

  const cal1 = makeCalendar({ id: "cal-1", accountId: acc1.id, visible: true });
  const cal2 = makeCalendar({
    id: "cal-2",
    accountId: acc2.id,
    visible: false,
  });
  const cal3 = makeCalendar({
    id: "cal-3",
    accountId: acc3.id,
    visible: true,
    muted: true,
  });

  const events = [
    makeEvent({
      id: "e1",
      accountId: acc1.id,
      subCalendarId: cal1.id,
      iCalUid: "shared@ical",
      selfResponseStatus: "accepted",
      conferenceUrl: "https://meet.google.com/hidden-account",
    }),
    makeEvent({
      id: "e2",
      accountId: acc2.id,
      subCalendarId: cal2.id,
      iCalUid: "shared@ical",
      selfResponseStatus: "accepted",
      conferenceUrl: "https://meet.google.com/hidden-subcal",
    }),
    makeEvent({
      id: "e3",
      accountId: acc3.id,
      subCalendarId: cal3.id,
      iCalUid: "shared@ical",
      selfResponseStatus: null,
      status: "tentative",
      conferenceUrl: null,
    }),
  ];

  const defaultMerged = mergeCrossAccountEvents({
    accounts: [acc1, acc2, acc3],
    calendars: [cal1, cal2, cal3],
    events,
  });
  assert.equal(defaultMerged.length, 1);
  assert.equal(defaultMerged[0].primaryAccountId, "acc-3");
  assert.equal(defaultMerged[0].participations.length, 1);
  assert.equal(defaultMerged[0].conferenceUrl, null);
  assert.equal(defaultMerged[0].isMutedOnly, true);
  assert.equal(defaultMerged[0].isDeclinedAll, false);
  assert.equal(defaultMerged[0].isTentativeOnly, true);

  // Soloing disabled acc-1 makes only acc-1 appear.
  const soloMerged = mergeCrossAccountEvents({
    accounts: [acc1, acc2, acc3],
    calendars: [cal1, cal2, cal3],
    events,
    soloAccountId: "acc-1",
  });
  assert.equal(soloMerged.length, 1);
  assert.equal(soloMerged[0].primaryAccountId, "acc-1");
  assert.equal(soloMerged[0].isMutedOnly, false);
  assert.equal(soloMerged[0].isTentativeOnly, false);
});

test("mergeCrossAccountEvents computes isDeclinedAll and isTentativeOnly accurately", () => {
  const acc1 = makeAccount({ id: "acc-1" });
  const acc2 = makeAccount({ id: "acc-2", colorHex: "#059669" });
  const cal1 = makeCalendar({ id: "cal-1", accountId: acc1.id });
  const cal2 = makeCalendar({ id: "cal-2", accountId: acc2.id });

  const allDeclined = mergeCrossAccountEvents({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [
      makeEvent({
        id: "d1",
        accountId: acc1.id,
        subCalendarId: cal1.id,
        iCalUid: "u-dec",
        selfResponseStatus: "declined",
      }),
      makeEvent({
        id: "d2",
        accountId: acc2.id,
        subCalendarId: cal2.id,
        iCalUid: "u-dec",
        selfResponseStatus: "declined",
      }),
    ],
  });
  assert.equal(allDeclined[0].isDeclinedAll, true);
  assert.equal(allDeclined[0].isTentativeOnly, false);

  const declinedPlusNullRsvp = mergeCrossAccountEvents({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [
      makeEvent({
        id: "n1",
        accountId: acc1.id,
        subCalendarId: cal1.id,
        iCalUid: "u-null",
        selfResponseStatus: "declined",
      }),
      makeEvent({
        id: "n2",
        accountId: acc2.id,
        subCalendarId: cal2.id,
        iCalUid: "u-null",
        selfResponseStatus: null,
      }),
    ],
  });
  assert.equal(declinedPlusNullRsvp[0].isDeclinedAll, false);
  assert.equal(declinedPlusNullRsvp[0].isTentativeOnly, false);

  const tentativePlusNeedsAction = mergeCrossAccountEvents({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [
      makeEvent({
        id: "tn1",
        accountId: acc1.id,
        subCalendarId: cal1.id,
        iCalUid: "u-tent-needs",
        status: "confirmed",
        selfResponseStatus: "tentative",
      }),
      makeEvent({
        id: "tn2",
        accountId: acc2.id,
        subCalendarId: cal2.id,
        iCalUid: "u-tent-needs",
        status: "confirmed",
        selfResponseStatus: "needsAction",
      }),
    ],
  });
  assert.equal(tentativePlusNeedsAction[0].isDeclinedAll, false);
  assert.equal(tentativePlusNeedsAction[0].isTentativeOnly, false);

  const tentativePlusDeclined = mergeCrossAccountEvents({
    accounts: [acc1, acc2],
    calendars: [cal1, cal2],
    events: [
      makeEvent({
        id: "t1",
        accountId: acc1.id,
        subCalendarId: cal1.id,
        iCalUid: "u-tent",
        selfResponseStatus: "tentative",
      }),
      makeEvent({
        id: "t2",
        accountId: acc2.id,
        subCalendarId: cal2.id,
        iCalUid: "u-tent",
        selfResponseStatus: "declined",
      }),
    ],
  });
  assert.equal(tentativePlusDeclined[0].isDeclinedAll, false);
  assert.equal(tentativePlusDeclined[0].isTentativeOnly, true);
});
