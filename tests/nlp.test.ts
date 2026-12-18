import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildAttendeeSuggestions,
  draftToCreateEventRequest,
  filterAttendeeSuggestions,
  parseQuickEvent,
} from "../src/client/nlp";
import {
  QuickCreateBar,
  resolveQuickCreateAutocomplete,
} from "../src/components/QuickCreateBar";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../src/types/calendar";

test("parseQuickEvent extracts title, attendees, location, duration, and zoned time", () => {
  // Friday Dec 11, 2026 10:00 AM PST (18:00Z)
  const now = new Date("2026-12-11T18:00:00.000Z");
  const draft = parseQuickEvent({
    input: "Sync with avery@example.com Thu 2pm 45m at Zoom",
    now,
    timeZone: "America/Los_Angeles",
  });

  assert.equal(draft.title, "Sync");
  assert.deepEqual(draft.attendeeEmails, ["avery@example.com"]);
  assert.equal(draft.location, "Zoom");
  assert.equal(draft.durationMinutes, 45);
  assert.equal(draft.isAllDay, false);
  // Next Thu after Fri Dec 11 is Thu Dec 17, 2026 2:00 PM PST = 22:00Z
  assert.equal(draft.startIso, "2026-12-17T22:00:00.000Z");
  assert.equal(draft.endIso, "2026-12-17T22:45:00.000Z");

  const req = draftToCreateEventRequest(draft, {
    accountId: "acc-work",
    subCalendarId: "cal-work-primary",
    createMeetLink: true,
  });
  assert.equal(req.startIso, draft.startIso);
  assert.equal(req.endIso, draft.endIso);
  assert.equal(req.title, "Sync");
  assert.equal(req.location, "Zoom");
  assert.deepEqual(req.attendeeEmails, ["avery@example.com"]);
  assert.equal(req.createMeetLink, true);
});

