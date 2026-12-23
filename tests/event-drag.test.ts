import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../src/types/calendar";
import {
  computeEventMergeKey,
  mergeCrossAccountEvents,
} from "../src/client/accounts";
import {
  buildDateRange,
  canDragMergedEventCard,
  clampPointerYToVisibleTimeline,
  computeTimedEventGrabContext,
  createTrailingClickShield,
  hasExceededDragThreshold,
  isBannerEvent,
  resolveDayShiftEventDrop,
  resolveTimedEventDrop,
} from "../src/client/layout";
import {
  dispatchKeyboardAction,
  type KeyboardDispatchContext,
} from "../src/client/keyboard/dispatcher";
import { CalendarCacheStore } from "../src/client/cache/calendarStore";
import {
  canReleaseUnreconciledMoveGuard,
  collectRecurringSeriesLockKeys,
  resolveEventDragTarget,
  resolveSurvivingSelectionMergeKey,
  resolveTargetParticipationFailClosed,
  validateEventDragCommit,
  type UnreconciledMoveLockGuard,
} from "../src/client/workspace/workspaceHelpers";
import { CalendarGrid } from "../src/components/grid";
import { EventPopover, getParticipationKey } from "../src/components/EventPopover";
import { createDbClient } from "../src/server/db/client";
import { upsertConnectedGoogleAccount } from "../src/server/google/oauth";
import { upsertNormalizedGoogleEvent } from "../src/server/sync/engine";
import { generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";
import {
  updateCalendarEvent,
  WritebackError,
} from "../src/server/writeback";

const ACC_ORG: AccountRecord = {
  id: "acc-org",
  email: "organizer@personal.example",
  displayName: "Personal",
  shortLabel: "Pers",
  colorHex: "#2563EB",
  enabled: true,
  lastSyncedAt: "2026-12-15T12:00:00.000Z",
  syncError: null,
  changeSeq: "10",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-15T12:00:00.000Z",
};

const ACC_ATT: AccountRecord = {
  id: "acc-att",
  email: "attendee@work.example",
  displayName: "Work",
  shortLabel: "Work",
  colorHex: "#059669",
  enabled: true,
  lastSyncedAt: "2026-12-15T12:00:00.000Z",
  syncError: null,
  changeSeq: "11",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-15T12:00:00.000Z",
};

const CAL_ORG: SubCalendarRecord = {
  id: "cal-org",
  accountId: "acc-org",
  googleCalendarId: "organizer@personal.example",
  summary: "Personal",
  primary: true,
  accessRole: "owner",
  visible: true,
  muted: false,
  timeZone: "America/Los_Angeles",
  changeSeq: "12",
  updatedAt: "2026-12-15T12:00:00.000Z",
};

const CAL_ATT: SubCalendarRecord = {
  id: "cal-att",
  accountId: "acc-att",
  googleCalendarId: "attendee@work.example",
  summary: "Work",
  primary: true,
  accessRole: "owner",
  visible: true,
  muted: false,
  timeZone: "America/Los_Angeles",
  changeSeq: "13",
  updatedAt: "2026-12-15T12:00:00.000Z",
};

const CAL_RO: SubCalendarRecord = {
  id: "cal-ro",
  accountId: "acc-org",
  googleCalendarId: "holidays@group.v.calendar.google.com",
  summary: "Holidays",
  primary: false,
  accessRole: "reader",
  visible: true,
  muted: false,
  timeZone: "America/Los_Angeles",
  changeSeq: "14",
  updatedAt: "2026-12-15T12:00:00.000Z",
};

function makeRecord(
  overrides: Partial<CalendarEventRecord> & {
    id: string;
    accountId: string;
    subCalendarId: string;
  },
): CalendarEventRecord {
  return {
    googleEventId: `g-${overrides.id}`,
    iCalUid: `${overrides.id}@google.com`,
    status: "confirmed",
    title: "Strategy Sync",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-15T18:00:00.000Z", // 10:00 AM PST
    endIso: "2026-12-15T19:00:00.000Z", // 11:00 AM PST
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: ACC_ORG.email,
    selfResponseStatus: "accepted",
    attendees: [],
    recurringEventId: null,
    etag: `"etag-${overrides.id}-1"`,
    deletedAt: null,
    changeSeq: "20",
    updatedAt: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

test("drag threshold, grab offset, short/zero-duration events, ceiling clamp, and sticky-header clamp work accurately", () => {
  assert.equal(hasExceededDragThreshold(100, 100, 103, 103.9), false);
  assert.equal(hasExceededDragThreshold(100, 100, 103, 104), true);

  const tz = "America/Los_Angeles";
  const merged = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-2h",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T22:00:00.000Z", // Tue 14:00 PST
        endIso: "2026-12-16T00:00:00.000Z", // Tue 16:00 PST
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];

  // Grab 45 minutes below start (14:45 = 885m) and move 15m down to 15:00 (900m) -> lands at 14:15–16:15, not 15:00–17:00.
  const grab = computeTimedEventGrabContext({
    event: merged,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 14 * 60 + 45,
    timeZone: tz,
  })!;
  assert.equal(grab.grabDayDelta, 0);
  assert.equal(grab.grabOffsetMinutes, 45);

  const moved15 = resolveTimedEventDrop({
    grab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 15 * 60,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(moved15.changed, true);
  assert.equal(moved15.nextStartIso, "2026-12-15T22:15:00.000Z");
  assert.equal(moved15.nextEndIso, "2026-12-16T00:15:00.000Z");
  assert.equal(moved15.timeRangeLabel, "2:15p – 4:15p");

  // Start-day grab dragged all the way to the top 00:00 ceiling clamps to 00:00 on the hovered column (does not jump to previous day).
  const ceilingDrop = resolveTimedEventDrop({
    grab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 10,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(ceilingDrop.targetDateKey, "2026-12-15");
  assert.equal(ceilingDrop.nextStartIso, "2026-12-15T08:00:00.000Z"); // 00:00 PST

  // Unaligned 5-minute short event (10:07–10:12, visually expanded to 15m on grid) keeps exact 5m duration and no-ops at initial slot.
  const shortMerged = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-5m",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T18:07:00.000Z",
        endIso: "2026-12-15T18:12:00.000Z",
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const shortGrab = computeTimedEventGrabContext({
    event: shortMerged,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 10 * 60 + 10,
    timeZone: tz,
  })!;
  assert.equal(shortGrab.durationMs, 5 * 60_000);

  const shortNoop = resolveTimedEventDrop({
    grab: shortGrab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 10 * 60 + 13,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(shortNoop.changed, false);
  assert.equal(shortNoop.nextStartIso, "2026-12-15T18:07:00.000Z");

  const shortMoved = resolveTimedEventDrop({
    grab: shortGrab,
    hoverDateKey: "2026-12-16",
    hoverPointerMinute: 11 * 60 + 3,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(shortMoved.nextStartIso, "2026-12-16T19:00:00.000Z");
  assert.equal(shortMoved.nextEndIso, "2026-12-16T19:05:00.000Z");

  // Sticky-header clamp prevents pointer Y inside the sticky header from targeting obscured timeline hours.
  assert.equal(
    clampPointerYToVisibleTimeline({
      clientY: 92,
      scrollRectTop: 80,
      scrollRectBottom: 780,
      stickyHeaderHeightPx: 66,
    }),
    146,
  );

  // Post-grab-offset visible-timeline clamp: first visible hour is 9:00 AM (540m), 1h meeting grabbed 55m below start
  // and dragged into the sticky header resolves to 9:00–10:00 AM (visible), never 8:00–9:00 AM hidden under the header.
  const oneHourMerged = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-1h-grab55",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T18:00:00.000Z", // 10:00 AM PST
        endIso: "2026-12-15T19:00:00.000Z", // 11:00 AM PST
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const grab55 = computeTimedEventGrabContext({
    event: oneHourMerged,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 10 * 60 + 55,
    timeZone: tz,
  })!;
  const headerClampedDrop = resolveTimedEventDrop({
    grab: grab55,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 9 * 60,
    slotStepMinutes: 15,
    timeZone: tz,
    visibleMinuteRange: {
      minVisibleMinute: 9 * 60,
      maxVisibleMinute: 17 * 60,
    },
  });
  assert.equal(headerClampedDrop.nextStartIso, "2026-12-15T17:00:00.000Z"); // 9:00 AM PST
  assert.equal(headerClampedDrop.nextEndIso, "2026-12-15T18:00:00.000Z"); // 10:00 AM PST

  // Zero-duration event returned to its original slot stays 0-duration (changed: false), and only gets 15m fallback when moved.
  const zeroDurMerged = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-0m",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T18:00:00.000Z",
        endIso: "2026-12-15T18:00:00.000Z",
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const zeroGrab = computeTimedEventGrabContext({
    event: zeroDurMerged,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 10 * 60 + 2,
    timeZone: tz,
  })!;
  const zeroReturned = resolveTimedEventDrop({
    grab: zeroGrab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 10 * 60 + 4,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(zeroReturned.changed, false);
  assert.equal(zeroReturned.nextEndIso, "2026-12-15T18:00:00.000Z");

  const zeroDayReturned = resolveDayShiftEventDrop({
    event: zeroDurMerged,
    grabDateKey: "2026-12-15",
    hoverDateKey: "2026-12-15",
    timeZone: tz,
  })!;
  assert.equal(zeroDayReturned.changed, false);
  assert.equal(zeroDayReturned.nextEndIso, "2026-12-15T18:00:00.000Z");

  // Zero-duration event at 9:00 AM (first visible slot), grabbed at 9:12 and dragged upward into sticky header:
  // visible-range clamp returns start to 9:00 AM, which must NOT inflate 9:00–9:00 into 9:00–9:15!
  const zeroAt9Merged = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-0m-9am",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T17:00:00.000Z", // 9:00 AM PST
        endIso: "2026-12-15T17:00:00.000Z", // 9:00 AM PST (0m)
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const zeroAt9Grab = computeTimedEventGrabContext({
    event: zeroAt9Merged,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 9 * 60 + 12,
    timeZone: tz,
  })!;
  const zeroAt9ClampedBack = resolveTimedEventDrop({
    grab: zeroAt9Grab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 9 * 60,
    slotStepMinutes: 15,
    timeZone: tz,
    visibleMinuteRange: {
      minVisibleMinute: 9 * 60,
      maxVisibleMinute: 17 * 60,
    },
  });
  assert.equal(zeroAt9ClampedBack.changed, false);
  assert.equal(zeroAt9ClampedBack.nextStartIso, "2026-12-15T17:00:00.000Z");
  assert.equal(zeroAt9ClampedBack.nextEndIso, "2026-12-15T17:00:00.000Z");
});

test("overnight second-slice grab carries negative minutes across midnight without clamping to 00:00", () => {
  const tz = "America/Los_Angeles";
  // Mon Dec 14 23:30 PST (2026-12-15T07:30Z) -> Tue Dec 15 00:30 PST (2026-12-15T08:30Z)
  const overnight = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-overnight",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-12-15T07:30:00.000Z",
        endIso: "2026-12-15T08:30:00.000Z",
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];

  // User grabs the Tuesday continuation slice at 00:15 AM Tue (+45m after Mon 23:30 start).
  const grabTueSlice = computeTimedEventGrabContext({
    event: overnight,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 15,
    timeZone: tz,
  })!;
  assert.equal(grabTueSlice.grabDayDelta, 1);
  assert.equal(grabTueSlice.grabOffsetMinutes, 45);

  // Releasing at the same spot stays at Mon 23:30 – Tue 00:30 (no jump to Tue 00:00).
  const sameSpot = resolveTimedEventDrop({
    grab: grabTueSlice,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 15,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(sameSpot.changed, false);
  assert.equal(sameSpot.nextStartIso, "2026-12-15T07:30:00.000Z");

  // Moving horizontally to Wednesday 00:15 carries backward across midnight to Tue 23:30 – Wed 00:30.
  const movedWedSlice = resolveTimedEventDrop({
    grab: grabTueSlice,
    hoverDateKey: "2026-12-16",
    hoverPointerMinute: 15,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(movedWedSlice.changed, true);
  assert.equal(movedWedSlice.targetDateKey, "2026-12-15");
  assert.equal(movedWedSlice.nextStartIso, "2026-12-16T07:30:00.000Z"); // Tue 23:30 PST
  assert.equal(movedWedSlice.nextEndIso, "2026-12-16T08:30:00.000Z"); // Wed 00:30 PST

  // Dragging down 30 minutes on Tuesday (00:45) moves the event cleanly onto Tuesday 00:00 – 01:00.
  const movedDownTue = resolveTimedEventDrop({
    grab: grabTueSlice,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 45,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(movedDownTue.nextStartIso, "2026-12-15T08:00:00.000Z"); // Tue 00:00 PST
  assert.equal(movedDownTue.nextEndIso, "2026-12-15T09:00:00.000Z"); // Tue 01:00 PST
});

test("DST transitions preserve exact elapsed duration for timed cards, month chips, and 24h banners, and shift all-day dates cleanly", () => {
  const tz = "America/Los_Angeles";

  // 24-hour timed banner before Spring-Forward: Fri Mar 6 09:00 PST -> Sat Mar 7 09:00 PST (24h elapsed)
  const banner24h = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-24h-banner",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-03-06T17:00:00.000Z",
        endIso: "2026-03-07T17:00:00.000Z",
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  assert.equal(isBannerEvent(banner24h), true);

  // Shift +1 day onto Spring-Forward weekend (Sat Mar 7 09:00 PST -> Sun Mar 8 10:00 PDT = 24 elapsed hours, stays a banner!)
  const springShift = resolveDayShiftEventDrop({
    event: banner24h,
    grabDateKey: "2026-03-06",
    hoverDateKey: "2026-03-07",
    timeZone: tz,
  })!;
  assert.equal(springShift.nextStartIso, "2026-03-07T17:00:00.000Z");
  assert.equal(springShift.nextEndIso, "2026-03-08T17:00:00.000Z");
  assert.equal(
    Date.parse(springShift.nextEndIso) - Date.parse(springShift.nextStartIso),
    24 * 3600_000,
  );
  assert.equal(isBannerEvent(springShift.previewEvent), true);

  // Multi-day true all-day event shifts date keys equally without timezone drift.
  const allDay = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-allday",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        isAllDay: true,
        startIso: "2026-12-14",
        endIso: "2026-12-17",
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const shiftedAllDay = resolveDayShiftEventDrop({
    event: allDay,
    grabDateKey: "2026-12-15",
    hoverDateKey: "2026-12-17",
    timeZone: tz,
  })!;
  assert.equal(shiftedAllDay.deltaDays, 2);
  assert.equal(shiftedAllDay.nextStartIso, "2026-12-16");
  assert.equal(shiftedAllDay.nextEndIso, "2026-12-19");

  // Fall-Back 24h banner (Fri Oct 30 09:00 PDT -> Sat Oct 31 09:00 PDT) shifted +1 day onto Fall-Back weekend
  // (Sat Oct 31 09:00 PDT -> Sun Nov 1 08:00 PST = 24 elapsed hours, stays a banner!)
  const fallBackBanner = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-24h-fallback",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-10-30T16:00:00.000Z", // 09:00 PDT (-07)
        endIso: "2026-10-31T16:00:00.000Z", // 09:00 PDT (-07)
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const fallShift = resolveDayShiftEventDrop({
    event: fallBackBanner,
    grabDateKey: "2026-10-30",
    hoverDateKey: "2026-10-31",
    timeZone: tz,
  })!;
  assert.equal(fallShift.nextStartIso, "2026-10-31T16:00:00.000Z"); // Sat Oct 31 09:00 PDT
  assert.equal(fallShift.nextEndIso, "2026-11-01T16:00:00.000Z"); // Sun Nov 1 08:00 PST (24h elapsed)
  assert.equal(isBannerEvent(fallShift.previewEvent), true);

  // Fall-Back repeated 01:30 PST ("later", -08 = 09:30Z) preserves exact 45m duration when dragged on Fall-Back Sunday.
  const repeatedLater = mergeCrossAccountEvents({
    events: [
      makeRecord({
        id: "ev-fb-later",
        accountId: ACC_ORG.id,
        subCalendarId: CAL_ORG.id,
        startIso: "2026-11-01T09:30:00.000Z", // Second 1:30 AM (PST)
        endIso: "2026-11-01T10:15:00.000Z", // 2:15 AM PST (45m)
      }),
    ],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  })[0];
  const fbGrab = computeTimedEventGrabContext({
    event: repeatedLater,
    grabDateKey: "2026-11-01",
    grabPointerMinute: 90,
    timeZone: tz,
  })!;
  assert.equal(fbGrab.disambiguate, "later");
  const fbMoved = resolveTimedEventDrop({
    grab: fbGrab,
    hoverDateKey: "2026-11-01",
    hoverPointerMinute: 105, // 1:45 AM
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(fbMoved.nextStartIso, "2026-11-01T09:45:00.000Z"); // Second 1:45 AM (PST)
  assert.equal(fbMoved.nextEndIso, "2026-11-01T10:30:00.000Z"); // 2:30 AM PST (45m)
});

test("organizer duration survives when accepted attendee outranks organizer, and explicit vs closed-popover pins stay isolated", () => {
  const tz = "America/Los_Angeles";
  // Organizer copy: 10:00–11:00 (1h), selfResponseStatus: null
  const orgRecord = makeRecord({
    id: "ev-org-1h",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
    iCalUid: "shared-diff-dur@google.com",
    organizerEmail: ACC_ORG.email,
    selfResponseStatus: null,
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T19:00:00.000Z",
  });
  // Attendee copy: 10:00–12:00 (2h), selfResponseStatus: "accepted" -> outranks organizer in mergeCrossAccountEvents!
  const attRecord = makeRecord({
    id: "ev-att-2h",
    accountId: ACC_ATT.id,
    subCalendarId: CAL_ATT.id,
    iCalUid: "shared-diff-dur@google.com",
    organizerEmail: ACC_ORG.email,
    selfResponseStatus: "accepted",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T20:00:00.000Z",
  });

  const merged = mergeCrossAccountEvents({
    events: [orgRecord, attRecord],
    accounts: [ACC_ORG, ACC_ATT],
    calendars: [CAL_ORG, CAL_ATT],
  })[0];
  // Confirm merged card shows attendee's 2-hour end time and primaryEventId:
  assert.equal(merged.primaryEventId, "ev-att-2h");
  assert.equal(merged.endIso, "2026-12-15T20:00:00.000Z");

  const attPart = merged.participations.find((p) => p.accountId === ACC_ATT.id)!;
  const autoAttendeePin = getParticipationKey(attPart);

  // Even when attendee copy was auto-pinned (isExplicitParticipationPin = false), drag targets organizer AND uses organizer's 1h baseline!
  const targetRes = resolveEventDragTarget({
    event: merged,
    expectedTimeGridSurface: "timed",
    events: [orgRecord, attRecord],
    accounts: [ACC_ORG, ACC_ATT],
    calendars: [CAL_ORG, CAL_ATT],
    selectedMergeKey: merged.mergeKey,
    pinnedParticipationKey: autoAttendeePin,
    isExplicitParticipationPin: false,
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(targetRes.ok, true);
  if (!targetRes.ok) return;
  assert.equal(targetRes.rawRecord.id, "ev-org-1h");
  assert.equal(targetRes.baseline.endIso, "2026-12-15T19:00:00.000Z");

  // Moving to 13:00 using baseline timing preserves organizer's 1-hour duration (13:00–14:00, NOT 13:00–15:00).
  const timingEvent: MergedCalendarEvent = {
    ...merged,
    startIso: targetRes.baseline.startIso,
    endIso: targetRes.baseline.endIso,
    isAllDay: targetRes.baseline.isAllDay,
  };
  const grab = computeTimedEventGrabContext({
    event: timingEvent,
    grabDateKey: "2026-12-15",
    grabPointerMinute: 10 * 60,
    timeZone: tz,
  })!;
  const drop = resolveTimedEventDrop({
    grab,
    hoverDateKey: "2026-12-15",
    hoverPointerMinute: 13 * 60,
    slotStepMinutes: 15,
    timeZone: tz,
  });
  assert.equal(drop.nextStartIso, "2026-12-15T21:00:00.000Z");
  assert.equal(drop.nextEndIso, "2026-12-15T22:00:00.000Z");

  // Subsequent keyboard Edit/Delete using baseline.participationKey targets the moved organizer copy!
  const postMoveTarget = resolveTargetParticipationFailClosed(
    merged,
    targetRes.baseline.participationKey,
  );
  assert.equal(postMoveTarget?.eventId, "ev-org-1h");

  // Explicit user pin that vanished on sync fails closed instead of falling back to organizer.
  const vanishedExplicitPin = resolveEventDragTarget({
    event: merged,
    expectedTimeGridSurface: "timed",
    events: [orgRecord, attRecord],
    accounts: [ACC_ORG, ACC_ATT],
    calendars: [CAL_ORG, CAL_ATT],
    selectedMergeKey: merged.mergeKey,
    pinnedParticipationKey: "acc-att::cal-att::vanished-copy",
    isExplicitParticipationPin: true,
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(vanishedExplicitPin.ok, false);
  if (!vanishedExplicitPin.ok) {
    assert.equal(vanishedExplicitPin.reason, "stale-pin");
  }

  // Closed EventPopover (`isOpen={false}`) renders nothing and does not emit participation side-effects.
  const closedPopoverHtml = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event: merged,
      isOpen: false,
      accounts: [ACC_ORG, ACC_ATT],
      subCalendars: [CAL_ORG, CAL_ATT],
      timeZone: tz,
    }),
  );
  assert.equal(closedPopoverHtml, "");
});

test("recurring series lock, same-series collision guard, mid-drag ETag check, and conflict selection survival work together", () => {
  const occDec8 = makeRecord({
    id: "ev-rec-dec8",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
    iCalUid: "weekly-standup@google.com",
    recurringEventId: "master-weekly",
    startIso: "2026-12-08T18:00:00.000Z",
    endIso: "2026-12-08T18:30:00.000Z",
  });
  const occDec15 = makeRecord({
    id: "ev-rec-dec15",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
    iCalUid: "weekly-standup@google.com",
    recurringEventId: "master-weekly",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T18:30:00.000Z",
  });

  const mergedList = mergeCrossAccountEvents({
    events: [occDec8, occDec15],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
  });
  const mergedDec8 = mergedList.find((m) => m.primaryEventId === "ev-rec-dec8")!;
  const mergedDec15 = mergedList.find((m) => m.primaryEventId === "ev-rec-dec15")!;

  const firstStart = resolveEventDragTarget({
    event: mergedDec8,
    expectedTimeGridSurface: "timed",
    events: [occDec8, occDec15],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
    selectedMergeKey: null,
    pinnedParticipationKey: null,
    isExplicitParticipationPin: false,
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(firstStart.ok, true);
  if (!firstStart.ok) return;

  // Directly dropping Dec 8 onto Dec 15's exact start time is rejected by destination collision check.
  const directCollision = validateEventDragCommit({
    baseline: firstStart.baseline,
    nextStartIso: "2026-12-15T18:00:00.000Z",
    nextEndIso: "2026-12-15T18:30:00.000Z",
    events: [occDec8, occDec15],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(directCollision.ok, false);

  // While Dec 8's optimistic move to Dec 9 is pending, series lock prevents dragging Dec 15 onto Dec 8's vacated slot!
  const activeSeriesLocks = new Set(collectRecurringSeriesLockKeys([occDec8]));
  const activeIdLocks = new Set([occDec8.id]);
  const optimisticallyMovedDec8: CalendarEventRecord = {
    ...occDec8,
    startIso: "2026-12-09T18:00:00.000Z",
    endIso: "2026-12-09T18:30:00.000Z",
  };
  const secondWhilePending = resolveEventDragTarget({
    event: mergedDec15,
    expectedTimeGridSurface: "timed",
    events: [optimisticallyMovedDec8, occDec15],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
    selectedMergeKey: null,
    pinnedParticipationKey: null,
    isExplicitParticipationPin: false,
    inFlightEventIds: activeIdLocks,
    inFlightSeriesKeys: activeSeriesLocks,
  });
  assert.equal(secondWhilePending.ok, false);
  if (!secondWhilePending.ok) {
    assert.equal(secondWhilePending.reason, "series-in-flight");
  }

  // Mid-drag ETag change aborts commit instead of overwriting remote edits.
  const remoteChangedDec8: CalendarEventRecord = {
    ...occDec8,
    etag: '"etag-remote-newer"',
  };
  const staleCommit = validateEventDragCommit({
    baseline: firstStart.baseline,
    nextStartIso: "2026-12-09T18:00:00.000Z",
    nextEndIso: "2026-12-09T18:30:00.000Z",
    events: [remoteChangedDec8, occDec15],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG],
    inFlightEventIds: new Set(),
    inFlightSeriesKeys: new Set(),
  });
  assert.equal(staleCommit.ok, false);

  // Conflict response returning a new start time derives the surviving mergeKey at that new start time (and null if cancelled).
  const conflictEvent: CalendarEventRecord = {
    ...occDec8,
    startIso: "2026-12-08T20:00:00.000Z",
    endIso: "2026-12-08T20:30:00.000Z",
  };
  assert.equal(
    resolveSurvivingSelectionMergeKey(conflictEvent),
    computeEventMergeKey({
      iCalUid: conflictEvent.iCalUid,
      eventId: conflictEvent.id,
      startIso: "2026-12-08T20:00:00.000Z",
      isAllDay: false,
    }),
  );
  assert.equal(
    resolveSurvivingSelectionMergeKey({ ...conflictEvent, status: "cancelled" }),
    null,
  );
});

test("CalendarCacheStore reconcileAccount and pending-tombstone guards handle idle unchanged syncs, skipped_locked races, and 503 delta failures", async () => {
  const existingEv = makeRecord({
    id: "ev-reconcile-1",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
  });

  let nextSyncStatus: "synced" | "skipped_locked" | "partial_error" = "synced";
  let nextDeltasStatus = 200;
  let nextDeletedIds: string[] = [];

  const store = new CalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/bootstrap")) {
        return new Response(
          JSON.stringify({
            accounts: [ACC_ORG],
            calendars: [CAL_ORG],
            events: [existingEv],
            cursor: "20",
            serverTimeIso: "2026-12-15T12:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            ok: nextSyncStatus !== "partial_error",
            results: [{ accountId: ACC_ORG.id, status: nextSyncStatus, calendars: [] }],
            syncedAt: "2026-12-15T12:01:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/deltas")) {
        if (nextDeltasStatus !== 200) {
          return new Response(JSON.stringify({ error: "Service unavailable" }), {
            status: nextDeltasStatus,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            accounts: [], // Server omits unchanged account rows on idle syncs!
            calendars: [],
            events: [],
            deletedEventIds: nextDeletedIds,
            cursor: nextDeletedIds.length > 0 ? "21" : "20",
            resetRequired: false,
            serverTimeIso: "2026-12-15T12:01:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });

  await store.bootstrap();

  // 1. Two consecutive idle unchanged syncs (`accounts: []` in deltas so `lastSyncedAt` never changes in browser)
  // still prove reconciliation via explicit `status: "synced"` + clean delta pull!
  assert.equal(await store.reconcileAccount(ACC_ORG.id), true);
  assert.equal(await store.reconcileAccount(ACC_ORG.id), true);
  assert.equal(store.getVerifiedAccountSyncSeq(ACC_ORG.id), 2);

  // 2. Background sync already advanced verifiedSeq to 2 while a move was pending.
  // After the move fails uncertainly, baseline is captured at 2, and immediate reconciliation hits `skipped_locked`.
  const postFailureSeq = store.getVerifiedAccountSyncSeq(ACC_ORG.id);
  nextSyncStatus = "skipped_locked";
  assert.equal(await store.reconcileAccount(ACC_ORG.id), false);

  const uncertainGuard: UnreconciledMoveLockGuard = {
    kind: "uncertain-sync",
    accountId: ACC_ORG.id,
    eventId: existingEv.id,
    postFailureVerifiedSyncSeq: postFailureSeq,
    resetEpoch: store.getResetEpoch(),
  };
  assert.equal(
    canReleaseUnreconciledMoveGuard(uncertainGuard, {
      currentResetEpoch: store.getResetEpoch(),
      currentVerifiedSyncSeq: store.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: store.getSnapshot().authRequired,
      liveEvents: store.getSnapshot().events,
    }),
    false,
    "must keep series locked when reconciliation was skipped_locked",
  );

  // Subsequent clean sync (`Cmd+R` / background syncNow(true)) advances verifiedSeq and releases the guard.
  nextSyncStatus = "synced";
  await store.syncNow(true);
  assert.equal(
    canReleaseUnreconciledMoveGuard(uncertainGuard, {
      currentResetEpoch: store.getResetEpoch(),
      currentVerifiedSyncSeq: store.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: store.getSnapshot().authRequired,
      liveEvents: store.getSnapshot().events,
    }),
    true,
  );

  // 3. Deleted-event 409 conflict followed by a failed 503 `pullDeltas()` keeps the lock held until deletion arrives.
  const preConflictSeq = store.getVerifiedAccountSyncSeq(ACC_ORG.id);
  nextDeltasStatus = 503;
  const failedDeltas = await store.pullDeltas();
  assert.equal(failedDeltas, null);
  assert.equal(
    store.getSnapshot().events.some((e) => e.id === existingEv.id),
    true,
  );

  const tombstoneGuard: UnreconciledMoveLockGuard = {
    kind: "pending-tombstone",
    accountId: ACC_ORG.id,
    eventId: existingEv.id,
    postFailureVerifiedSyncSeq: preConflictSeq,
    resetEpoch: store.getResetEpoch(),
  };
  assert.equal(
    canReleaseUnreconciledMoveGuard(tombstoneGuard, {
      currentResetEpoch: store.getResetEpoch(),
      currentVerifiedSyncSeq: store.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: store.getSnapshot().authRequired,
      liveEvents: store.getSnapshot().events,
    }),
    false,
    "must keep lock held while deleted event remains in cache after 503 delta failure",
  );

  nextDeltasStatus = 200;
  nextDeletedIds = [existingEv.id];
  await store.pullDeltas();
  assert.equal(
    store.getSnapshot().events.some((e) => e.id === existingEv.id),
    false,
  );
  assert.equal(
    canReleaseUnreconciledMoveGuard(tombstoneGuard, {
      currentResetEpoch: store.getResetEpoch(),
      currentVerifiedSyncSeq: store.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: store.getSnapshot().authRequired,
      liveEvents: store.getSnapshot().events,
    }),
    true,
  );

  // 4. Overlapping in-flight background sync race:
  // An earlier `syncNow(true)` is still awaiting `/api/deltas` when a move fails and queues `reconcileAccount`.
  // When that earlier background sync completes (+1 seq) and the queued `reconcileAccount` fails (`skipped_locked`),
  // capturing `postFailureVerifiedSyncSeq` AFTER `await reconcileAccount` keeps the guard locked until a LATER sync succeeds!
  let holdFirstDelta!: () => void;
  let signalFirstDeltaEntered!: () => void;
  const firstDeltaEntered = new Promise<void>((r) => {
    signalFirstDeltaEntered = r;
  });
  const releaseFirstDelta = new Promise<void>((r) => {
    holdFirstDelta = r;
  });

  let syncCallCount = 0;
  let deltaCallCount = 0;
  const overlapStore = new CalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/bootstrap")) {
        return Response.json({
          accounts: [ACC_ORG],
          calendars: [CAL_ORG],
          events: [existingEv],
          cursor: "20",
          serverTimeIso: "2026-12-15T12:00:00.000Z",
        });
      }
      if (url.includes("/api/sync")) {
        syncCallCount += 1;
        const status = syncCallCount === 2 ? "skipped_locked" : "synced";
        return Response.json({
          ok: true,
          results: [{ accountId: ACC_ORG.id, status, calendars: [] }],
          syncedAt: "2026-12-15T12:02:00.000Z",
        });
      }
      if (url.includes("/api/deltas")) {
        deltaCallCount += 1;
        if (deltaCallCount === 1) {
          signalFirstDeltaEntered?.();
          await releaseFirstDelta;
        }
        return Response.json({
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "20",
          resetRequired: false,
          serverTimeIso: "2026-12-15T12:02:00.000Z",
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  await overlapStore.bootstrap();
  const inFlightBgSync = overlapStore.syncNow(true);
  await firstDeltaEntered;

  // Move fails while `inFlightBgSync` is still awaiting `/api/deltas` (seq is currently 0).
  const queuedReconcile = overlapStore.reconcileAccount(ACC_ORG.id);
  holdFirstDelta?.();
  await inFlightBgSync;
  const overlapReconciled = await queuedReconcile;
  assert.equal(overlapReconciled, false);

  // Baseline captured AFTER `await queuedReconcile` sees seq=1 (from the pre-existing bg sync), so guard stays locked!
  const overlapGuard: UnreconciledMoveLockGuard = {
    kind: "uncertain-sync",
    accountId: ACC_ORG.id,
    eventId: existingEv.id,
    postFailureVerifiedSyncSeq: overlapStore.getVerifiedAccountSyncSeq(ACC_ORG.id),
    resetEpoch: overlapStore.getResetEpoch(),
  };
  assert.equal(
    canReleaseUnreconciledMoveGuard(overlapGuard, {
      currentResetEpoch: overlapStore.getResetEpoch(),
      currentVerifiedSyncSeq: overlapStore.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: overlapStore.getSnapshot().authRequired,
      liveEvents: overlapStore.getSnapshot().events,
    }),
    false,
    "earlier overlapping background sync must not unlock a failed reconciliation",
  );

  await overlapStore.syncNow(true);
  assert.equal(
    canReleaseUnreconciledMoveGuard(overlapGuard, {
      currentResetEpoch: overlapStore.getResetEpoch(),
      currentVerifiedSyncSeq: overlapStore.getVerifiedAccountSyncSeq(ACC_ORG.id),
      authRequired: overlapStore.getSnapshot().authRequired,
      liveEvents: overlapStore.getSnapshot().events,
    }),
    true,
  );
});

test("TrailingClickShield blocks click and dblclick even after holding a rejected/cancelled drag for 2 full seconds", () => {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  let fakeNowMs = 0;
  const timers: Array<{ id: number; fireAt: number; fn: () => void; cancelled: boolean }> =
    [];
  let nextTimerId = 1;

  const advanceTime = (ms: number) => {
    fakeNowMs += ms;
    for (const t of timers) {
      if (!t.cancelled && t.fireAt <= fakeNowMs) {
        t.cancelled = true;
        t.fn();
      }
    }
  };

  const fakeWindow = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      listeners.get(type)?.delete(fn);
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextTimerId++;
      timers.push({ id, fireAt: fakeNowMs + ms, fn, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id: ReturnType<typeof setTimeout>) {
      const entry = timers.find((t) => t.id === (id as unknown as number));
      if (entry) entry.cancelled = true;
    },
  };

  const dispatchFake = (
    type: string,
    pointerId = 1,
    extra: { detail?: number; pointerType?: string } = {},
  ) => {
    let prevented = false;
    let stopped = false;
    const ev = {
      type,
      pointerId,
      detail: extra.detail ?? (type === "dblclick" ? 2 : 1),
      pointerType: extra.pointerType ?? "mouse",
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    } as unknown as Event;
    for (const fn of Array.from(listeners.get(type) ?? [])) {
      fn(ev);
    }
    return { prevented, stopped };
  };

  const shield = createTrailingClickShield(fakeWindow, 450);

  // Arm pointer 1 on rejected/cancelled drag, then keep holding the mouse button for 2,000ms!
  shield.armForPointer(1);
  advanceTime(2_000);
  assert.equal(shield.isBlockingClicks(), true);

  // Release after 2 seconds -> trailing pointer click and dblclick are BOTH blocked,
  // while a keyboard-activated Enter/Space click (detail === 0, pointerType === "") passes right through!
  dispatchFake("pointerup", 1);
  const trailingClick = dispatchFake("click", 1, { detail: 1, pointerType: "mouse" });
  const trailingDblClick = dispatchFake("dblclick", 1, { detail: 2, pointerType: "mouse" });
  const keyboardEnterClick = dispatchFake("click", -1, { detail: 0, pointerType: "" });
  assert.equal(trailingClick.prevented, true);
  assert.equal(trailingClick.stopped, true);
  assert.equal(trailingDblClick.prevented, true);
  assert.equal(keyboardEnterClick.prevented, false);

  // Losing window focus (blur) without pointerup transitions to post-release expiry and never blocks keyboard Enter.
  shield.armForPointer(1);
  dispatchFake("blur");
  const keyboardAfterBlur = dispatchFake("click", -1, { detail: 0, pointerType: "" });
  assert.equal(keyboardAfterBlur.prevented, false);
  advanceTime(500);
  assert.equal(shield.isBlockingClicks(), false);

  // Immediately starting a new genuine pointerdown clears the post-release shield so fast subsequent clicks work.
  shield.armForPointer(1);
  dispatchFake("pointerup", 1);
  dispatchFake("pointerdown", 1);
  assert.equal(shield.isBlockingClicks(), false);
  const freshClick = dispatchFake("click", 1);
  assert.equal(freshClick.prevented, false);

  shield.dispose();
});

test("dispatchKeyboardAction cancels drag on Escape and suppresses Enter, Space, and all calendar shortcuts during active drag", () => {
  const baseCtx: KeyboardDispatchContext = {
    viewMode: "week",
    anchorDate: new Date("2026-12-15T18:00:00.000Z"),
    timeZone: "America/Los_Angeles",
    visibleEvents: [],
    accounts: [ACC_ORG],
    focusedMergeKey: "m-1",
    selectedMergeKey: "m-1",
    activeOverlay: "none",
    isEventDragActive: true,
  };

  const mkKey = (k: string, metaKey = false) => ({
    key: k,
    metaKey,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  });

  assert.deepEqual(dispatchKeyboardAction(mkKey("Escape"), baseCtx), {
    type: "cancel-event-drag",
  });

  for (const blocked of [
    mkKey("Enter"),
    mkKey(" "),
    mkKey("Delete"),
    mkKey("Backspace"),
    mkKey("e"),
    mkKey("h"),
    mkKey("l"),
    mkKey("d"),
    mkKey("w"),
    mkKey("m"),
    mkKey("c"),
    mkKey("a"),
    mkKey("k", true), // Cmd+K
    mkKey("1", true), // Cmd+1
  ]) {
    assert.deepEqual(dispatchKeyboardAction(blocked, baseCtx), {
      type: "suppress-during-drag",
    });
  }
});

test("CalendarGrid marks writable cards draggable in Week and Month views while keeping read-only cards non-draggable", () => {
  const writableTimed = makeRecord({
    id: "ev-w-timed",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
    title: "Writable Timed",
  });
  const writableBanner = makeRecord({
    id: "ev-w-banner",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_ORG.id,
    title: "Writable All-Day",
    isAllDay: true,
    startIso: "2026-12-15",
    endIso: "2026-12-16",
  });
  const readOnlyTimed = makeRecord({
    id: "ev-ro-timed",
    accountId: ACC_ORG.id,
    subCalendarId: CAL_RO.id,
    title: "Read-Only Holiday",
    startIso: "2026-12-16T18:00:00.000Z",
    endIso: "2026-12-16T19:00:00.000Z",
  });

  const merged = mergeCrossAccountEvents({
    events: [writableTimed, writableBanner, readOnlyTimed],
    accounts: [ACC_ORG],
    calendars: [CAL_ORG, CAL_RO],
  });
  assert.equal(canDragMergedEventCard(merged[0]), true);
  assert.equal(
    canDragMergedEventCard(merged.find((m) => m.primaryEventId === "ev-ro-timed")!),
    false,
  );

  const weekRange = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-15",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-12-15",
  });
  const weekHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "week",
      anchorDate: "2026-12-15",
      range: weekRange,
      events: merged,
      timeZone: "America/Los_Angeles",
      canStartEventDrag: () => ({ ok: false as const }),
      onEventDrop: () => {},
    }),
  );
  assert.match(
    weekHtml,
    /data-primary-event-id="ev-w-timed"[^>]*data-draggable="true"/,
  );
  assert.match(
    weekHtml,
    /data-primary-event-id="ev-w-banner"[^>]*data-draggable="true"/,
  );
  assert.match(
    weekHtml,
    /data-primary-event-id="ev-ro-timed"[^>]*data-draggable="false"/,
  );

  const monthRange = buildDateRange({
    mode: "month",
    anchorDate: "2026-12-15",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-12-15",
  });
  const monthHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "month",
      anchorDate: "2026-12-15",
      range: monthRange,
      events: merged,
      timeZone: "America/Los_Angeles",
      canStartEventDrag: () => ({ ok: false as const }),
      onEventDrop: () => {},
    }),
  );
  assert.match(
    monthHtml,
    /data-primary-event-id="ev-w-timed"[^>]*data-draggable="true"/,
  );
  assert.match(
    monthHtml,
    /data-primary-event-id="ev-ro-timed"[^>]*data-draggable="false"/,
  );
});

test("end-to-end Postgres writeback moves organizer event and propagates new timing to invited own-account copy", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();
  try {
    const { account: accOrg } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-drag-org",
      email: ACC_ORG.email,
      displayName: ACC_ORG.displayName,
      refreshToken: "rt-org",
      envelopeKey,
    });
    const { account: accAtt } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-drag-att",
      email: ACC_ATT.email,
      displayName: ACC_ATT.displayName,
      refreshToken: "rt-att",
      envelopeKey,
    });

    await db.query(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES
         ('cal-drag-org', $1, $2, 'Personal', true, 'owner', true, false, 'America/Los_Angeles', nextval('global_change_seq')),
         ('cal-drag-att', $3, $4, 'Work', true, 'owner', true, false, 'America/Los_Angeles', nextval('global_change_seq'))`,
      [accOrg.id, ACC_ORG.email, accAtt.id, ACC_ATT.email],
    );

    const savedOrg = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accOrg.id,
        accountEmail: accOrg.email,
        subCalendarId: "cal-drag-org",
        calendarTimeZone: "America/Los_Angeles",
        item: {
          id: "g-drag-org",
          iCalUID: "drag-shared-uid@google.com",
          status: "confirmed",
          summary: "1:1 Product Review",
          description: "Keep notes intact",
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          organizer: { email: accOrg.email, self: true },
          attendees: [
            { email: accOrg.email, organizer: true, self: true, responseStatus: "accepted" },
            { email: accAtt.email, responseStatus: "accepted" },
          ],
          etag: '"etag-org-v1"',
          start: { dateTime: "2026-12-15T18:00:00.000Z" },
          end: { dateTime: "2026-12-15T19:00:00.000Z" },
        },
      }),
    );

    const savedAtt = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: accAtt.id,
        accountEmail: accAtt.email,
        subCalendarId: "cal-drag-att",
        calendarTimeZone: "America/Los_Angeles",
        item: {
          id: "g-drag-att",
          iCalUID: "drag-shared-uid@google.com",
          status: "confirmed",
          summary: "1:1 Product Review",
          description: "Keep notes intact",
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          organizer: { email: accOrg.email },
          attendees: [
            { email: accOrg.email, organizer: true, responseStatus: "accepted" },
            { email: accAtt.email, self: true, responseStatus: "accepted" },
          ],
          etag: '"etag-att-v1"',
          start: { dateTime: "2026-12-15T18:00:00.000Z" },
          end: { dateTime: "2026-12-15T19:00:00.000Z" },
        },
      }),
    );

    let sentBody: Record<string, unknown> | null = null;
    const fakeGoogleFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok-org", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "g-drag-org",
          iCalUID: "drag-shared-uid@google.com",
          status: "confirmed",
          summary: "1:1 Product Review",
          description: "Keep notes intact",
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          organizer: { email: accOrg.email, self: true },
          attendees: [
            { email: accOrg.email, organizer: true, self: true, responseStatus: "accepted" },
            { email: accAtt.email, responseStatus: "accepted" },
          ],
          etag: '"etag-org-v2"',
          start: { dateTime: "2026-12-17T20:15:00.000Z", timeZone: "America/Los_Angeles" },
          end: { dateTime: "2026-12-17T21:15:00.000Z", timeZone: "America/Los_Angeles" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const nextStartIso = "2026-12-17T20:15:00.000Z";
    const nextEndIso = "2026-12-17T21:15:00.000Z";
    const result = await updateCalendarEvent(
      db,
      savedOrg.id,
      { startIso: nextStartIso, endIso: nextEndIso },
      {
        expectedEtag: savedOrg.etag,
        envelopeKey,
        clientId: "cid",
        clientSecret: "csec",
        fetchFn: fakeGoogleFetch,
      },
    );

    // Minimal timing-only PATCH sent to Google (leaves summary, description, conferenceData, attendees untouched).
    assert.deepEqual(Object.keys(sentBody ?? {}).sort(), ["end", "start"]);
    assert.equal(result.event.startIso, nextStartIso);
    assert.equal(result.event.description, "Keep notes intact");
    assert.equal(result.event.conferenceUrl, "https://meet.google.com/abc-defg-hij");

    // Organizer propagation moved BOTH accounts' copies in Postgres so merged card never splits!
    assert.equal(result.updatedEvents.length, 2);
    const updatedAtt = result.updatedEvents.find((e) => e.id === savedAtt.id)!;
    assert.equal(updatedAtt.startIso, nextStartIso);
    assert.equal(updatedAtt.endIso, nextEndIso);

    const postMerged = mergeCrossAccountEvents({
      events: result.updatedEvents,
      accounts: [accOrg, accAtt],
      calendars: [
        { ...CAL_ORG, id: "cal-drag-org", accountId: accOrg.id },
        { ...CAL_ATT, id: "cal-drag-att", accountId: accAtt.id },
      ],
    });
    assert.equal(postMerged.length, 1);
    assert.equal(
      postMerged[0].mergeKey,
      computeEventMergeKey({
        iCalUid: result.event.iCalUid,
        eventId: result.event.id,
        startIso: nextStartIso,
        isAllDay: false,
      }),
    );

    // If Google later rejects a PATCH with 412 and follow-up GET returns 410 Gone, server tombstones the event
    // and throws 409 ETAG_CONFLICT WITHOUT a stale confirmed `currentEvent`.
    const goneGoogleFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok-org", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return new Response(
          JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }),
          { status: 412, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: 410, message: "Resource has been deleted" } }),
        { status: 410, headers: { "content-type": "application/json" } },
      );
    };

    await assert.rejects(
      () =>
        updateCalendarEvent(
          db,
          result.event.id,
          {
            startIso: "2026-12-18T20:15:00.000Z",
            endIso: "2026-12-18T21:15:00.000Z",
          },
          {
            expectedEtag: result.event.etag,
            envelopeKey,
            clientId: "cid",
            clientSecret: "csec",
            fetchFn: goneGoogleFetch,
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof WritebackError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "ETAG_CONFLICT");
        assert.equal(err.currentEvent, undefined);
        return true;
      },
    );
  } finally {
    await db.close();
  }
});
