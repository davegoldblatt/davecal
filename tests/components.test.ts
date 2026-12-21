import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountRecord, MergedCalendarEvent } from "../src/types/calendar";
import {
  DEFAULT_HOUR_HEIGHT_PX,
  buildDateRange,
  sanitizeExternalUrl,
  tokenizeSafeDescription,
} from "../src/client/layout";
import {
  CalendarGrid,
  computeCurrentTimeScrollTop,
  isCurrentTimeLineInView,
  resolveCurrentTimeTopPx,
} from "../src/components/grid";
import {
  EventPopover,
  dispatchPopoverKeyAction,
  getParticipationKey,
  resolveActiveParticipation,
  resolveDefaultParticipation,
} from "../src/components/EventPopover";

const TEST_ACCOUNTS: AccountRecord[] = [
  {
    id: "acc-personal",
    email: "personal@gmail.com",
    displayName: "Personal",
    shortLabel: "Pers",
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: "2026-12-15T12:00:00.000Z",
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
  },
  {
    id: "acc-work",
    email: "alex@acme.example",
    displayName: "Acme Workspace",
    shortLabel: "Work",
    colorHex: "#059669",
    enabled: true,
    lastSyncedAt: "2026-12-15T12:00:00.000Z",
    syncError: null,
    changeSeq: "2",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
  },
  {
    id: "acc-studio",
    email: "alex@studio.example",
    displayName: "Studio Labs",
    shortLabel: "Studio",
    colorHex: "#D97706",
    enabled: true,
    lastSyncedAt: "2026-12-15T12:00:00.000Z",
    syncError: null,
    changeSeq: "3",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
  },
];

