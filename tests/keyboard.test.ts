import test from "node:test";
import assert from "node:assert/strict";
import type { AccountRecord, MergedCalendarEvent } from "../src/types/calendar";
import {
  dispatchKeyboardAction,
  extractDigitKey,
  isEditableDomTarget,
  isInteractiveDomControl,
  type KeyboardDispatchContext,
  type KeyboardEventLike,
} from "../src/client/keyboard/dispatcher";
import { handleDialogTabTrap } from "../src/client/keyboard/focusTrap";
import {
  extractMeetingUrl,
  resolveJoinableMeeting,
  resolveRsvpTarget,
  sortEventsChronologically,
  stepFocusedEvent,
} from "../src/client/keyboard/events";
import {
  getShortcutsByCategory,
  SHORTCUT_CATEGORIES,
} from "../src/client/keyboard/shortcuts";

function makeAccount(
  id: string,
  shortLabel: string,
  enabled = true
): AccountRecord {
  const now = "2026-12-11T10:00:00.000Z";
  return {
    id,
    email: `${shortLabel.toLowerCase()}@example.com`,
    displayName: shortLabel,
    shortLabel,
    colorHex: "#2563EB",
    enabled,
    lastSyncedAt: now,
    syncError: null,
    changeSeq: "1",
    createdAt: now,
    updatedAt: now,
  };
}

