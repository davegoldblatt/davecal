import test from "node:test";
import assert from "node:assert/strict";
import type { MergedCalendarEvent } from "../src/types/calendar";
import {
  buildEventSearchIndex,
  searchEvents,
} from "../src/client/keyboard/search";

function makeSearchEvent(
  id: number,
  overrides: Partial<MergedCalendarEvent> = {}
): MergedCalendarEvent {
  return {
    mergeKey: `evt-${id}`,
    iCalUid: `uid-${id}`,
    primaryEventId: `p-${id}`,
    primaryAccountId: "acc-1",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "Personal",
    title: `Routine Checkin ${id}`,
    description: "Weekly operational notes",
    location: "Room B",
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T18:30:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: "owner@example.com",
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-1",
        eventId: `p-${id}`,
        googleEventId: `g-${id}`,
        email: "personal@gmail.com",
        shortLabel: "Personal",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
    updatedAt: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

test("searchEvents ranks matches across title, attendee name/email, location, description, and account shortLabel", () => {
  const titleMatch = makeSearchEvent(1, {
    title: "Jordan Roadmap Sync",
    description: null,
    location: null,
  });
  const attendeeMatch = makeSearchEvent(2, {
    title: "Product Coffee",
    attendees: [
      {
        email: "jordan@acme.example",
        displayName: "Jordan Lee",
        responseStatus: "accepted",
      },
    ],
  });
  const accountMatch = makeSearchEvent(3, {
    title: "Quarterly Board Prep",
    primaryShortLabel: "Acme Workspace",
    participations: [
      {
        accountId: "acc-2",
        subCalendarId: "cal-2",
        eventId: "p-3",
        googleEventId: "g-3",
        email: "alex@acme.example",
        shortLabel: "Acme Workspace",
        colorHex: "#059669",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
  });
  const locationMatch = makeSearchEvent(4, {
    title: "Lunch",
    location: "Harbor Roasters",
  });
  const descriptionMatch = makeSearchEvent(5, {
    title: "Quick Chat",
    description: "Discuss Jordan Q1 hiring plan and Harbor offsite",
  });

  const all = [descriptionMatch, locationMatch, accountMatch, attendeeMatch, titleMatch];

  // Title beats attendee beats description for "jordan".
  const jordanHits = searchEvents(all, "jordan", {
    now: new Date("2026-12-11T10:00:00.000Z"),
  });
  assert.deepEqual(
    jordanHits.hits.map((h) => h.event.mergeKey),
    ["evt-1", "evt-2", "evt-5"]
  );

  // Account shortLabel matching.
  const acctHits = searchEvents(all, "acme workspace", {
    now: new Date("2026-12-11T10:00:00.000Z"),
  });
  assert.equal(acctHits.hits[0]?.event.mergeKey, "evt-3");
  assert.ok(acctHits.hits[0]?.matchedFields.includes("account"));

  // Multi-token AND match spanning title + location.
  const lunchHarbor = searchEvents(all, "lunch harbor");
  assert.deepEqual(
    lunchHarbor.hits.map((h) => h.event.mergeKey),
    ["evt-4"]
  );

  // Cancelled events excluded by default.
  const cancelled = makeSearchEvent(6, {
    title: "Jordan Cancelled",
    status: "cancelled",
  });
  const withoutCancelled = searchEvents([...all, cancelled], "jordan");
  assert.equal(
    withoutCancelled.hits.some((h) => h.event.mergeKey === "evt-6"),
    false
  );
});

test("searchEvents preserves strict field hierarchy (title > attendee > account > location > description) for competing matches of the same word", () => {
  const now = new Date("2026-12-11T10:00:00.000Z");
  const titleWholeWord = makeSearchEvent(10, {
    title: "Q1 Work Plan",
    location: null,
    description: null,
  });
  const titleSubstring = makeSearchEvent(11, {
    title: "Homework Review",
    location: null,
    description: null,
  });
  const attendeeMatch = makeSearchEvent(12, {
    title: "Coffee Chat",
    location: null,
    description: null,
    attendees: [
      {
        email: "work@example.com",
        displayName: "Work Ops",
        responseStatus: "accepted",
      },
    ],
  });
  const accountMatch = makeSearchEvent(13, {
    title: "Dentist Appointment",
    location: null,
    description: null,
    primaryShortLabel: "Work",
    participations: [
      {
        accountId: "acc-work",
        subCalendarId: "cal-work",
        eventId: "p-13",
        googleEventId: "g-13",
        email: "owner@work.example",
        shortLabel: "Work",
        colorHex: "#059669",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
  });
  const locationMatch = makeSearchEvent(14, {
    title: "Afternoon Errand",
    location: "Work Lounge",
    description: null,
  });
  const descriptionMatch = makeSearchEvent(15, {
    title: "Evening Walk",
    location: null,
    description: "Work notes follow-up",
  });

  const competing = [
    descriptionMatch,
    locationMatch,
    accountMatch,
    attendeeMatch,
    titleSubstring,
    titleWholeWord,
  ];
  const ranked = searchEvents(competing, "work", { now });
  assert.deepEqual(
    ranked.hits.map((h) => h.event.mergeKey),
    ["evt-10", "evt-11", "evt-12", "evt-13", "evt-14", "evt-15"]
  );
});

test("indexed search query executes in under 20ms across 5,000 events (measured separately from index construction)", () => {
  const dataset: MergedCalendarEvent[] = [];
  const baseMs = Date.parse("2025-01-01T16:00:00.000Z");

  for (let i = 0; i < 5000; i++) {
    const start = new Date(baseMs + i * 3_600_000).toISOString();
    const end = new Date(baseMs + i * 3_600_000 + 1_800_000).toISOString();
    dataset.push(
      makeSearchEvent(i, {
        title:
          i === 4200
            ? "Morgan Architecture Review"
            : i % 100 === 0
            ? `Studio Portfolio Sync ${i}`
            : `Engineering Standup ${i}`,
        startIso: start,
        endIso: end,
        location: i % 50 === 0 ? "Corner Roasters" : "Google Meet",
        description:
          i === 4200
            ? "Deep dive on keyboard latency and search ranking"
            : `Notes for block ${i}`,
        attendees: [
          {
            email: `person${i % 40}@example.com`,
            displayName: i === 4200 ? "Morgan" : `Teammate ${i % 40}`,
            responseStatus: "accepted",
          },
        ],
      })
    );
  }

  // Build index separately before measuring query passes.
  const index = buildEventSearchIndex(dataset);
  assert.equal(index.entries.length, 5000);

  // Warm one query, then measure repeated queries.
  searchEvents(index, "standup");

  const queries = [
    "morgan architecture",
    "corner roasters",
    "studio",
    "person12@example.com",
    "keyboard latency",
  ];

  for (const q of queries) {
    const res = searchEvents(index, q, {
      limit: 50,
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.ok(res.hits.length >= 1, `Expected hit for ${q}`);
    assert.ok(
      res.elapsedMs < 20,
      `Expected query "${q}" < 20ms, got ${res.elapsedMs.toFixed(2)}ms`
    );
  }

  const morgan = searchEvents(index, "morgan architecture");
  assert.equal(morgan.hits[0]?.event.mergeKey, "evt-4200");
});
