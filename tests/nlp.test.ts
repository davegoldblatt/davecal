import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  INITIAL_QUICK_CREATE_TIMING_STATE,
  applyManualStartOverrideToDraft,
  buildAttendeeSuggestions,
  buildDayQuarterHourOptions,
  commitPendingQuickCreateTime,
  createManualStartOverrideFromDraft,
  draftToCreateEventRequest,
  escapeQuickCreateTimeEditor,
  evaluateQuickCreateTiming,
  filterAttendeeSuggestions,
  formatPreviewTimeRange,
  openQuickCreateTimeEditor,
  parseQuickCreateTimeInput,
  parseQuickEvent,
  reconcileQuickCreateTimingOnInput,
  selectQuickCreateTimeOption,
  stepQuickCreateStartTime,
  stepQuickCreateTimingState,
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
  // March 7, 2026 23:30 UTC -> "March 8 2:30am UTC" must resolve to 2026 (not 2027)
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

  // A 24-hour timed slot must not be misclassified as all-day when initialSlotIsAllDay is false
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

  // Explicit disabled account must not silently fall back to another enabled account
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

  // Timed Los Angeles slot starting at 00:00Z (4:00 PM PST on Dec 15) must anchor on Dec 15, not Dec 16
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

  // Half-hour default snaps must always advance only into the future across Spring Forward & Fall Back DST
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