function makeMultiAccountEvent(overrides: Partial<MergedCalendarEvent> = {}): MergedCalendarEvent {
  return {
    mergeKey: "shared-weekly-1",
    iCalUid: "uid-shared-weekly",
    primaryEventId: "evt-readonly-copy",
    primaryAccountId: "acc-personal",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "Pers",
    title: "Multi-Account Strategy Sync",
    description:
      'Agenda: <a href="https://docs.example.com/q4?a=1&amp;b=2" onclick="alert(1)">Q4 Doc</a><br>Trap: <a href="jav&#x61;script:alert(2)">Bad Link</a><br>Plain: https://zoom.us/j/999111.',
    location: "Room 4B",
    htmlLink: "https://calendar.google.com/calendar/event?eid=123",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T19:00:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: "jordan@acme.example",
    attendees: [
      {
        email: "jordan@acme.example",
        displayName: "Jordan",
        organizer: true,
        responseStatus: "accepted",
      },
      {
        email: "alex@acme.example",
        displayName: "Alex",
        self: true,
        responseStatus: "needsAction",
      },
    ],
    recurringEventId: "rec-1",
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [
      {
        accountId: "acc-personal",
        subCalendarId: "cal-shared-ro",
        eventId: "evt-readonly-copy",
        googleEventId: "gevt-ro",
        email: "personal@gmail.com",
        shortLabel: "Pers",
        colorHex: "#2563EB",
        selfResponseStatus: "needsAction",
        isMutedCalendar: false,
        accessRole: "reader",
      },
      {
        accountId: "acc-work",
        subCalendarId: "cal-work-primary",
        eventId: "evt-work-primary",
        googleEventId: "gevt-work-1",
        email: "alex@acme.example",
        shortLabel: "Work",
        colorHex: "#059669",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "writer",
      },
      {
        accountId: "acc-work",
        subCalendarId: "cal-work-team",
        eventId: "evt-work-team",
        googleEventId: "gevt-work-2",
        email: "alex@acme.example",
        shortLabel: "Work-Team",
        colorHex: "#059669",
        selfResponseStatus: "tentative",
        isMutedCalendar: false,
        accessRole: "writer",
      },
    ],
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

test("sanitizeExternalUrl and tokenizeSafeDescription block XSS schemes including entity-encoded protocols", () => {
  assert.equal(
    sanitizeExternalUrl("https://meet.google.com/abc-defg-hij"),
    "https://meet.google.com/abc-defg-hij"
  );
  assert.equal(sanitizeExternalUrl("mailto:alex@acme.example"), "mailto:alex@acme.example");
  assert.equal(sanitizeExternalUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeExternalUrl("  \u0001javascript:alert(1)"), null);
  assert.equal(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeExternalUrl("vbscript:msgbox(1)"), null);

  const lines = tokenizeSafeDescription(
    '<p>Doc: <a href="https://example.com/a?x=1&amp;y=2" onclick="evil()">Open</a></p>' +
      '<p>Evil: <a href="&#106;avascript:alert(1)">Click Me</a> &amp; <a href="jav&#x61;script:alert(2)">Hex</a></p>' +
      "<p>Visit https://zoom.us/j/12345.</p>"
  );

  const allSegments = lines.flat();
  const links = allSegments.filter((s) => s.type === "link");
  assert.equal(links.length, 2);
  assert.equal(links[0].href, "https://example.com/a?x=1&y=2");
  assert.equal(links[0].text, "Open");
  assert.equal(links[1].href, "https://zoom.us/j/12345");

  // Malicious links remain plain readable text and never become clickable links.
  const texts = allSegments
    .filter((s) => s.type === "text")
    .map((s) => s.text)
    .join(" ");
  assert.match(texts, /Click Me/);
  assert.match(texts, /Hex/);

  // data-href must never shadow real href attribute.
  const dataHrefLines = tokenizeSafeDescription(
    '<a data-href="https://evil.example.com" href="https://good.example.com">Real</a> ' +
      '<a data-href="https://good.example.com" href="javascript:alert(1)">Fake</a>'
  ).flat();
  const safeLinks = dataHrefLines.filter((s) => s.type === "link");
  assert.equal(safeLinks.length, 1);
  assert.equal(safeLinks[0].href, "https://good.example.com/");
});

test("EventPopover targets exact sub-calendar participation copy and dispatches RSVP status", () => {
  const sharedEvent = makeMultiAccountEvent();

  // Primary copy is read-only ("reader"), so default selection skips it in favor of writable copy.
  const defaultChoice = resolveDefaultParticipation(sharedEvent);
  assert.equal(defaultChoice?.eventId, "evt-work-primary");

  // Two copies share accountId "acc-work": selecting the second copy resolves it distinctly by full key.
  const secondMcCopy = sharedEvent.participations[2];
  const secondKey = getParticipationKey(secondMcCopy);
  const resolved = resolveActiveParticipation(sharedEvent, secondKey);
  assert.equal(resolved?.subCalendarId, "cal-work-team");
  assert.equal(resolved?.eventId, "evt-work-team");

  const rsvpCalls: Array<{ eventId: string; subCalId: string; status: string }> = [];
  let closed = false;
  const dispatched = dispatchPopoverKeyAction({
    key: "m",
    event: sharedEvent,
    activeParticipation: resolved,
    onRsvp: (_ev, participation, status) => {
      rsvpCalls.push({
        eventId: participation.eventId,
        subCalId: participation.subCalendarId,
        status,
      });
    },
    onClose: () => {
      closed = true;
    },
  });
  assert.equal(dispatched, true);
  assert.deepEqual(rsvpCalls, [
    { eventId: "evt-work-team", subCalId: "cal-work-team", status: "tentative" },
  ]);

  // Shift+M and repeat keyholds must not dispatch RSVP actions.
  const shiftM = dispatchPopoverKeyAction({
    key: "M",
    shiftKey: true,
    event: sharedEvent,
    activeParticipation: resolved,
    onRsvp: () => {
      rsvpCalls.push({ eventId: "bad-shift", subCalId: "bad", status: "tentative" });
    },
  });
  assert.equal(shiftM, false);

  const repeatedY = dispatchPopoverKeyAction({
    key: "y",
    repeat: true,
    event: sharedEvent,
    activeParticipation: resolved,
    onRsvp: () => {
      rsvpCalls.push({ eventId: "bad-repeat", subCalId: "bad", status: "accepted" });
    },
  });
  assert.equal(repeatedY, false);
  assert.equal(rsvpCalls.length, 1);

  // Disappearing selected copy rejects safely (returns null, blocks Delete, shows warning).
  const refreshedWithoutSecondCopy = makeMultiAccountEvent({
    participations: sharedEvent.participations.slice(0, 2),
  });
  const missingResolved = resolveActiveParticipation(refreshedWithoutSecondCopy, secondKey);
  assert.equal(missingResolved, null);

  let deleteCalled = false;
  const blockedDelete = dispatchPopoverKeyAction({
    key: "Delete",
    event: refreshedWithoutSecondCopy,
    activeParticipation: missingResolved,
    onDelete: () => {
      deleteCalled = true;
    },
  });
  assert.equal(blockedDelete, false);
  assert.equal(deleteCalled, false);

  // Read-only ("reader") copy cannot perform RSVP/Edit/Delete via keyboard shortcut.
  const readOnlyCopy = sharedEvent.participations[0];
  const readOnlyRsvp = dispatchPopoverKeyAction({
    key: "y",
    event: sharedEvent,
    activeParticipation: readOnlyCopy,
    onRsvp: () => {
      rsvpCalls.push({ eventId: "bad-ro", subCalId: "bad", status: "accepted" });
    },
  });
  assert.equal(readOnlyRsvp, false);

  const staleHtml = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event: refreshedWithoutSecondCopy,
      accounts: TEST_ACCOUNTS,
      timeZone: "America/Los_Angeles",
      initialSelectedParticipationKey: secondKey,
      onRsvp: () => {},
      onEdit: () => {},
      onDelete: () => {},
    })
  );
  assert.match(staleHtml, /data-stale-participation-warning="true"/);
  assert.match(staleHtml, /data-delete-action="true" disabled=""/);

  // Suppress shortcuts inside text inputs.
  const suppressed = dispatchPopoverKeyAction({
    key: "y",
    isTextInputTarget: true,
    event: sharedEvent,
    activeParticipation: resolved,
    onRsvp: () => {
      rsvpCalls.push({ eventId: "bad", subCalId: "bad", status: "accepted" });
    },
  });
  assert.equal(suppressed, false);
  assert.equal(rsvpCalls.length, 1);

  dispatchPopoverKeyAction({
    key: "Escape",
    event: sharedEvent,
    activeParticipation: resolved,
    onClose: () => {
      closed = true;
    },
  });
  assert.equal(closed, true);

  // SSR render verifies safe link sanitization, Join Meet button, and multi-account badges.
  const html = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event: sharedEvent,
      accounts: TEST_ACCOUNTS,
      timeZone: "America/Los_Angeles",
      initialSelectedParticipationKey: secondKey,
      onRsvp: () => {},
      onEdit: () => {},
      onDelete: () => {},
    })
  );
  assert.match(html, /Multi-Account Strategy Sync/);
  assert.match(html, /Join Google Meet/);
  assert.match(html, /href="https:\/\/meet\.google\.com\/abc-defg-hij"/);
  assert.match(html, /data-selected-participation="true"/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /onclick=/i);

  // Malicious conferenceUrl suppresses Join button cleanly, and two copies under same account show sub-calendar labels.
  assert.match(html, /cal-work-team/);
  const evilConferenceHtml = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event: makeMultiAccountEvent({ conferenceUrl: "javascript:alert(9)" }),
      accounts: TEST_ACCOUNTS,
      timeZone: "America/Los_Angeles",
    })
  );
  assert.doesNotMatch(evilConferenceHtml, /data-join-meeting="true"/);
});

