import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MergedCalendarEvent, TimeSlotRange } from "../src/types/calendar";
import {
  buildRangesFromDrag,
  copySlotsText,
  createInitialSlotsState,
  extractBusyIntervals,
  formatSlots,
  getDerivedClipboardStatus,
  getEffectiveSlots,
  resolveSlotsEscapeAction,
  slotsReducer,
  subtractSlotRanges,
  trimSlotsAgainstEvents,
} from "../src/client/slots/formatSlots";
import { SlotsOverlay } from "../src/components/SlotsOverlay";

function makeEvent(
  overrides: Partial<MergedCalendarEvent> & { startIso: string; endIso: string }
): MergedCalendarEvent {
  return {
    mergeKey: `evt-${overrides.startIso}`,
    iCalUid: null,
    primaryEventId: `evt-${overrides.startIso}`,
    primaryAccountId: "acct-personal",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "P",
    title: "Meeting",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: null,
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [],
    updatedAt: "2026-12-11T00:00:00.000Z",
    ...overrides,
  };
}

test("extractBusyIntervals and trimSlotsAgainstEvents filter appropriately across accounts", () => {
  const events: MergedCalendarEvent[] = [
    // Confirmed meeting 10:30 - 11:00 PT (UTC-8 in Dec -> 18:30 - 19:00Z)
    makeEvent({
      mergeKey: "confirmed",
      startIso: "2026-12-15T18:30:00.000Z",
      endIso: "2026-12-15T19:00:00.000Z",
    }),
    // Cancelled event should not block
    makeEvent({
      mergeKey: "cancelled",
      startIso: "2026-12-15T19:00:00.000Z",
      endIso: "2026-12-15T20:00:00.000Z",
      status: "cancelled",
    }),
    // Declined across all accounts should not block
    makeEvent({
      mergeKey: "declined",
      startIso: "2026-12-15T20:00:00.000Z",
      endIso: "2026-12-15T21:00:00.000Z",
      isDeclinedAll: true,
    }),
    // All-day banner should not wipe out timed grid slots by default
    makeEvent({
      mergeKey: "allday",
      startIso: "2026-12-15T00:00:00.000Z",
      endIso: "2026-12-16T00:00:00.000Z",
      isAllDay: true,
    }),
    // Tentative and muted timed events still block by default
    makeEvent({
      mergeKey: "tentative-muted",
      startIso: "2026-12-15T22:00:00.000Z",
      endIso: "2026-12-15T23:00:00.000Z",
      isTentativeOnly: true,
      isMutedOnly: true,
      status: "tentative",
    }),
  ];

  assert.equal(extractBusyIntervals(events).length, 2);

  // Drag 10:00 - 12:00 PT across 10:30 - 11:00 meeting
  const trimmed = trimSlotsAgainstEvents(
    [{ startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T20:00:00.000Z" }],
    events
  );
  assert.deepEqual(trimmed, [
    { startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T18:30:00.000Z" },
    { startIso: "2026-12-15T19:00:00.000Z", endIso: "2026-12-15T20:00:00.000Z" },
  ]);

  // Merging adjacent selections before subtracting busy & applying 15m min preserves 10:00 - 10:40.
  const mergedBeforeTrim = trimSlotsAgainstEvents(
    [
      { startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T18:30:00.000Z" },
      { startIso: "2026-12-15T18:30:00.000Z", endIso: "2026-12-15T18:45:00.000Z" },
    ],
    [
      makeEvent({
        startIso: "2026-12-15T18:40:00.000Z",
        endIso: "2026-12-15T19:00:00.000Z",
      }),
    ]
  );
  assert.deepEqual(mergedBeforeTrim, [
    { startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T18:40:00.000Z" },
  ]);
});

test("formatSlots renders exact ticket PT and PT/ET strings and supports up to 5 timezones", () => {
  // Tue, Dec 15: 10:00am - 11:30am & 2:00pm - 4:00pm PT (PST = UTC-8)
  const slots: TimeSlotRange[] = [
    { startIso: "2026-12-15T22:00:00.000Z", endIso: "2026-12-16T00:00:00.000Z" },
    { startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T19:30:00.000Z" },
  ];

  const singleTz = formatSlots(slots, {
    timeZones: ["America/Los_Angeles"],
  });
  assert.equal(singleTz, "Tue, Dec 15: 10:00am – 11:30am, 2:00pm – 4:00pm PT");

  const dualTz = formatSlots(slots, {
    timeZones: ["America/Los_Angeles", "America/New_York"],
  });
  assert.equal(
    dualTz,
    "Tue, Dec 15: 10:00am – 11:30am, 2:00pm – 4:00pm PT (1:00pm – 2:30pm, 5:00pm – 7:00pm ET)"
  );

  // Five zones including Europe and Asia
  const fiveTz = formatSlots(
    [{ startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T19:30:00.000Z" }],
    {
      timeZones: [
        "America/Los_Angeles",
        "America/New_York",
        "Europe/London",
        "Europe/Berlin",
        "Asia/Singapore",
      ],
    }
  );
  assert.equal(
    fiveTz,
    "Tue, Dec 15: 10:00am – 11:30am PT (1:00pm – 2:30pm ET; 6:00pm – 7:30pm GMT; 7:00pm – 8:30pm CET; Wed, Dec 16: 2:00am – 3:30am SGT)"
  );
});

test("formatSlots handles cross-midnight secondary dates, Fall Back DST labels, and sub-minute rounding", () => {
  // 10:00pm - 11:30pm PT on Dec 15 -> Wed, Dec 16: 2:00pm - 3:30pm SGT
  const latePt = formatSlots(
    [{ startIso: "2026-12-16T06:00:00.000Z", endIso: "2026-12-16T07:30:00.000Z" }],
    { timeZones: ["America/Los_Angeles", "Asia/Singapore"] }
  );
  assert.equal(latePt, "Tue, Dec 15: 10:00pm – 11:30pm PT (Wed, Dec 16: 2:00pm – 3:30pm SGT)");

  // Fall Back transition slot: 1:45am PDT -> 1:15am PST (30 min across clock change)
  const crossFallBack = formatSlots(
    [{ startIso: "2026-11-01T08:45:00.000Z", endIso: "2026-11-01T09:15:00.000Z" }],
    { timeZones: ["America/Los_Angeles"] }
  );
  assert.equal(crossFallBack, "Sun, Nov 1: 1:45am PDT – 1:15am PST");

  // Repeated hour disambiguation keeps PDT / PST explicit even when endpoints match
  const repeatedPdt = formatSlots(
    [{ startIso: "2026-11-01T08:15:00.000Z", endIso: "2026-11-01T08:30:00.000Z" }],
    { timeZones: ["America/Los_Angeles"] }
  );
  assert.equal(repeatedPdt, "Sun, Nov 1: 1:15am – 1:30am PDT");

  // Sub-minute end of busy meeting (10:30:30) rounds slot start up to 10:31am
  const subMinuteSafe = formatSlots(
    [{ startIso: "2026-12-15T18:30:30.000Z", endIso: "2026-12-15T19:00:00.000Z" }],
    { timeZones: ["America/Los_Angeles"] }
  );
  assert.equal(subMinuteSafe, "Tue, Dec 15: 10:31am – 11:00am PT");
});

test("slotsReducer manages multi-pocket drags, cross-column bands, pocket deletion, Esc priority, and clipboard race guard", async () => {
  const days = ["2026-12-15", "2026-12-16", "2026-12-17"];
  const tz = "America/Los_Angeles";
  const events: MergedCalendarEvent[] = [
    makeEvent({
      startIso: "2026-12-15T18:30:00.000Z",
      endIso: "2026-12-15T19:00:00.000Z",
    }),
  ];

  // Cross-column drag builds one band per crossed day without overnight gaps
  const crossRanges = buildRangesFromDrag({
    days,
    anchorColumnIndex: 0,
    currentColumnIndex: 1,
    anchorMinutes: 540, // 9am
    currentMinutes: 600, // 10am
    timeZone: tz,
  });
  assert.equal(crossRanges.length, 2);

  let state = createInitialSlotsState(true);
  // Pocket 1: Tue 10:00 - 12:00 across 10:30 - 11:00 meeting
  state = slotsReducer(state, { type: "start-drag", pointerId: 1, columnIndex: 0, minutes: 600 });
  state = slotsReducer(state, {
    type: "commit-drag",
    days,
    timeZone: tz,
    columnIndex: 0,
    minutes: 720,
  });
  // Pocket 2: Tue 2:00 - 3:00pm
  state = slotsReducer(state, { type: "start-drag", pointerId: 2, columnIndex: 0, minutes: 840 });
  state = slotsReducer(state, {
    type: "commit-drag",
    days,
    timeZone: tz,
    columnIndex: 0,
    minutes: 900,
  });
  // Pocket 3: Wed 9:00 - 10:30am
  state = slotsReducer(state, { type: "start-drag", pointerId: 3, columnIndex: 1, minutes: 540 });
  state = slotsReducer(state, {
    type: "commit-drag",
    days,
    timeZone: tz,
    columnIndex: 1,
    minutes: 630,
  });

  // Start a 4th drag and cancel it: earlier 3 drags remain intact
  state = slotsReducer(state, { type: "start-drag", pointerId: 4, columnIndex: 2, minutes: 600 });
  assert.equal(
    resolveSlotsEscapeAction({
      pickerOpen: false,
      hasActiveDrag: state.activeDrag !== null,
      isSlotsActive: state.isActive,
    }),
    "cancel-drag"
  );
  state = slotsReducer(state, { type: "cancel-drag" });
  assert.equal(
    resolveSlotsEscapeAction({
      pickerOpen: false,
      hasActiveDrag: state.activeDrag !== null,
      isSlotsActive: state.isActive,
    }),
    "exit-slots"
  );

  const effective = getEffectiveSlots(state.committedRanges, events);
  assert.equal(effective.length, 4); // Tue 10-10:30, 11-12, 2-3; Wed 9-10:30
  assert.equal(
    formatSlots(effective, { timeZones: [tz] }),
    "Tue, Dec 15: 10:00am – 10:30am, 11:00am – 12:00pm, 2:00pm – 3:00pm PT\nWed, Dec 16: 9:00am – 10:30am PT"
  );

  // Remove just the 2:00-3:00pm pocket
  state = slotsReducer(state, {
    type: "remove-effective-slot",
    range: effective[2],
  });
  const afterRemove = getEffectiveSlots(state.committedRanges, events);
  assert.equal(afterRemove.length, 3);

  // Late clipboard resolution for older text must not overwrite status of newer text
  state = slotsReducer(state, {
    type: "clipboard-result",
    submittedText: "old text",
    currentText: "new text",
    ok: true,
  });
  assert.equal(state.clipboardStatus, "idle");

  // Empty text never overwrites clipboard
  let writes = 0;
  const emptyRes = await copySlotsText("", async () => {
    writes += 1;
  });
  assert.deepEqual(emptyRes, { ok: false, attempted: false });
  assert.equal(writes, 0);

  const okRes = await copySlotsText("Tue, Dec 15: 10:00am – 11:00am PT", async () => {
    writes += 1;
  });
  assert.deepEqual(okRes, { ok: true, attempted: true });
  assert.equal(writes, 1);
});

test("SlotsOverlay renders HUD and column overlays cleanly via SSR", () => {
  const html = renderToStaticMarkup(
    React.createElement(SlotsOverlay, {
      active: true,
      days: ["2026-12-15", "2026-12-16"],
      primaryTimeZone: "America/Los_Angeles",
      displayTimeZones: ["America/Los_Angeles", "America/New_York"],
      events: [],
      onExit: () => {},
    })
  );
  assert.match(html, /data-slots-hud="true"/);
  assert.match(html, /data-slots-grid-overlay="true"/);
  assert.match(html, /select-text/);

  // Fall Back day renders explicit occurrence toggle in HUD
  const fallBackHtml = renderToStaticMarkup(
    React.createElement(SlotsOverlay, {
      active: true,
      days: ["2026-11-01"],
      primaryTimeZone: "America/Los_Angeles",
      events: [],
      onExit: () => {},
    })
  );
  assert.match(fallBackHtml, /data-slots-fallback-toggle="true"/);
});

test("regression checks: inward rounding, full-day UTC, 1:45am PDT-1:00am PST, stale copy status, and combined preview", () => {
  // 10:30:30 to 10:45:30 rounds inward to 10:31-10:45 (14m < 15m min) -> dropped from both grid and copy
  const subMinuteBelowMin = trimSlotsAgainstEvents(
    [{ startIso: "2026-12-15T18:30:30.000Z", endIso: "2026-12-15T18:45:30.000Z" }],
    []
  );
  assert.deepEqual(subMinuteBelowMin, []);

  // Full-day 24h UTC span includes next day's end date instead of "12:00am - 12:00am"
  const fullDayUtc = formatSlots(
    [{ startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-16T00:00:00.000Z" }],
    { timeZones: ["UTC"] }
  );
  assert.equal(fullDayUtc, "Tue, Dec 15: 12:00am – Wed, Dec 16 12:00am UTC");

  // 1:45am PDT to 1:00am PST prints both endpoint instant labels
  const fallBackEndBoundary = formatSlots(
    [{ startIso: "2026-11-01T08:45:00.000Z", endIso: "2026-11-01T09:00:00.000Z" }],
    { timeZones: ["America/Los_Angeles"] }
  );
  assert.equal(fallBackEndBoundary, "Sun, Nov 1: 1:45am PDT – 1:00am PST");

  // Copy 10-11, then a meeting 10:30-11 loads -> preview updates to 10-10:30 and clipboardStatus drops "copied"
  let state = createInitialSlotsState(true);
  state = slotsReducer(state, {
    type: "add-ranges",
    ranges: [{ startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T19:00:00.000Z" }],
  });
  const initialText = formatSlots(getEffectiveSlots(state.committedRanges, []), {
    timeZones: ["America/Los_Angeles"],
  });
  state = slotsReducer(state, {
    type: "clipboard-result",
    submittedText: initialText,
    currentText: initialText,
    ok: true,
  });
  assert.equal(getDerivedClipboardStatus(state, initialText), "copied");

  const updatedAfterConflict = formatSlots(
    getEffectiveSlots(state.committedRanges, [
      makeEvent({
        startIso: "2026-12-15T18:30:00.000Z",
        endIso: "2026-12-15T19:00:00.000Z",
      }),
    ]),
    { timeZones: ["America/Los_Angeles"] }
  );
  assert.equal(updatedAfterConflict, "Tue, Dec 15: 10:00am – 10:30am PT");
  assert.equal(getDerivedClipboardStatus(state, updatedAfterConflict), "idle");

  // Combined preview with 10-10:30 committed + 10:30-10:45 drag around 10:40 meeting shows 10:30-10:40 extension
  const committed = [{ startIso: "2026-12-15T18:00:00.000Z", endIso: "2026-12-15T18:30:00.000Z" }];
  const rawDrag = [{ startIso: "2026-12-15T18:30:00.000Z", endIso: "2026-12-15T18:45:00.000Z" }];
  const conflictAt1040 = [
    makeEvent({
      startIso: "2026-12-15T18:40:00.000Z",
      endIso: "2026-12-15T19:00:00.000Z",
    }),
  ];
  const combined = trimSlotsAgainstEvents([...committed, ...rawDrag], conflictAt1040);
  const deltaPreview = subtractSlotRanges(combined, committed);
  assert.deepEqual(deltaPreview, [
    { startIso: "2026-12-15T18:30:00.000Z", endIso: "2026-12-15T18:40:00.000Z" },
  ]);

  // Escape priority: open picker yields before cancelling drag or exiting Slots
  assert.equal(
    resolveSlotsEscapeAction({
      pickerOpen: true,
      hasActiveDrag: false,
      isSlotsActive: true,
    }),
    "close-picker"
  );
});