test("parseQuickEvent resolves competing time/all-day tokens in either order without superseded-time date drift or silent DST shifts", () => {
  const tz = "America/Los_Angeles";
  // Thursday Dec 17, 2026 3:00 PM PST (23:00Z)
  const thu3pm = new Date("2026-12-17T23:00:00.000Z");

  // Later standalone time overrides earlier dated time and strips both spans
  const overriddenDatedTime = parseQuickEvent({
    input: "Sync Thu 2pm 45m 4pm",
    now: new Date("2026-12-11T18:00:00.000Z"), // Fri Dec 11 10am PST -> Thu Dec 17
    timeZone: tz,
  });
  assert.equal(overriddenDatedTime.title, "Sync");
  assert.equal(overriddenDatedTime.durationMinutes, 45);
  assert.equal(overriddenDatedTime.startIso, "2026-12-18T00:00:00.000Z"); // Thu Dec 17 4:00 PM PST
  assert.equal(overriddenDatedTime.endIso, "2026-12-18T00:45:00.000Z");

  // Date and time extracted independently regardless of order around location
  const timeBeforeLocationDate = parseQuickEvent({
    input: "Sync 4pm at Zoom tomorrow",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(timeBeforeLocationDate.title, "Sync");
  assert.equal(timeBeforeLocationDate.location, "Zoom");
  assert.equal(timeBeforeLocationDate.startIso, "2026-12-19T00:00:00.000Z"); // Fri Dec 18 4:00 PM PST

  const dateBeforeLocationTime = parseQuickEvent({
    input: "Sync tomorrow at Zoom 4pm",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(dateBeforeLocationTime.title, "Sync");
  assert.equal(dateBeforeLocationTime.location, "Zoom");
  assert.equal(dateBeforeLocationTime.startIso, "2026-12-19T00:00:00.000Z");

  // Competing relative start vs explicit clock time vs all day: rightmost instruction wins
  const relThenClock = parseQuickEvent({
    input: "Sync in 2 hours 4pm",
    now: new Date("2026-12-17T18:00:00.000Z"), // 10:00 AM PST
    timeZone: tz,
  });
  assert.equal(relThenClock.title, "Sync");
  assert.equal(relThenClock.isAllDay, false);
  assert.equal(relThenClock.startIso, "2026-12-18T00:00:00.000Z"); // 4:00 PM PST

  const relThenAllDay = parseQuickEvent({
    input: "Sync in 2 hours all day",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(relThenAllDay.title, "Sync");
  assert.equal(relThenAllDay.isAllDay, true);
  assert.equal(relThenAllDay.allDayStartDate, "2026-12-17");

  // Superseded earlier clock time ("2pm" at 3:00 PM on Dec 17) must not push "Dec 17 ... all day" into 2027
  const dec17AllDay = parseQuickEvent({
    input: "Sync Dec 17 2pm all day",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(dec17AllDay.title, "Sync");
  assert.equal(dec17AllDay.isAllDay, true);
  assert.equal(dec17AllDay.allDayStartDate, "2026-12-17");
  assert.equal(dec17AllDay.allDayEndDateExclusive, "2026-12-18");

  // Nonexistent local Spring-Forward time ("March 8 2:15am" in LA) surfaces invalidTimeError instead of silent 1:15am shift
  const badDstLocal = parseQuickEvent({
    input: "Chat March 8 2:15am",
    now: new Date("2026-03-01T18:00:00.000Z"),
    timeZone: tz,
  });
  assert.ok(badDstLocal.invalidTimeError?.includes("2:15 AM"));
  assert.ok(badDstLocal.invalidTimeError?.includes("2026-03-08"));
});

test("Quick Create 15-minute start-time editing preserves durations, multi-day dates, midnight rollovers, and DST rules", () => {
  const tz = "America/Los_Angeles";
  const now = new Date("2026-12-11T18:00:00.000Z"); // Fri Dec 11, 2026 10:00 AM PST

  // 1) Range duration preserved (90m)
  const rangeDraft = parseQuickEvent({
    input: "Planning Dec 14 2-3:30pm",
    now,
    timeZone: tz,
  });
  const steppedRange = applyManualStartOverrideToDraft(
    rangeDraft,
    stepQuickCreateStartTime({
      parsedDraft: rangeDraft,
      currentOverride: null,
      direction: 1,
      timeZone: tz,
    }),
    tz,
  );
  assert.equal(steppedRange.durationMinutes, 90);
  assert.equal(steppedRange.startIso, "2026-12-14T22:15:00.000Z"); // 2:15 PM PST
  assert.equal(steppedRange.endIso, "2026-12-14T23:45:00.000Z"); // 3:45 PM PST

  // 2) All-day with explicit duration ("Sync tomorrow 45m") preserves 45m on conversion
  const tomorrow45 = parseQuickEvent({
    input: "Sync tomorrow 45m",
    now,
    timeZone: tz,
  });
  assert.equal(tomorrow45.isAllDay, true);
  assert.equal(tomorrow45.resolvedTimedDurationMinutes, 45);
  const convertedTomorrow45 = applyManualStartOverrideToDraft(
    tomorrow45,
    createManualStartOverrideFromDraft(tomorrow45, tz),
    tz,
  );
  assert.equal(convertedTomorrow45.isAllDay, false);
  assert.equal(convertedTomorrow45.durationMinutes, 45);
  assert.equal(convertedTomorrow45.startIso, "2026-12-12T17:00:00.000Z"); // Dec 12 9:00 AM PST
  assert.equal(convertedTomorrow45.endIso, "2026-12-12T17:45:00.000Z");

  // 3) Dragged 75-minute slot preserves 75m
  const dragged75 = parseQuickEvent({
    input: "Design Critique",
    now,
    timeZone: tz,
    initialSlotRange: {
      startIso: "2026-12-15T18:00:00.000Z", // 10:00 AM PST
      endIso: "2026-12-15T19:15:00.000Z", // 11:15 AM PST
    },
    initialSlotIsAllDay: false,
  });
  const steppedDragged75 = applyManualStartOverrideToDraft(
    dragged75,
    stepQuickCreateStartTime({
      parsedDraft: dragged75,
      currentOverride: null,
      direction: 1,
      timeZone: tz,
    }),
    tz,
  );
  assert.equal(steppedDragged75.durationMinutes, 75);
  assert.equal(steppedDragged75.startIso, "2026-12-15T18:15:00.000Z");
  assert.equal(steppedDragged75.endIso, "2026-12-15T19:30:00.000Z");

  // 4) Date-only all-day ("Dentist Dec 24") converts to 30m timed event on Dec 24 in LA (no UTC midnight backward shift)
  const dentist = parseQuickEvent({
    input: "Dentist Dec 24",
    now,
    timeZone: tz,
  });
  const convertedDentist = applyManualStartOverrideToDraft(
    dentist,
    createManualStartOverrideFromDraft(dentist, tz),
    tz,
  );
  assert.equal(convertedDentist.isAllDay, false);
  assert.equal(convertedDentist.durationMinutes, 30);
  assert.equal(convertedDentist.startIso, "2026-12-24T17:00:00.000Z"); // Dec 24 9:00 AM PST
  assert.equal(convertedDentist.endIso, "2026-12-24T17:30:00.000Z");

  // 5) Multi-day all-day ("Offsite Dec 20 - Dec 22") preserves Dec 20..Dec 22 even at 11:45 PM and across temp duration edits
  const offsite = parseQuickEvent({
    input: "Offsite Dec 20 - Dec 22",
    now,
    timeZone: tz,
  });
  let offsiteState = openQuickCreateTimeEditor(
    INITIAL_QUICK_CREATE_TIMING_STATE,
    offsite,
    tz,
  );
  offsiteState = selectQuickCreateTimeOption({
    rawParsedDraft: offsite,
    option: { dateKey: "2026-12-20", minuteOfDay: 23 * 60 + 45, disambiguate: "earlier" },
  });
  const lateOffsiteEval = evaluateQuickCreateTiming({
    rawParsedDraft: offsite,
    state: offsiteState,
    timeZone: tz,
  });
  assert.equal(lateOffsiteEval.effectiveDraft.startIso, "2026-12-21T07:45:00.000Z"); // Dec 20 11:45 PM PST
  assert.equal(lateOffsiteEval.effectiveDraft.endIso, "2026-12-23T07:59:00.000Z"); // Dec 22 11:59 PM PST (stays on Dec 22!)

  // Adding "45m" then removing "45m" restores the Dec 20 - Dec 22 multi-day span cleanly
  const offsiteWith45 = parseQuickEvent({
    input: "Offsite Dec 20 - Dec 22 45m",
    now,
    timeZone: tz,
  });
  offsiteState = reconcileQuickCreateTimingOnInput(offsiteState, offsiteWith45, tz);
  assert.equal(
    evaluateQuickCreateTiming({ rawParsedDraft: offsiteWith45, state: offsiteState, timeZone: tz })
      .effectiveDraft.durationMinutes,
    45,
  );
  offsiteState = reconcileQuickCreateTimingOnInput(offsiteState, offsite, tz);
  assert.equal(
    evaluateQuickCreateTiming({ rawParsedDraft: offsite, state: offsiteState, timeZone: tz })
      .effectiveDraft.endIso,
    "2026-12-23T07:59:00.000Z",
  );

  // 6) Explicit 24-hour timed slot stays timed when adjusted
  const timed24h = parseQuickEvent({
    input: "On-call shift",
    now,
    timeZone: tz,
    initialSlotRange: {
      startIso: "2026-12-15T08:00:00.000Z",
      endIso: "2026-12-16T08:00:00.000Z",
    },
    initialSlotIsAllDay: false,
  });
  const stepped24h = applyManualStartOverrideToDraft(
    timed24h,
    stepQuickCreateStartTime({
      parsedDraft: timed24h,
      currentOverride: null,
      direction: 1,
      timeZone: tz,
    }),
    tz,
  );
  assert.equal(stepped24h.isAllDay, false);
  assert.equal(stepped24h.durationMinutes, 1440);
  assert.equal(stepped24h.startIso, "2026-12-15T08:15:00.000Z");
  assert.equal(stepped24h.endIso, "2026-12-16T08:15:00.000Z");

  // Off-grid snapping: 2:07 PM -> +1 => 2:15 PM, 2:07 PM -> -1 => 2:00 PM
  const offGrid = parseQuickEvent({
    input: "Ping 2:07pm",
    now,
    timeZone: tz,
  });
  const upFrom207 = stepQuickCreateStartTime({
    parsedDraft: offGrid,
    currentOverride: null,
    direction: 1,
    timeZone: tz,
  });
  assert.equal(upFrom207.minuteOfDay, 14 * 60 + 15);
  const downFrom207 = stepQuickCreateStartTime({
    parsedDraft: offGrid,
    currentOverride: null,
    direction: -1,
    timeZone: tz,
  });
  assert.equal(downFrom207.minuteOfDay, 14 * 60);

  // Midnight crossings: 11:45 PM + 15m -> next day 12:00 AM; 12:00 AM - 15m -> previous day 11:45 PM
  const lateNight = parseQuickEvent({
    input: "Deploy Dec 22 11:45pm",
    now,
    timeZone: tz,
  });
  const crossedToNextDay = stepQuickCreateStartTime({
    parsedDraft: lateNight,
    currentOverride: null,
    direction: 1,
    timeZone: tz,
  });
  assert.equal(crossedToNextDay.dateKey, "2026-12-23");
  assert.equal(crossedToNextDay.minuteOfDay, 0);

  const crossedBackToPrevDay = stepQuickCreateStartTime({
    parsedDraft: lateNight,
    currentOverride: crossedToNextDay,
    direction: -1,
    timeZone: tz,
  });
  assert.equal(crossedBackToPrevDay.dateKey, "2026-12-22");
  assert.equal(crossedBackToPrevDay.minuteOfDay, 23 * 60 + 45);

  // Spring-Forward DST (2026-03-08 LA): 1:45 AM -> 3:00 AM; nonexistent 2:15 AM omitted & rejected
  const springOpts = buildDayQuarterHourOptions("2026-03-08", tz);
  assert.equal(springOpts.length, 92);
  assert.equal(springOpts.some((o) => o.minuteOfDay >= 120 && o.minuteOfDay < 180), false);
  const rejected215 = parseQuickCreateTimeInput("2:15 AM", "2026-03-08", tz);
  assert.equal(rejected215.ok, false);

  const spring145 = parseQuickEvent({
    input: "Maint March 8 1:45am",
    now: new Date("2026-03-01T18:00:00.000Z"),
    timeZone: tz,
  });
  const springStepped = stepQuickCreateStartTime({
    parsedDraft: spring145,
    currentOverride: null,
    direction: 1,
    timeZone: tz,
  });
  assert.equal(springStepped.dateKey, "2026-03-08");
  assert.equal(springStepped.minuteOfDay, 3 * 60);

  // Moving a valid 2:15 AM override from March 7 onto March 8 flags invalidTimeError to block submission
  const mar7 = parseQuickEvent({
    input: "Maint March 7",
    now: new Date("2026-03-01T18:00:00.000Z"),
    timeZone: tz,
  });
  let dstMoveState = selectQuickCreateTimeOption({
    rawParsedDraft: mar7,
    option: { dateKey: "2026-03-07", minuteOfDay: 2 * 60 + 15, disambiguate: "earlier" },
  });
  const mar8 = parseQuickEvent({
    input: "Maint March 8",
    now: new Date("2026-03-01T18:00:00.000Z"),
    timeZone: tz,
  });
  dstMoveState = reconcileQuickCreateTimingOnInput(dstMoveState, mar8, tz);
  const mar8Eval = evaluateQuickCreateTiming({
    rawParsedDraft: mar8,
    state: dstMoveState,
    timeZone: tz,
  });
  assert.ok(mar8Eval.activeTimeError?.includes("2:15 AM"));

  // Fall-Back DST (2026-11-01 LA): first 1:45 AM PDT -> second 1:00 AM PST; options & preview disambiguated
  const fallOpts = buildDayQuarterHourOptions("2026-11-01", tz);
  assert.equal(fallOpts.length, 100);
  const oneAmLabels = fallOpts.filter((o) => o.minuteOfDay === 60).map((o) => o.label);
  assert.deepEqual(oneAmLabels, ["1:00 AM PDT", "1:00 AM PST"]);

  const fallFirst145 = parseQuickEvent({
    input: "Check Nov 1 1:45am",
    now: new Date("2026-10-25T18:00:00.000Z"),
    timeZone: tz,
  });
  const fallStepped = stepQuickCreateStartTime({
    parsedDraft: fallFirst145,
    currentOverride: {
      dateKey: "2026-11-01",
      minuteOfDay: 1 * 60 + 45,
      disambiguate: "earlier",
      baseTimeInstructionKey: fallFirst145.timeInstructionKey,
      baseDateInstructionKey: fallFirst145.dateInstructionKey,
    },
    direction: 1,
    timeZone: tz,
  });
  assert.equal(fallStepped.minuteOfDay, 1 * 60);
  assert.equal(fallStepped.disambiguate, "later");
  const fallFirst145Preview = formatPreviewTimeRange(fallFirst145);
  assert.match(fallFirst145Preview, /1:45 AM PDT/);
  assert.match(fallFirst145Preview, /1:15 AM PST/);

  // Mismatched timezone abbreviation is rejected
  const badAbbrev = parseQuickCreateTimeInput("1:30 AM EST", "2026-11-01", tz);
  assert.equal(badAbbrev.ok, false);
});

test("Quick Create timing interactions: permanent override clearing, incomplete-edit Escape rollback, preview/ghost/request parity, and same-key failed-save retry", async () => {
  const tz = "America/Los_Angeles";
  // Tuesday Dec 22, 2026 2:49 PM PST -> default snap is 3:00 PM PST (23:00Z)
  const now = new Date("2026-12-22T22:49:00.000Z");

  // 1) Change manual time (3:00 PM -> 3:15 PM), type a different time ("Sync 4pm"), then remove it ("Sync"):
  // discarded override must NOT resurrect.
  const baseSync = parseQuickEvent({ input: "Sync", now, timeZone: tz });
  let state1 = stepQuickCreateTimingState({
    state: INITIAL_QUICK_CREATE_TIMING_STATE,
    rawParsedDraft: baseSync,
    direction: 1,
    timeZone: tz,
  });
  assert.equal(
    evaluateQuickCreateTiming({ rawParsedDraft: baseSync, state: state1, timeZone: tz })
      .effectiveDraft.startIso,
    "2026-12-22T23:15:00.000Z",
  );

  const typed4pm = parseQuickEvent({ input: "Sync 4pm", now, timeZone: tz });
  state1 = reconcileQuickCreateTimingOnInput(state1, typed4pm, tz);
  assert.equal(state1.committedOverride, null);

  const removed4pm = parseQuickEvent({ input: "Sync", now, timeZone: tz });
  state1 = reconcileQuickCreateTimingOnInput(state1, removed4pm, tz);
  assert.equal(state1.committedOverride, null);
  assert.equal(
    evaluateQuickCreateTiming({ rawParsedDraft: removed4pm, state: state1, timeZone: tz })
      .effectiveDraft.startIso,
    "2026-12-22T23:00:00.000Z", // Back to default 3:00 PM, never resurrecting 3:15 PM
  );

  // Appending an identical time token ("Sync Thu 2pm" -> override 2:15 PM -> "Sync Thu 2pm 2pm") also clears override
  const thu2pm = parseQuickEvent({ input: "Sync Thu 2pm", now, timeZone: tz });
  let dupTimeState = stepQuickCreateTimingState({
    state: INITIAL_QUICK_CREATE_TIMING_STATE,
    rawParsedDraft: thu2pm,
    direction: 1,
    timeZone: tz,
  });
  assert.ok(dupTimeState.committedOverride !== null);
  const thu2pmTwice = parseQuickEvent({ input: "Sync Thu 2pm 2pm", now, timeZone: tz });
  dupTimeState = reconcileQuickCreateTimingOnInput(dupTimeState, thu2pmTwice, tz);
  assert.equal(dupTimeState.committedOverride, null);

  // 2) Incomplete keyboard edit ("4" -> "4:") blocks Create/Enter and restores 3:00 PM on Escape (never 4:00 AM)
  let state2 = openQuickCreateTimeEditor(INITIAL_QUICK_CREATE_TIMING_STATE, baseSync, tz);
  state2 = { ...state2, pendingTimeText: "4" }; // Intermediate valid keystroke while typing "4:"
  state2 = { ...state2, pendingTimeText: "4:" }; // Incomplete time
  const incompleteEval = evaluateQuickCreateTiming({
    rawParsedDraft: baseSync,
    state: state2,
    timeZone: tz,
  });
  assert.ok(incompleteEval.activeTimeError !== null);
  const blockedCommit = commitPendingQuickCreateTime({
    state: state2,
    rawParsedDraft: baseSync,
    timeZone: tz,
    closeEditor: true,
  });
  assert.equal(blockedCommit.ok, false);

  const escapedState = escapeQuickCreateTimeEditor(state2);
  assert.equal(escapedState.timeEditorOpen, false);
  const restoredEval = evaluateQuickCreateTiming({
    rawParsedDraft: baseSync,
    state: escapedState,
    timeZone: tz,
  });
  assert.equal(restoredEval.activeTimeError, null);
  assert.equal(restoredEval.effectiveDraft.startIso, "2026-12-22T23:00:00.000Z"); // 3:00 PM preserved

  // Valid typed edit ("4:15 PM") updates effectiveDraft immediately so clicking Create saves 4:15 PM
  const validTypedState = { ...openQuickCreateTimeEditor(escapedState, baseSync, tz), pendingTimeText: "4:15 PM" };
  const validTypedEval = evaluateQuickCreateTiming({
    rawParsedDraft: baseSync,
    state: validTypedState,
    timeZone: tz,
  });
  assert.equal(validTypedEval.activeTimeError, null);
  assert.equal(validTypedEval.effectiveDraft.startIso, "2026-12-23T00:15:00.000Z");

  // 3) Preview label, ghost draft, and CreateEventRequest stay in exact parity across date edits & midnight crossing
  let state4 = selectQuickCreateTimeOption({
    rawParsedDraft: baseSync,
    option: { dateKey: "2026-12-22", minuteOfDay: 23 * 60 + 45, disambiguate: "earlier" },
  });
  const syncTomorrow = parseQuickEvent({ input: "Sync tomorrow", now, timeZone: tz });
  state4 = reconcileQuickCreateTimingOnInput(state4, syncTomorrow, tz); // Moves 11:45 PM onto Dec 23
  state4 = stepQuickCreateTimingState({
    state: state4,
    rawParsedDraft: syncTomorrow,
    direction: 1, // Crosses midnight to Thu Dec 24 12:00 AM – 12:30 AM
    timeZone: tz,
  });
  const parityEval = evaluateQuickCreateTiming({
    rawParsedDraft: syncTomorrow,
    state: state4,
    timeZone: tz,
  });
  const parityPreview = formatPreviewTimeRange(parityEval.effectiveDraft);
  const parityReq = draftToCreateEventRequest(parityEval.effectiveDraft, {
    accountId: "acc-work",
    subCalendarId: "cal-work",
  });
  assert.equal(parityPreview, "Thu, Dec 24 · 12:00 AM – 12:30 AM");
  assert.equal(parityEval.effectiveDraft.startIso, "2026-12-24T08:00:00.000Z");
  assert.equal(parityEval.effectiveDraft.endIso, "2026-12-24T08:30:00.000Z");
  assert.equal(parityReq.startIso, parityEval.effectiveDraft.startIso);
  assert.equal(parityReq.endIso, parityEval.effectiveDraft.endIso);
  assert.equal(parityReq.isAllDay, false);

  // SSR render exposes clickable quick-create-time-button
  const barHtml = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts: [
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
      ],
      timeZone: tz,
      onClose: () => {},
    }),
  );
  assert.equal(barHtml.includes('data-testid="quick-create-time-button"'), true);

  // 4) Keystroke-by-keystroke regressions:
  // (a) Select 3:15 PM for "Sync tomorrow", then type " 15m" one character at a time -> keeps 3:15 PM (15m)
  const thu3pm = new Date("2026-12-17T23:00:00.000Z"); // Thu Dec 17, 2026 3:00 PM PST
  let typedText = "Sync tomorrow";
  let curDraft = parseQuickEvent({ input: typedText, now: thu3pm, timeZone: tz });
  let ksState = selectQuickCreateTimeOption({
    rawParsedDraft: curDraft,
    option: { dateKey: "2026-12-18", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " 15m") {
    typedText += ch;
    curDraft = parseQuickEvent({ input: typedText, now: thu3pm, timeZone: tz });
    ksState = reconcileQuickCreateTimingOnInput(ksState, curDraft, tz, thu3pm);
  }
  const ksEval = evaluateQuickCreateTiming({
    rawParsedDraft: curDraft,
    state: ksState,
    timeZone: tz,
  });
  assert.equal(ksEval.effectiveDraft.isAllDay, false);
  assert.equal(ksEval.effectiveDraft.startIso, "2026-12-18T23:15:00.000Z"); // Dec 18 3:15 PM PST
  assert.equal(ksEval.effectiveDraft.endIso, "2026-12-18T23:30:00.000Z");
  assert.equal(ksEval.effectiveDraft.durationMinutes, 15);

  // (b) Numeric street addresses ("Sync Thu 2pm at 1 Market St", "Sync tomorrow at 1 Market St")
  // and keystroke-by-keystroke address typing after selecting 3:15 PM, plus "at 10 at Zoom" / "at 10 with Sam" / "tomorrow 15"
  const fri10am = new Date("2026-12-11T18:00:00.000Z"); // Fri Dec 11 10:00 AM PST
  const streetAddr = parseQuickEvent({
    input: "Sync Thu 2pm at 1 Market St",
    now: fri10am,
    timeZone: tz,
  });
  assert.equal(streetAddr.title, "Sync");
  assert.equal(streetAddr.location, "1 Market St");
  assert.equal(streetAddr.startIso, "2026-12-17T22:00:00.000Z"); // Thu Dec 17 2:00 PM PST

  let addrTypedText = "Sync Thu 2pm";
  let addrDraft = parseQuickEvent({ input: addrTypedText, now: fri10am, timeZone: tz });
  let addrState = selectQuickCreateTimeOption({
    rawParsedDraft: addrDraft,
    option: { dateKey: "2026-12-17", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " at 1 Market St") {
    addrTypedText += ch;
    addrDraft = parseQuickEvent({ input: addrTypedText, now: fri10am, timeZone: tz });
    addrState = reconcileQuickCreateTimingOnInput(addrState, addrDraft, tz, fri10am);
  }
  const addrFinalEval = evaluateQuickCreateTiming({
    rawParsedDraft: addrDraft,
    state: addrState,
    timeZone: tz,
  });
  const addrSaveReq = draftToCreateEventRequest(addrFinalEval.effectiveDraft, {
    accountId: "acc-work",
    subCalendarId: "cal-work",
  });
  assert.equal(addrSaveReq.title, "Sync");
  assert.equal(addrSaveReq.location, "1 Market St");
  assert.equal(addrSaveReq.startIso, "2026-12-17T23:15:00.000Z"); // Preserves manually chosen 3:15 PM PST!
  assert.equal(addrSaveReq.endIso, "2026-12-17T23:45:00.000Z");

  const tomorrowAddr = parseQuickEvent({
    input: "Sync tomorrow at 1 Market St",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(tomorrowAddr.title, "Sync");
  assert.equal(tomorrowAddr.location, "1 Market St");
  assert.equal(tomorrowAddr.isAllDay, true);
  assert.equal(tomorrowAddr.allDayStartDate, "2026-12-18");

  const at10AtZoom = parseQuickEvent({
    input: "Sync at 10 at Zoom",
    now: fri10am, // 10:00 AM already reached -> rolls forward to tomorrow 10:00 AM
    timeZone: tz,
  });
  assert.equal(at10AtZoom.title, "Sync");
  assert.equal(at10AtZoom.location, "Zoom");
  assert.equal(at10AtZoom.isAllDay, false);
  assert.equal(at10AtZoom.startIso, "2026-12-12T18:00:00.000Z");

  const at10WithSam = parseQuickEvent({
    input: "Sync at 10 with Sam",
    now: fri10am,
    timeZone: tz,
  });
  assert.equal(at10WithSam.title, "Sync with Sam");
  assert.equal(at10WithSam.location, null);
  assert.equal(at10WithSam.startIso, "2026-12-12T18:00:00.000Z");

  const tomorrow15 = parseQuickEvent({
    input: "Sync tomorrow 15",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(tomorrow15.title, "Sync");
  assert.equal(tomorrow15.isAllDay, false);
  assert.equal(tomorrow15.startIso, "2026-12-18T23:00:00.000Z"); // Dec 18 3:00 PM PST (15:00)

  // Street names starting with A or P (" at 1 Park Ave" typed keystroke-by-keystroke after choosing 3:15 PM)
  let parkTyped = "Sync Thu 2pm";
  let parkDraft = parseQuickEvent({ input: parkTyped, now: fri10am, timeZone: tz });
  let parkState = selectQuickCreateTimeOption({
    rawParsedDraft: parkDraft,
    option: { dateKey: "2026-12-17", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " at 1 Park Ave") {
    parkTyped += ch;
    parkDraft = parseQuickEvent({ input: parkTyped, now: fri10am, timeZone: tz });
    parkState = reconcileQuickCreateTimingOnInput(parkState, parkDraft, tz, fri10am);
  }
  const parkEval = evaluateQuickCreateTiming({
    rawParsedDraft: parkDraft,
    state: parkState,
    timeZone: tz,
  });
  assert.equal(parkEval.effectiveDraft.title, "Sync");
  assert.equal(parkEval.effectiveDraft.location, "1 Park Ave");
  assert.equal(parkEval.effectiveDraft.startIso, "2026-12-17T23:15:00.000Z"); // Preserves 3:15 PM PST!

  // Spelled-out duration (" 15 minutes" typed keystroke-by-keystroke after choosing 3:15 PM on "Sync tomorrow")
  let minsTyped = "Sync tomorrow";
  let minsDraft = parseQuickEvent({ input: minsTyped, now: thu3pm, timeZone: tz });
  let minsState = selectQuickCreateTimeOption({
    rawParsedDraft: minsDraft,
    option: { dateKey: "2026-12-18", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " 15 minutes") {
    minsTyped += ch;
    minsDraft = parseQuickEvent({ input: minsTyped, now: thu3pm, timeZone: tz });
    minsState = reconcileQuickCreateTimingOnInput(minsState, minsDraft, tz, thu3pm);
  }
  const minsEval = evaluateQuickCreateTiming({
    rawParsedDraft: minsDraft,
    state: minsState,
    timeZone: tz,
  });
  assert.equal(minsEval.effectiveDraft.isAllDay, false);
  assert.equal(minsEval.effectiveDraft.startIso, "2026-12-18T23:15:00.000Z");
  assert.equal(minsEval.effectiveDraft.endIso, "2026-12-18T23:30:00.000Z");

  // Ordinary non-address phrase after clock time ("Sync tomorrow at 10 via Zoom" -> 10:00 AM, not location "10 via Zoom")
  const at10ViaZoom = parseQuickEvent({
    input: "Sync tomorrow at 10 via Zoom",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(at10ViaZoom.isAllDay, false);
  assert.equal(at10ViaZoom.location, null);
  assert.equal(at10ViaZoom.title, "Sync via Zoom");
  assert.equal(at10ViaZoom.startIso, "2026-12-18T18:00:00.000Z");

  // Typing " with Alex" or " with sam@example.com" keystroke-by-keystroke after selecting 3:15 PM on "Sync Thu 2pm"
  // must not let intermediate "wit" timezone collision clear 3:15 PM
  let withAlexTyped = "Sync Thu 2pm";
  let withAlexDraft = parseQuickEvent({ input: withAlexTyped, now: fri10am, timeZone: tz });
  let withAlexState = selectQuickCreateTimeOption({
    rawParsedDraft: withAlexDraft,
    option: { dateKey: "2026-12-17", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " with Alex") {
    withAlexTyped += ch;
    withAlexDraft = parseQuickEvent({ input: withAlexTyped, now: fri10am, timeZone: tz });
    withAlexState = reconcileQuickCreateTimingOnInput(
      withAlexState,
      withAlexDraft,
      tz,
      fri10am,
    );
  }
  const withAlexEval = evaluateQuickCreateTiming({
    rawParsedDraft: withAlexDraft,
    state: withAlexState,
    timeZone: tz,
  });
  const withAlexReq = draftToCreateEventRequest(withAlexEval.effectiveDraft, {
    accountId: "acc-work",
  });
  assert.equal(withAlexReq.title, "Sync with Alex");
  assert.equal(withAlexReq.startIso, "2026-12-17T23:15:00.000Z"); // 3:15 PM PST preserved!

  let withSamTyped = "Sync Thu 2pm";
  let withSamDraft = parseQuickEvent({ input: withSamTyped, now: fri10am, timeZone: tz });
  let withSamState = selectQuickCreateTimeOption({
    rawParsedDraft: withSamDraft,
    option: { dateKey: "2026-12-17", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
  });
  for (const ch of " with sam@example.com") {
    withSamTyped += ch;
    withSamDraft = parseQuickEvent({ input: withSamTyped, now: fri10am, timeZone: tz });
    withSamState = reconcileQuickCreateTimingOnInput(withSamState, withSamDraft, tz, fri10am);
  }
  const withSamEval = evaluateQuickCreateTiming({
    rawParsedDraft: withSamDraft,
    state: withSamState,
    timeZone: tz,
  });
  assert.equal(withSamEval.effectiveDraft.title, "Sync");
  assert.deepEqual(withSamEval.effectiveDraft.attendeeEmails, ["sam@example.com"]);
  assert.equal(withSamEval.effectiveDraft.startIso, "2026-12-17T23:15:00.000Z");

  // Mid-string insertion before an existing duration ("Sync Thu 2pm 45m" -> select 3:15 PM -> insert " estimate" or " esther@example.com" right after "2pm")
  for (const [inserted, expectedTitle, expectedEmails] of [
    [" estimate", "Sync estimate", []],
    [" esther@example.com", "Sync", ["esther@example.com"]],
  ] as const) {
    const prefix = "Sync Thu 2pm";
    const suffix = " 45m";
    let curDraftMid = parseQuickEvent({ input: prefix + suffix, now: fri10am, timeZone: tz });
    let midState = selectQuickCreateTimeOption({
      rawParsedDraft: curDraftMid,
      option: { dateKey: "2026-12-17", minuteOfDay: 15 * 60 + 15, disambiguate: "earlier" },
    });
    let midInserted = "";
    for (const ch of inserted) {
      midInserted += ch;
      curDraftMid = parseQuickEvent({
        input: `${prefix}${midInserted}${suffix}`,
        now: fri10am,
        timeZone: tz,
      });
      midState = reconcileQuickCreateTimingOnInput(midState, curDraftMid, tz, fri10am);
    }
    const midEval = evaluateQuickCreateTiming({
      rawParsedDraft: curDraftMid,
      state: midState,
      timeZone: tz,
    });
    assert.equal(midEval.effectiveDraft.title, expectedTitle);
    assert.deepEqual(midEval.effectiveDraft.attendeeEmails, [...expectedEmails]);
    assert.equal(midEval.effectiveDraft.startIso, "2026-12-17T23:15:00.000Z");
    assert.equal(midEval.effectiveDraft.endIso, "2026-12-18T00:00:00.000Z");
  }

  // (c) Opening the time editor on an All-Day event and pressing Escape (or blurring) without editing restores All-Day
  const allDayBeforeOpen = parseQuickEvent({ input: "Dentist Dec 24", now: thu3pm, timeZone: tz });
  const openedOnAllDay = openQuickCreateTimeEditor(
    INITIAL_QUICK_CREATE_TIMING_STATE,
    allDayBeforeOpen,
    tz,
  );
  assert.equal(
    evaluateQuickCreateTiming({ rawParsedDraft: allDayBeforeOpen, state: openedOnAllDay, timeZone: tz })
      .effectiveDraft.isAllDay,
    false, // Live 9:00 AM preview while editor is open
  );
  const cancelledAllDay = escapeQuickCreateTimeEditor(openedOnAllDay);
  const restoredAllDayEval = evaluateQuickCreateTiming({
    rawParsedDraft: allDayBeforeOpen,
    state: cancelledAllDay,
    timeZone: tz,
  });
  assert.equal(restoredAllDayEval.effectiveDraft.isAllDay, true);
  assert.equal(restoredAllDayEval.effectiveDraft.allDayStartDate, "2026-12-24");

  const blurredAllDay = commitPendingQuickCreateTime({
    state: openedOnAllDay,
    rawParsedDraft: allDayBeforeOpen,
    timeZone: tz,
    closeEditor: true,
    confirmOpenDefault: false,
  });
  assert.equal(
    evaluateQuickCreateTiming({
      rawParsedDraft: allDayBeforeOpen,
      state: blurredAllDay.nextState,
      timeZone: tz,
    }).effectiveDraft.isAllDay,
    true,
  );

  // (d) At 3 PM on Dec 17, 2026, "Sync 2pm all day Dec 17" resolves to All-Day on 2026-12-17 (not timed in 2027)
  const allDayBeforeDate = parseQuickEvent({
    input: "Sync 2pm all day Dec 17",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(allDayBeforeDate.title, "Sync");
  assert.equal(allDayBeforeDate.isAllDay, true);
  assert.equal(allDayBeforeDate.allDayStartDate, "2026-12-17");

  // (e) At 3 PM on Dec 17, 2026, change tomorrow's 2 PM event manually to 4:15 PM, then edit date to "Dec 17":
  // must use 4:15 PM (> 3:00 PM) and stay on 2026-12-17 instead of rolling to 2027-12-17
  const tom2pm = parseQuickEvent({ input: "Sync tomorrow 2pm", now: thu3pm, timeZone: tz });
  let manual415State = selectQuickCreateTimeOption({
    rawParsedDraft: tom2pm,
    option: { dateKey: "2026-12-18", minuteOfDay: 16 * 60 + 15, disambiguate: "earlier" },
  });
  const editedToDec17 = parseQuickEvent({ input: "Sync Dec 17 2pm", now: thu3pm, timeZone: tz });
  manual415State = reconcileQuickCreateTimingOnInput(manual415State, editedToDec17, tz, thu3pm);
  const dec17Eval = evaluateQuickCreateTiming({
    rawParsedDraft: editedToDec17,
    state: manual415State,
    timeZone: tz,
  });
  assert.equal(dec17Eval.effectiveDraft.startIso, "2026-12-18T00:15:00.000Z"); // Dec 17, 2026 4:15 PM PST

  // (f) Multi-day range with appended time ("Sync Dec 20 - Dec 22 4pm") honors 4:00 PM across Dec 20..Dec 22
  const multiDayTimed = parseQuickEvent({
    input: "Sync Dec 20 - Dec 22 4pm",
    now: thu3pm,
    timeZone: tz,
  });
  assert.equal(multiDayTimed.isAllDay, false);
  assert.equal(multiDayTimed.startIso, "2026-12-21T00:00:00.000Z"); // Dec 20 4:00 PM PST
  assert.equal(multiDayTimed.endIso, "2026-12-23T00:30:00.000Z"); // Dec 22 4:30 PM PST
});