test("parseQuickEvent preserves non-email 'with <Name>' and parses tomorrow + Harbor", () => {
  const now = new Date("2026-12-11T18:00:00.000Z");

  const named = parseQuickEvent({
    input: "Sync with Avery Thu 2pm 45m",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(named.title, "Sync with Avery");
  assert.deepEqual(named.attendeeEmails, []);
  assert.equal(named.startIso, "2026-12-17T22:00:00.000Z");
  assert.equal(named.endIso, "2026-12-17T22:45:00.000Z");

  const lunch = parseQuickEvent({
    input: "Lunch tomorrow 12:30 at Harbor",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(lunch.title, "Lunch");
  assert.equal(lunch.location, "Harbor");
  assert.equal(lunch.startIso, "2026-12-12T20:30:00.000Z");
  assert.equal(lunch.endIso, "2026-12-12T21:00:00.000Z");
});

test("parseQuickEvent handles 'for 30 minutes', compound durations, ranges, and relative 'in X hours'", () => {
  const now = new Date("2026-12-11T18:00:00.000Z");

  const forDuration = parseQuickEvent({
    input: "Standup tomorrow 9am for 30 minutes",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(forDuration.title, "Standup");
  assert.equal(forDuration.durationMinutes, 30);
  assert.equal(forDuration.startIso, "2026-12-12T17:00:00.000Z");
  assert.equal(forDuration.endIso, "2026-12-12T17:30:00.000Z");

  const compound = parseQuickEvent({
    input: "Design review tomorrow 3pm 1h30m @ Figma",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(compound.title, "Design review");
  assert.equal(compound.location, "Figma");
  assert.equal(compound.durationMinutes, 90);
  assert.equal(compound.startIso, "2026-12-12T23:00:00.000Z");
  assert.equal(compound.endIso, "2026-12-13T00:30:00.000Z");

  const range = parseQuickEvent({
    input: "Planning Dec 14 2-3:30pm",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(range.title, "Planning");
  assert.equal(range.durationMinutes, 90);
  assert.equal(range.startIso, "2026-12-14T22:00:00.000Z");
  assert.equal(range.endIso, "2026-12-14T23:30:00.000Z");

  const relative = parseQuickEvent({
    input: "Coffee in 2 hours 45m",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(relative.title, "Coffee");
  assert.equal(relative.startIso, "2026-12-11T20:00:00.000Z");
  assert.equal(relative.endIso, "2026-12-11T20:45:00.000Z");
});

test("parseQuickEvent resolves omitted-year explicit-zone dates and DST transitions accurately regardless of host TZ", () => {
  // Stage 2 regression: March 7, 2026 23:30 UTC -> "March 8 2:30am UTC" must resolve to 2026 (NOT 2027)
  const marchNow = new Date("2026-03-07T23:30:00.000Z");
  const marchExplicit = parseQuickEvent({
    input: "Deploy March 8 2:30am UTC",
    now: marchNow,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(marchExplicit.title, "Deploy");
  assert.equal(marchExplicit.startIso, "2026-03-08T02:30:00.000Z");
  assert.equal(marchExplicit.endIso, "2026-03-08T03:00:00.000Z");

  // Across March 8 spring-forward DST in America/Los_Angeles (PST -8 -> PDT -7)
  const preDstNow = new Date("2026-03-01T18:00:00.000Z");
  const afterSpringForward = parseQuickEvent({
    input: "Board sync March 15 2pm",
    now: preDstNow,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(afterSpringForward.startIso, "2026-03-15T21:00:00.000Z");

  // Across Nov 1 fall-back DST in America/Los_Angeles (PDT -7 -> PST -8)
  const preFallNow = new Date("2026-10-28T18:00:00.000Z");
  const afterFallBack = parseQuickEvent({
    input: "Retro Nov 5 2pm",
    now: preFallNow,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(afterFallBack.startIso, "2026-11-05T22:00:00.000Z");
});

test("parseQuickEvent preserves all-day dates, multi-day ranges, and initialSlotRange precedence", () => {
  const now = new Date("2026-12-11T18:00:00.000Z"); // Dec 11 in LA

  const vacationNoDate = parseQuickEvent({
    input: "Vacation all day",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(vacationNoDate.title, "Vacation");
  assert.equal(vacationNoDate.isAllDay, true);
  assert.equal(vacationNoDate.allDayStartDate, "2026-12-11");
  assert.equal(vacationNoDate.allDayEndDateExclusive, "2026-12-12");
  assert.equal(vacationNoDate.startIso, "2026-12-11T00:00:00.000Z");
  assert.equal(vacationNoDate.endIso, "2026-12-12T00:00:00.000Z");

  const multiDay = parseQuickEvent({
    input: "Offsite Dec 20 - Dec 22",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(multiDay.title, "Offsite");
  assert.equal(multiDay.isAllDay, true);
  assert.equal(multiDay.allDayStartDate, "2026-12-20");
  assert.equal(multiDay.allDayEndDateExclusive, "2026-12-23");

  // A 24-hour timed slot must NOT be misclassified as all-day when initialSlotIsAllDay is false
  const timed24hSlot = {
    startIso: "2026-12-15T08:00:00.000Z",
    endIso: "2026-12-16T08:00:00.000Z",
  };
  const keepTimed24h = parseQuickEvent({
    input: "On-call shift",
    now,
    timeZone: "America/Los_Angeles",
    initialSlotRange: timed24hSlot,
    initialSlotIsAllDay: false,
  });
  assert.equal(keepTimed24h.isAllDay, false);
  assert.equal(keepTimed24h.startIso, timed24hSlot.startIso);
  assert.equal(keepTimed24h.endIso, timed24hSlot.endIso);

  // Explicit all-day slot stays all-day
  const allDaySlot = parseQuickEvent({
    input: "Team Retreat",
    now,
    timeZone: "America/Los_Angeles",
    initialSlotRange: {
      startIso: "2026-12-18T00:00:00.000Z",
      endIso: "2026-12-19T00:00:00.000Z",
    },
    initialSlotIsAllDay: true,
  });
  assert.equal(allDaySlot.isAllDay, true);
  assert.equal(allDaySlot.allDayStartDate, "2026-12-18");
  assert.equal(allDaySlot.allDayEndDateExclusive, "2026-12-19");

  // Typed time overrides time on slot date; typed date preserves timed slot time-of-day
  const timedSlot = {
    startIso: "2026-12-15T18:00:00.000Z", // 10:00 AM PST on Dec 15
    endIso: "2026-12-15T19:00:00.000Z", // 60m
  };
  const timeOverride = parseQuickEvent({
    input: "Coffee 4pm",
    now,
    timeZone: "America/Los_Angeles",
    initialSlotRange: timedSlot,
    initialSlotIsAllDay: false,
  });
  assert.equal(timeOverride.startIso, "2026-12-16T00:00:00.000Z"); // Dec 15 4pm PST
  assert.equal(timeOverride.endIso, "2026-12-16T01:00:00.000Z");

  const dateOverride = parseQuickEvent({
    input: "Sync Dec 16",
    now,
    timeZone: "America/Los_Angeles",
    initialSlotRange: timedSlot,
    initialSlotIsAllDay: false,
  });
  assert.equal(dateOverride.isAllDay, false);
  assert.equal(dateOverride.startIso, "2026-12-16T18:00:00.000Z"); // Dec 16 10am PST
  assert.equal(dateOverride.endIso, "2026-12-16T19:00:00.000Z");
});

test("attendeeSuggestions excludes self/cancelled events and ranks prefix + frequency matches", () => {
  const accounts: AccountRecord[] = [
    {
      id: "acc-1",
      email: "owner@personal.test",
      displayName: "Alex",
      shortLabel: "Personal",
      colorHex: "#2563EB",
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  const makeEvent = (id: string, attendees: CalendarEventRecord["attendees"], deletedAt: string | null = null): CalendarEventRecord => ({
    id,
    accountId: "acc-1",
    subCalendarId: "cal-1",
    googleEventId: id,
    iCalUid: id,
    status: deletedAt ? "cancelled" : "confirmed",
    title: "Meeting",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-10T18:00:00.000Z",
    endIso: "2026-12-10T18:30:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: null,
    selfResponseStatus: "accepted",
    attendees,
    recurringEventId: null,
    etag: null,
    deletedAt,
    changeSeq: "1",
    updatedAt: "2026-12-10T18:00:00.000Z",
  });

  const events: CalendarEventRecord[] = [
    makeEvent("e1", [
      { email: "owner@personal.test", self: true, responseStatus: "accepted" },
      { email: "avery@example.com", displayName: "Avery Lee", responseStatus: "accepted" },
      { email: "alex@example.com", displayName: "Alex Rivera", responseStatus: "tentative" },
    ]),
    makeEvent("e2", [
      { email: "avery@example.com", displayName: "Avery Lee", responseStatus: "accepted" },
    ]),
    makeEvent(
      "e3",
      [{ email: "deleted@example.com", responseStatus: "needsAction" }],
      "2026-12-10T19:00:00.000Z",
    ),
  ];

  const built = buildAttendeeSuggestions(events, accounts);
  assert.equal(built.some((s) => s.email === "owner@personal.test"), false);
  assert.equal(built.some((s) => s.email === "deleted@example.com"), false);
  assert.equal(built[0].email, "avery@example.com");
  assert.equal(built[0].frequency, 2);

  const filtered = filterAttendeeSuggestions(built, "ave", []);
  assert.deepEqual(filtered.map((s) => s.email), ["avery@example.com"]);

  const excluded = filterAttendeeSuggestions(built, "a", ["avery@example.com"]);
  assert.deepEqual(excluded.map((s) => s.email), ["alex@example.com"]);
});

test("QuickCreateBar renders color-coded target-account pill, non-primary sub-calendar badge, and invalid-target warning", () => {
  const accounts: AccountRecord[] = [
    {
      id: "acc-work",
      email: "owner@acme.example",
      displayName: "Alex",
      shortLabel: "Work",
      colorHex: "#059669",
      enabled: true,
      lastSyncedAt: null,
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  const subCalendars: SubCalendarRecord[] = [
    {
      id: "cal-team",
      accountId: "acc-work",
      googleCalendarId: "team@acme.example",
      summary: "Engineering",
      primary: false,
      accessRole: "writer",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "1",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts,
      subCalendars,
      selectedAccountId: "acc-work",
      selectedSubCalendarId: "cal-team",
      timeZone: "America/Los_Angeles",
      onClose: () => {},
    }),
  );

  assert.equal(html.includes('data-testid="target-account-pill"'), true);
  assert.equal(html.includes("#059669"), true);
  assert.equal(html.includes("Work"), true);
  assert.equal(html.includes("Engineering"), true);
  assert.equal(html.includes('data-testid="quick-create-meet-toggle"'), true);
  assert.equal(html.includes('data-testid="quick-create-backdrop"'), true);
  assert.equal(html.includes("fixed inset-0"), true);
  assert.equal(html.includes("app-no-drag"), true);
  assert.equal(html.includes('data-testid="quick-create-cancel"'), true);
  assert.equal(html.includes('aria-label="Close quick create"'), true);
  assert.equal(html.includes('title="Close (Esc)"'), true);
  assert.equal(html.includes(">×</button>"), true);

  // Dismissed or unfinished attendee text must not suppress or hijack inline autocomplete in the main input
  assert.deepEqual(
    resolveQuickCreateAutocomplete({
      source: "inline",
      inlineQuery: "bo",
      attendeeQuery: "ali",
      dismissedInlineQuery: null,
      dismissedAttendeeQuery: "ali",
    }),
    { query: "bo", isInline: true },
  );
  assert.deepEqual(
    resolveQuickCreateAutocomplete({
      source: "inline",
      inlineQuery: null,
      attendeeQuery: "ali",
      dismissedInlineQuery: null,
      dismissedAttendeeQuery: null,
    }),
    { query: "", isInline: true },
  );
  assert.deepEqual(
    resolveQuickCreateAutocomplete({
      source: "attendee",
      inlineQuery: "bo",
      attendeeQuery: "ali",
      dismissedInlineQuery: "bo",
      dismissedAttendeeQuery: "ali",
    }),
    { query: "", isInline: false },
  );
  assert.deepEqual(
    resolveQuickCreateAutocomplete({
      source: "attendee",
      inlineQuery: "bo",
      attendeeQuery: "alix",
      dismissedInlineQuery: "bo",
      dismissedAttendeeQuery: "ali",
    }),
    { query: "alix", isInline: false },
  );

  // Read-only sub-calendar only -> selection must require explicit valid writable account
  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts,
      subCalendars: [{ ...subCalendars[0], accessRole: "reader" }],
      onClose: () => {},
      errorMessage: "Write failed",
    }),
  );
  assert.equal(readOnlyHtml.includes("Select target account"), true);
  assert.equal(readOnlyHtml.includes("Write failed"), true);

  // Explicit disabled account must NOT silently fall back to another enabled account
  const fallbackHtml = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts: [
        { ...accounts[0], id: "acc-disabled", shortLabel: "DisabledAcct", enabled: false },
        { ...accounts[0], id: "acc-other", shortLabel: "OtherAcct", enabled: true },
      ],
      subCalendars: [
        { ...subCalendars[0], id: "cal-dis", accountId: "acc-disabled" },
        { ...subCalendars[0], id: "cal-oth", accountId: "acc-other" },
      ],
      selectedAccountId: "acc-disabled",
      onClose: () => {},
    }),
  );
  assert.equal(fallbackHtml.includes("Select target account"), true);
  assert.equal(fallbackHtml.includes(">OtherAcct<"), false);
});

test("parseQuickEvent rejects partial/malformed emails, handles DST half-hour snaps, Dec 31 - Jan 2, and 00:00Z timed slots", () => {
  const now = new Date("2026-12-11T18:00:00.000Z");

  // Malformed emails must never extract valid-looking suffix (e.g. o'neil@ -> neil@ or +ops@ -> ops@)
  const apostrophe = parseQuickEvent({
    input: "Review with o'neil@example.org Thu 2pm",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.deepEqual(apostrophe.attendeeEmails, []);
  assert.deepEqual(apostrophe.invalidAttendeeTokens, ["o'neil@example.org"]);

  const leadingPlus = parseQuickEvent({
    input: "Standup +ops@example.org tomorrow 9am",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.deepEqual(leadingPlus.attendeeEmails, []);
  assert.deepEqual(leadingPlus.invalidAttendeeTokens, ["+ops@example.org"]);

  // Year rollover for multi-day range Dec 31 - Jan 2
  const nyeRange = parseQuickEvent({
    input: "Trip Dec 31 - Jan 2",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(nyeRange.isAllDay, true);
  assert.equal(nyeRange.allDayStartDate, "2026-12-31");
  assert.equal(nyeRange.allDayEndDateExclusive, "2027-01-03");

  // Timed Los Angeles slot starting at 00:00Z (4:00 PM PST on Dec 15) must anchor on Dec 15, NOT Dec 16
  const midnightUtcTimedSlot = {
    startIso: "2026-12-16T00:00:00.000Z", // Dec 15 4:00 PM PST
    endIso: "2026-12-16T00:30:00.000Z",
  };
  const coffeeOnSlot = parseQuickEvent({
    input: "Coffee 4pm",
    now,
    timeZone: "America/Los_Angeles",
    initialSlotRange: midnightUtcTimedSlot,
    initialSlotIsAllDay: false,
  });
  assert.equal(coffeeOnSlot.startIso, "2026-12-16T00:00:00.000Z");
  assert.equal(coffeeOnSlot.endIso, "2026-12-16T00:30:00.000Z");

  // Half-hour default snaps must always advance strictly into the future across Spring Forward & Fall Back DST
  const springNow = new Date("2026-03-08T09:45:00.000Z"); // 1:45 AM PST
  const springDraft = parseQuickEvent({
    input: "Quick chat",
    now: springNow,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(Date.parse(springDraft.startIso) > springNow.getTime(), true);
  assert.equal(springDraft.startIso, "2026-03-08T10:00:00.000Z"); // 3:00 AM PDT

  const fallNow = new Date("2026-11-01T08:45:00.000Z"); // 1:45 AM PDT
  const fallDraft = parseQuickEvent({
    input: "Quick chat",
    now: fallNow,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(Date.parse(fallDraft.startIso) > fallNow.getTime(), true);
  assert.equal(fallDraft.startIso, "2026-11-01T09:00:00.000Z"); // 1:00 AM PST
});