function makeEvent(
  overrides: Partial<MergedCalendarEvent> & {
    mergeKey: string;
    startIso: string;
    endIso: string;
    title: string;
  }
): MergedCalendarEvent {
  return {
    iCalUid: null,
    primaryEventId: `evt-${overrides.mergeKey}`,
    primaryAccountId: "acc-1",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "Personal",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: "host@example.com",
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-1",
        eventId: `evt-${overrides.mergeKey}`,
        googleEventId: `g-${overrides.mergeKey}`,
        email: "personal@example.com",
        shortLabel: "Personal",
        colorHex: "#2563EB",
        selfResponseStatus: "needsAction",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
    updatedAt: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

function key(
  k: string,
  mods: Partial<KeyboardEventLike> = {}
): KeyboardEventLike {
  return {
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  };
}

const ACCOUNTS: AccountRecord[] = [
  makeAccount("acc-1", "Personal", false), // hidden first account must keep slot 1
  makeAccount("acc-2", "Work", true), // second account stays slot 2
  makeAccount("acc-3", "Studio", true),
];

const EVENTS: MergedCalendarEvent[] = [
  makeEvent({
    mergeKey: "m-late",
    title: "Afternoon Sync",
    startIso: "2026-12-11T22:00:00.000Z",
    endIso: "2026-12-11T23:00:00.000Z",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
  }),
  makeEvent({
    mergeKey: "m-early",
    title: "Morning Standup",
    startIso: "2026-12-11T17:00:00.000Z",
    endIso: "2026-12-11T17:30:00.000Z",
    description:
      "Agenda: https://docs.google.com/document/d/123\nVideo: https://us06web.zoom.us/j/99887766",
  }),
];

function makeContext(
  overrides: Partial<KeyboardDispatchContext> = {}
): KeyboardDispatchContext {
  return {
    viewMode: "week",
    nDays: 4,
    anchorDate: new Date("2026-12-11T20:00:00.000Z"),
    timeZone: "America/Los_Angeles",
    visibleEvents: EVENTS,
    allEvents: EVENTS,
    accounts: ACCOUNTS,
    focusedMergeKey: null,
    selectedMergeKey: null,
    activeOverlay: "none",
    now: new Date("2026-12-11T22:15:00.000Z"),
    ...overrides,
  };
}

test("navigation, view switches, and chronological j/k cycling", () => {
  const ctx = makeContext();

  const stepNext = dispatchKeyboardAction(key("l"), ctx);
  assert.equal(stepNext?.type, "step-period");
  if (stepNext?.type === "step-period") {
    assert.equal(stepNext.direction, 1);
  }

  const stepPrev = dispatchKeyboardAction(key("ArrowLeft"), ctx);
  assert.equal(stepPrev?.type, "step-period");
  if (stepPrev?.type === "step-period") {
    assert.equal(stepPrev.direction, -1);
  }

  assert.equal(dispatchKeyboardAction(key("t"), ctx)?.type, "today");

  const dayView = dispatchKeyboardAction(key("d"), ctx);
  assert.deepEqual(dayView, { type: "set-view", viewMode: "day" });

  const weekView = dispatchKeyboardAction(key("w"), ctx);
  assert.deepEqual(weekView, { type: "set-view", viewMode: "week" });

  const monthView = dispatchKeyboardAction(key("m"), ctx);
  assert.deepEqual(monthView, { type: "set-view", viewMode: "month" });

  for (const digit of [2, 3, 4, 5, 6, 7]) {
    const nDayView = dispatchKeyboardAction(
      key(String(digit), { code: `Digit${digit}` }),
      ctx
    );
    assert.deepEqual(nDayView, {
      type: "set-view",
      viewMode: "nday",
      nDays: digit,
    });
  }

  const firstFocus = dispatchKeyboardAction(key("j"), ctx);
  assert.equal(firstFocus?.type, "focus-event");
  if (firstFocus?.type === "focus-event") {
    assert.equal(firstFocus.event.mergeKey, "m-early");
  }

  const secondFocus = dispatchKeyboardAction(
    key("j"),
    makeContext({ focusedMergeKey: "m-early" })
  );
  assert.equal(secondFocus?.type, "focus-event");
  if (secondFocus?.type === "focus-event") {
    assert.equal(secondFocus.event.mergeKey, "m-late");
  }

  const wrapToFirst = dispatchKeyboardAction(
    key("ArrowDown"),
    makeContext({ focusedMergeKey: "m-late" })
  );
  assert.equal(wrapToFirst?.type, "focus-event");
  if (wrapToFirst?.type === "focus-event") {
    assert.equal(wrapToFirst.event.mergeKey, "m-early");
  }

  const wrapBack = dispatchKeyboardAction(
    key("k"),
    makeContext({ focusedMergeKey: "m-early" })
  );
  assert.equal(wrapBack?.type, "focus-event");
  if (wrapBack?.type === "focus-event") {
    assert.equal(wrapBack.event.mergeKey, "m-late");
  }
});

test("j/k focus never arms RSVP, while selected event routes y/n/m to exact participation account and Shift+M keeps month switch", () => {
  const sharedEvent = makeEvent({
    mergeKey: "shared-1",
    title: "Cross-Account Review",
    primaryAccountId: "acc-1",
    primaryEventId: "evt-personal",
    startIso: "2026-12-11T19:00:00.000Z",
    endIso: "2026-12-11T20:00:00.000Z",
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-1",
        eventId: "evt-personal",
        googleEventId: "g-1",
        email: "personal@example.com",
        shortLabel: "Personal",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "writer",
      },
      {
        accountId: "acc-2",
        subCalendarId: "cal-2",
        eventId: "evt-work-copy",
        googleEventId: "g-2",
        email: "work@example.com",
        shortLabel: "Work",
        colorHex: "#059669",
        selfResponseStatus: "needsAction",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
  });

  // Grid focus via j/k does NOT trigger RSVP on y/n/m (`m` stays month view).
  const focusedOnlyCtx = makeContext({
    visibleEvents: [sharedEvent],
    allEvents: [sharedEvent],
    focusedMergeKey: "shared-1",
    selectedMergeKey: null,
  });
  assert.equal(dispatchKeyboardAction(key("y"), focusedOnlyCtx), null);
  assert.equal(dispatchKeyboardAction(key("n"), focusedOnlyCtx), null);
  assert.deepEqual(dispatchKeyboardAction(key("m"), focusedOnlyCtx), {
    type: "set-view",
    viewMode: "month",
  });
  assert.equal(
    dispatchKeyboardAction(key("Enter"), focusedOnlyCtx)?.type,
    "open-event"
  );
  assert.equal(
    dispatchKeyboardAction(key("e"), focusedOnlyCtx)?.type,
    "edit-event"
  );
  assert.equal(
    dispatchKeyboardAction(key("Backspace"), focusedOnlyCtx)?.type,
    "delete-event"
  );

  // Selected event with second account chosen routes RSVP to acc-2's own eventId.
  const selectedSecondCtx = makeContext({
    visibleEvents: [sharedEvent],
    allEvents: [sharedEvent],
    selectedMergeKey: "shared-1",
    preferredRsvpAccountId: "acc-2",
    activeOverlay: "event-popover",
  });

  assert.deepEqual(dispatchKeyboardAction(key("y"), selectedSecondCtx), {
    type: "rsvp-event",
    mergeKey: "shared-1",
    accountId: "acc-2",
    eventId: "evt-work-copy",
    subCalendarId: "cal-2",
    responseStatus: "accepted",
  });
  assert.deepEqual(dispatchKeyboardAction(key("n"), selectedSecondCtx), {
    type: "rsvp-event",
    mergeKey: "shared-1",
    accountId: "acc-2",
    eventId: "evt-work-copy",
    subCalendarId: "cal-2",
    responseStatus: "declined",
  });
  assert.deepEqual(dispatchKeyboardAction(key("m"), selectedSecondCtx), {
    type: "rsvp-event",
    mergeKey: "shared-1",
    accountId: "acc-2",
    eventId: "evt-work-copy",
    subCalendarId: "cal-2",
    responseStatus: "tentative",
  });

  // Shift+M always switches to Month view even while event popover is open.
  assert.deepEqual(
    dispatchKeyboardAction(key("M", { shiftKey: true }), selectedSecondCtx),
    { type: "set-view", viewMode: "month" }
  );

  // Stale selectedMergeKey after sync removal does not emit RSVP or delete.
  const staleCtx = makeContext({
    visibleEvents: [],
    allEvents: [],
    selectedMergeKey: "deleted-merge-key",
  });
  assert.equal(dispatchKeyboardAction(key("m"), staleCtx)?.type, "set-view");
  assert.equal(dispatchKeyboardAction(key("Delete"), staleCtx), null);

  assert.deepEqual(resolveRsvpTarget(sharedEvent, "acc-2"), {
    mergeKey: "shared-1",
    accountId: "acc-2",
    eventId: "evt-work-copy",
    subCalendarId: "cal-2",
  });
});

test("macOS Opt+1..9 symbols, fixed account ordering, Cmd+0, and Cmd+R vs Cmd+Shift+R", () => {
  const ctx = makeContext();

  // Hidden account 1 keeps account 2 at index 2 (`Cmd+2` and `Opt+2`).
  assert.deepEqual(
    dispatchKeyboardAction(
      key("2", { metaKey: true, code: "Digit2" }),
      ctx
    ),
    { type: "toggle-account", accountId: "acc-2", accountIndex: 2 }
  );

  // macOS Option+2 produces e.key === "™" with e.code === "Digit2".
  assert.deepEqual(
    dispatchKeyboardAction(
      key("™", { altKey: true, code: "Digit2" }),
      ctx
    ),
    { type: "solo-account", accountId: "acc-2", accountIndex: 2 }
  );

  assert.equal(extractDigitKey({ key: "¡", code: "Digit1" }), 1);
  assert.equal(extractDigitKey({ key: "ª", code: "Digit9" }), 9);

  assert.deepEqual(
    dispatchKeyboardAction(key("0", { metaKey: true, code: "Digit0" }), ctx),
    { type: "show-all-accounts" }
  );

  assert.deepEqual(
    dispatchKeyboardAction(key("r", { metaKey: true }), ctx),
    { type: "sync" }
  );

  // Cmd+Shift+R stays untouched for browser hard reload.
  assert.equal(
    dispatchKeyboardAction(key("r", { metaKey: true, shiftKey: true }), ctx),
    null
  );
});

test("suppression rules, repeat guard, Quick Create Cmd+2 ownership, and Esc precedence", () => {
  // Repeat guard prevents held Cmd+1 or F from flickering, while allowing held j/l.
  assert.equal(
    dispatchKeyboardAction(
      key("1", { metaKey: true, code: "Digit1", repeat: true }),
      makeContext()
    ),
    null
  );
  assert.equal(
    dispatchKeyboardAction(key("F", { shiftKey: true, repeat: true }), makeContext()),
    null
  );
  assert.equal(
    dispatchKeyboardAction(key("j", { repeat: true }), makeContext())?.type,
    "focus-event"
  );
  assert.equal(
    dispatchKeyboardAction(key("l", { repeat: true }), makeContext())?.type,
    "step-period"
  );

  // Quick Create owns Cmd+2 and single keys while open.
  const quickCreateCtx = makeContext({
    activeOverlay: "quick-create",
    isModalOpen: true,
  });
  assert.equal(
    dispatchKeyboardAction(key("2", { metaKey: true, code: "Digit2" }), quickCreateCtx),
    null
  );
  assert.equal(dispatchKeyboardAction(key("y"), quickCreateCtx), null);
  assert.equal(dispatchKeyboardAction(key("Escape"), quickCreateCtx), null);

  // Production workspace sets activeOverlay: "quick-create" with isModalOpen: false.
  const quickCreateProdCtx = makeContext({
    activeOverlay: "quick-create",
    isModalOpen: false,
  });
  assert.equal(dispatchKeyboardAction(key("Escape"), quickCreateProdCtx), null);
  assert.equal(
    dispatchKeyboardAction(key("2", { metaKey: true, code: "Digit2" }), quickCreateProdCtx),
    null
  );
  assert.equal(dispatchKeyboardAction(key("c"), quickCreateProdCtx), null);
  assert.equal(dispatchKeyboardAction(key("a"), quickCreateProdCtx), null);

  // Editable targets suppress shortcuts cleanly.
  assert.equal(
    dispatchKeyboardAction(
      key("h"),
      makeContext({ isEditableTarget: true })
    ),
    null
  );
  assert.equal(isEditableDomTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
  assert.equal(
    isEditableDomTarget({ isContentEditable: true } as unknown as EventTarget),
    true
  );

  // IME composing or defaultPrevented is ignored.
  assert.equal(
    dispatchKeyboardAction(key("j", { isComposing: true }), makeContext()),
    null
  );
  assert.equal(
    dispatchKeyboardAction(key("t", { defaultPrevented: true }), makeContext()),
    null
  );

  // Stacked Escape priority: Command Center -> Search -> HUD -> Slots -> Clear selection.
  assert.deepEqual(
    dispatchKeyboardAction(
      key("Escape"),
      makeContext({ activeOverlay: "command-center", isSlotsActive: true })
    ),
    { type: "close-command-center" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      key("Escape"),
      makeContext({ activeOverlay: "search", isSlotsActive: true })
    ),
    { type: "close-search" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      key("Escape"),
      makeContext({ activeOverlay: "shortcut-hud", isSlotsActive: true })
    ),
    { type: "close-shortcut-hud" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      key("Escape"),
      makeContext({ activeOverlay: "slots", isSlotsActive: true, selectedMergeKey: "m-late" })
    ),
    { type: "exit-slots" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      key("Escape"),
      makeContext({ activeOverlay: "none", selectedMergeKey: "m-late" })
    ),
    { type: "clear-selection" }
  );

  // Cmd+K toggles Command Center, and F/f toggles HUD.
  assert.deepEqual(
    dispatchKeyboardAction(key("k", { metaKey: true }), makeContext()),
    { type: "toggle-command-center" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(key("F", { shiftKey: true }), makeContext()),
    { type: "toggle-shortcut-hud" }
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      key("f"),
      makeContext({ activeOverlay: "shortcut-hud" })
    ),
    { type: "toggle-shortcut-hud" }
  );
});

test("video meeting resolver (v) prioritizes selected > active > upcoming, skips cancelled/declined/muted/all-day and rejects unsafe links", () => {
  const agendaOnly = makeEvent({
    mergeKey: "agenda",
    title: "Doc Review",
    startIso: "2026-12-11T22:10:00.000Z",
    endIso: "2026-12-11T22:50:00.000Z",
    description: "Read https://docs.google.com/document/d/abc before meeting",
  });
  assert.equal(extractMeetingUrl(agendaOnly), null);

  const xssEvent = makeEvent({
    mergeKey: "xss",
    title: "Unsafe",
    startIso: "2026-12-11T22:10:00.000Z",
    endIso: "2026-12-11T22:50:00.000Z",
    conferenceUrl: "javascript:alert(1)",
  });
  assert.equal(extractMeetingUrl(xssEvent), null);

  const mutedActive = makeEvent({
    mergeKey: "muted-active",
    title: "Muted Active",
    startIso: "2026-12-11T22:00:00.000Z",
    endIso: "2026-12-11T23:00:00.000Z",
    isMutedOnly: true,
    conferenceUrl: "https://meet.google.com/muted-call",
  });

  const declinedActive = makeEvent({
    mergeKey: "declined-active",
    title: "Declined Active",
    startIso: "2026-12-11T22:00:00.000Z",
    endIso: "2026-12-11T23:00:00.000Z",
    isDeclinedAll: true,
    conferenceUrl: "https://meet.google.com/declined-call",
  });

  const allDayWithMeet = makeEvent({
    mergeKey: "all-day",
    title: "Conference Day",
    startIso: "2026-12-11T00:00:00.000Z",
    endIso: "2026-12-12T00:00:00.000Z",
    isAllDay: true,
    conferenceUrl: "https://meet.google.com/all-day",
  });

  const upcomingZoom = makeEvent({
    mergeKey: "upcoming-zoom",
    title: "Upcoming Zoom",
    startIso: "2026-12-11T23:00:00.000Z",
    endIso: "2026-12-11T23:30:00.000Z",
    location: "https://us02web.zoom.us/j/123456789?pwd=xyz",
  });

  const activeMeet = makeEvent({
    mergeKey: "active-meet",
    title: "Active Meet",
    startIso: "2026-12-11T22:00:00.000Z",
    endIso: "2026-12-11T22:45:00.000Z",
    conferenceUrl: "https://meet.google.com/active-call",
  });

  // `now` = 22:15Z: activeMeet (22:00-22:45) beats upcomingZoom (23:00-23:30) and ignores muted/declined/all-day/agenda.
  const activeRes = resolveJoinableMeeting(
    [agendaOnly, xssEvent, mutedActive, declinedActive, allDayWithMeet, upcomingZoom, activeMeet],
    null,
    new Date("2026-12-11T22:15:00.000Z")
  );
  assert.deepEqual(
    activeRes ? { key: activeRes.event.mergeKey, url: activeRes.url, source: activeRes.source } : null,
    {
      key: "active-meet",
      url: "https://meet.google.com/active-call",
      source: "active",
    }
  );

  // At exact endMs (22:45Z), activeMeet has ended (`start <= now < end`) so upcomingZoom is chosen.
  const upcomingRes = resolveJoinableMeeting(
    [activeMeet, upcomingZoom],
    null,
    new Date("2026-12-11T22:45:00.000Z")
  );
  assert.deepEqual(
    upcomingRes ? { key: upcomingRes.event.mergeKey, source: upcomingRes.source } : null,
    { key: "upcoming-zoom", source: "upcoming" }
  );

  // Selected event overrides active/upcoming even while browsing another month (`visibleEvents` empty).
  const action = dispatchKeyboardAction(
    key("v"),
    makeContext({
      visibleEvents: [],
      allEvents: [activeMeet, upcomingZoom],
      selectedMergeKey: "upcoming-zoom",
      now: new Date("2026-12-11T22:15:00.000Z"),
    })
  );
  assert.equal(action?.type, "join-meeting");
  if (action?.type === "join-meeting") {
    assert.equal(action.event.mergeKey, "upcoming-zoom");
    assert.equal(action.source, "selected");
  }
});

test("shortcut HUD catalog covers all 4 required groups and chronological sorter handles mixed offsets", () => {
  const grouped = getShortcutsByCategory();
  assert.deepEqual(Object.keys(grouped), [...SHORTCUT_CATEGORIES]);
  for (const cat of SHORTCUT_CATEGORIES) {
    assert.ok(grouped[cat].length >= 4, `Expected shortcuts in ${cat}`);
  }

  const ordered = sortEventsChronologically(
    [
      makeEvent({
        mergeKey: "b",
        title: "Second",
        startIso: "2026-12-11T10:00:00-08:00", // 18:00Z
        endIso: "2026-12-11T11:00:00-08:00",
      }),
      makeEvent({
        mergeKey: "a",
        title: "First",
        startIso: "2026-12-11T17:00:00Z", // 17:00Z
        endIso: "2026-12-11T17:30:00Z",
      }),
    ],
    "America/Los_Angeles"
  );
  assert.deepEqual(
    ordered.map((e) => e.mergeKey),
    ["a", "b"]
  );
  assert.equal(stepFocusedEvent([], null, 1), null);
});

test("j/k sorts all-day events by displayed calendar date rather than UTC midnight, and Enter yields to focused buttons/links", () => {
  const tz = "America/Los_Angeles";
  const xmasEve6pm = makeEvent({
    mergeKey: "xmas-eve-6pm",
    title: "Christmas Eve Dinner",
    startIso: "2026-12-25T02:00:00.000Z", // Dec 24 6:00 PM PST
    endIso: "2026-12-25T04:00:00.000Z",
  });
  const xmasAllDay = makeEvent({
    mergeKey: "xmas-all-day",
    title: "Christmas Day",
    startIso: "2026-12-25T00:00:00.000Z",
    endIso: "2026-12-26T00:00:00.000Z",
    isAllDay: true,
  });
  const xmasMorning9am = makeEvent({
    mergeKey: "xmas-morning",
    title: "Christmas Brunch",
    startIso: "2026-12-25T17:00:00.000Z", // Dec 25 9:00 AM PST
    endIso: "2026-12-25T18:00:00.000Z",
  });

  const sorted = sortEventsChronologically(
    [xmasMorning9am, xmasAllDay, xmasEve6pm],
    tz
  );
  assert.deepEqual(
    sorted.map((e) => e.mergeKey),
    ["xmas-eve-6pm", "xmas-all-day", "xmas-morning"]
  );

  // When a button/link has focus after j highlighted an event, Enter must not hijack activation.
  assert.equal(
    dispatchKeyboardAction(
      key("Enter"),
      makeContext({
        visibleEvents: sorted,
        focusedMergeKey: "xmas-eve-6pm",
        isInteractiveControl: true,
      })
    ),
    null
  );
  assert.equal(
    isInteractiveDomControl({
      closest: (sel: string) =>
        sel.includes("button") ? { tagName: "BUTTON" } : null,
    } as unknown as EventTarget),
    true
  );
  assert.equal(
    isInteractiveDomControl({
      closest: (sel: string) =>
        sel.includes("data-calendar-event") ? { dataset: {} } : null,
    } as unknown as EventTarget),
    false
  );
});

test("same-account multi-calendar RSVP picks writable copy or explicit preferredRsvpEventId over read-only copy", () => {
  const sameAccountTwoCalendars = makeEvent({
    mergeKey: "same-acct-dup",
    title: "All Hands",
    primaryAccountId: "acc-1",
    primaryEventId: "evt-readonly",
    startIso: "2026-12-11T19:00:00.000Z",
    endIso: "2026-12-11T20:00:00.000Z",
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-team-readonly",
        eventId: "evt-readonly",
        googleEventId: "g-ro",
        email: "owner@company.example",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "needsAction",
        isMutedCalendar: false,
        accessRole: "reader",
      },
      {
        accountId: "acc-1",
        subCalendarId: "cal-primary-writable",
        eventId: "evt-writable",
        googleEventId: "g-rw",
        email: "owner@company.example",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "needsAction",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
  });

  // Even when the read-only copy appears first for acc-1, writable copy wins by default.
  assert.deepEqual(resolveRsvpTarget(sameAccountTwoCalendars, "acc-1"), {
    mergeKey: "same-acct-dup",
    accountId: "acc-1",
    eventId: "evt-writable",
    subCalendarId: "cal-primary-writable",
  });

  // Explicit preferredRsvpEventId passed through dispatcher chooses that exact copy.
  const action = dispatchKeyboardAction(
    key("m"),
    makeContext({
      visibleEvents: [sameAccountTwoCalendars],
      allEvents: [sameAccountTwoCalendars],
      selectedMergeKey: "same-acct-dup",
      preferredRsvpAccountId: "acc-1",
      preferredRsvpEventId: "evt-writable",
      activeOverlay: "event-popover",
    })
  );
  assert.deepEqual(action, {
    type: "rsvp-event",
    mergeKey: "same-acct-dup",
    accountId: "acc-1",
    eventId: "evt-writable",
    subCalendarId: "cal-primary-writable",
    responseStatus: "tentative",
  });

  // Tab trap safely handles empty focusable containers without throwing.
  let focusedFallback = false;
  let prevented = false;
  const trapped = handleDialogTabTrap(
    {
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {},
    },
    {
      querySelectorAll: () => [],
      focus: () => {
        focusedFallback = true;
      },
    } as unknown as HTMLElement
  );
  assert.equal(trapped, true);
  assert.equal(prevented, true);
  assert.equal(focusedFallback, true);
});