test("CalendarGrid renders Day, N-Day, Week, and Month views with status styling, all-day collapse, and overflow", () => {
  const declinedEvent = makeMultiAccountEvent({
    mergeKey: "declined-1",
    primaryEventId: "evt-dec",
    primaryAccountId: "acc-studio",
    primaryColorHex: "#D97706",
    primaryShortLabel: "Studio",
    title: "Declined Investor Sync",
    isDeclinedAll: true,
    startIso: "2026-12-15T20:00:00.000Z",
    endIso: "2026-12-15T21:00:00.000Z",
  });
  const tentativeMuted = makeMultiAccountEvent({
    mergeKey: "tentative-1",
    primaryEventId: "evt-tent",
    title: "Tentative Sync",
    isTentativeOnly: true,
    isMutedOnly: true,
    startIso: "2026-12-15T22:00:00.000Z",
    endIso: "2026-12-15T23:00:00.000Z",
  });
  const allDayBanners = [1, 2, 3, 4, 5].map((idx) =>
    makeMultiAccountEvent({
      mergeKey: `allday-${idx}`,
      primaryEventId: `evt-ad-${idx}`,
      title: `All Day ${idx}`,
      isAllDay: true,
      startIso: "2026-12-15",
      endIso: "2026-12-16",
    })
  );
  const denseDayTimed = [1, 2, 3, 4, 5, 6].map((idx) =>
    makeMultiAccountEvent({
      mergeKey: `dense-${idx}`,
      primaryEventId: `evt-dense-${idx}`,
      title: `Dense Meeting ${idx}`,
      startIso: `2026-12-15T${String(15 + idx).padStart(2, "0")}:00:00.000Z`,
      endIso: `2026-12-15T${String(15 + idx).padStart(2, "0")}:30:00.000Z`,
    })
  );

  const weekHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "week",
      anchorDate: "2026-12-15",
      todayKey: "2026-12-15",
      nowIso: "2026-12-15T18:30:00.000Z",
      timeZone: "America/Los_Angeles",
      secondaryTimeZones: ["America/New_York", "Asia/Kolkata"],
      events: [declinedEvent, tentativeMuted, ...allDayBanners],
      accounts: TEST_ACCOUNTS,
    })
  );

  assert.match(weekHtml, /data-view-mode="week"/);
  assert.match(weekHtml, /data-current-time-line="true"/);
  assert.match(weekHtml, /data-allday-toggle="true"/);
  assert.match(weekHtml, /\+2 more/);
  assert.match(weekHtml, /2:30p/); // Preserves half-hour offset minutes for Asia/Kolkata (09:00 UTC -> 14:30 IST).
  assert.match(weekHtml, /data-declined="true"/);
  assert.match(weekHtml, /line-through/);
  assert.match(weekHtml, /data-tentative="true"/);
  assert.match(weekHtml, /data-muted="true"/);

  const ndayHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "nday",
      nDays: 4,
      anchorDate: "2026-12-15",
      timeZone: "America/Los_Angeles",
      events: [declinedEvent],
      timezoneGutterSlot: React.createElement("div", { "data-custom-tz-gutter": "true" }, "CustomTZ"),
    })
  );
  assert.match(ndayHtml, /data-view-mode="nday"/);
  assert.match(ndayHtml, /data-custom-tz-gutter="true"/);

  const monthHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "month",
      anchorDate: "2026-08-15", // 6-row month
      timeZone: "America/Los_Angeles",
      events: denseDayTimed.map((e) => ({
        ...e,
        startIso: e.startIso.replace("2026-12-15", "2026-08-15"),
        endIso: e.endIso.replace("2026-12-15", "2026-08-15"),
      })),
    })
  );
  assert.match(monthHtml, /data-view-mode="month"/);
  assert.match(monthHtml, /data-month-week="5"/); // 0..5 -> 6 rows
  assert.match(monthHtml, /data-month-overflow="2026-08-15"/);
});

test("TimeGrid current-time scroll helpers keep evening, early-morning, and all-day-header lines in view", () => {
  const hourHeightPx = DEFAULT_HOUR_HEIGHT_PX; // 56px/hr -> 1344px total 24h body
  const totalGridHeightPx = 24 * hourHeightPx;
  const range = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-20",
    todayKey: "2026-12-20",
    timeZone: "America/Los_Angeles",
  });

  // 9:00 PM PST on 2026-12-20 -> 2026-12-21T05:00:00.000Z
  const ninePmMs = Date.parse("2026-12-21T05:00:00.000Z");
  const resolvedNinePm = resolveCurrentTimeTopPx(range, ninePmMs, hourHeightPx);
  assert.equal(resolvedNinePm.todayColIndex, 0);
  assert.equal(resolvedNinePm.currentTimeTopPx, 21 * hourHeightPx);

  const clientHeightPx = 700;
  const stickyHeaderHeightPx = 100; // Day header + multi-track all-day banners -> 600px visible body
  const legacyEightAmScrollTop = (8 - 0.5) * hourHeightPx; // 420px (7:30 AM)

  assert.equal(
    isCurrentTimeLineInView({
      currentTimeTopPx: resolvedNinePm.currentTimeTopPx!,
      scrollTopPx: legacyEightAmScrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx,
      stickyHeaderHeightPx,
    }),
    false,
    "legacy 8 AM scroll leaves 9:00 PM line completely below the viewport"
  );

  const ninePmTargetScrollTop = computeCurrentTimeScrollTop({
    currentTimeTopPx: resolvedNinePm.currentTimeTopPx!,
    hourHeightPx,
    totalGridHeightPx,
    clientHeightPx,
    stickyHeaderHeightPx,
  });
  assert.equal(ninePmTargetScrollTop, 744); // Clamped to maxScrollTop (1344 - 600)
  assert.equal(
    isCurrentTimeLineInView({
      currentTimeTopPx: resolvedNinePm.currentTimeTopPx!,
      scrollTopPx: ninePmTargetScrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx,
      stickyHeaderHeightPx,
    }),
    true,
    "computed evening scrollTop brings 9:00 PM line comfortably into view"
  );

  // Early morning (12:10 AM) clamps cleanly to scrollTop=0 and reports as in view.
  const twelveTenAmTopPx = (10 / 60) * hourHeightPx;
  const earlyScrollTop = computeCurrentTimeScrollTop({
    currentTimeTopPx: twelveTenAmTopPx,
    hourHeightPx,
    totalGridHeightPx,
    clientHeightPx,
    stickyHeaderHeightPx,
  });
  assert.equal(earlyScrollTop, 0);
  assert.equal(
    isCurrentTimeLineInView({
      currentTimeTopPx: twelveTenAmTopPx,
      scrollTopPx: earlyScrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx,
      stickyHeaderHeightPx,
    }),
    true
  );

  // Late night (11:55 PM) stays visible right above midnight when scrolled to maxScrollTop.
  const elevenFiftyFivePmTopPx = ((23 * 60 + 55) / 60) * hourHeightPx;
  const lateScrollTop = computeCurrentTimeScrollTop({
    currentTimeTopPx: elevenFiftyFivePmTopPx,
    hourHeightPx,
    totalGridHeightPx,
    clientHeightPx,
    stickyHeaderHeightPx,
  });
  assert.equal(lateScrollTop, 744);
  assert.equal(
    isCurrentTimeLineInView({
      currentTimeTopPx: elevenFiftyFivePmTopPx,
      scrollTopPx: lateScrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx,
      stickyHeaderHeightPx,
    }),
    true
  );

  // Midday (2:00 PM) places the line ~38% down the unobscured body below the sticky header.
  const twoPmTopPx = 14 * hourHeightPx; // 784px
  const twoPmScrollTop = computeCurrentTimeScrollTop({
    currentTimeTopPx: twoPmTopPx,
    hourHeightPx,
    totalGridHeightPx,
    clientHeightPx,
    stickyHeaderHeightPx,
  });
  assert.equal(twoPmScrollTop, Math.round(twoPmTopPx - 600 * 0.38)); // 556px
  assert.equal(
    isCurrentTimeLineInView({
      currentTimeTopPx: twoPmTopPx,
      scrollTopPx: twoPmScrollTop,
      hourHeightPx,
      totalGridHeightPx,
      clientHeightPx,
      stickyHeaderHeightPx,
    }),
    true
  );

  // Viewing a future week outside `nowMs` returns null currentTimeTopPx.
  const futureWeekRange = buildDateRange({
    mode: "week",
    anchorDate: "2027-01-10",
    todayKey: "2026-12-20",
    timeZone: "America/Los_Angeles",
  });
  const futureResolved = resolveCurrentTimeTopPx(futureWeekRange, ninePmMs, hourHeightPx);
  assert.equal(futureResolved.todayColIndex, -1);
  assert.equal(futureResolved.currentTimeTopPx, null);
});
