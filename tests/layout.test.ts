import test from "node:test";
import assert from "node:assert/strict";
import type { MergedCalendarEvent } from "../src/types/calendar";
import {
  DEFAULT_HOUR_HEIGHT_PX,
  addMinutesToIso,
  buildDateRange,
  computeAllDayBannerLayout,
  computeMonthGridLayout,
  computeTimedEventLayout,
  formatEventTimeRange,
  getChronologicalEventOrder,
  gridSlotToIso,
  isBannerEvent,
  stepAnchorDateKey,
  zonedDayStartMs,
} from "../src/client/layout";
import { resolveTimeGridGesture } from "../src/components/grid/TimeGrid";

function makeEvent(overrides: Partial<MergedCalendarEvent> & { mergeKey: string }): MergedCalendarEvent {
  return {
    iCalUid: overrides.mergeKey,
    primaryEventId: `evt-${overrides.mergeKey}`,
    primaryAccountId: "acc-1",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "Work",
    title: `Event ${overrides.mergeKey}`,
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-15T17:00:00.000Z",
    endIso: "2026-12-15T18:00:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: "owner@acme.example",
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
        googleEventId: `gevt-${overrides.mergeKey}`,
        email: "owner@acme.example",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
    ],
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

test("buildDateRange generates day, clamped nday (2-7), week, and 5/6-row month grids", () => {
  const dayRange = buildDateRange({
    mode: "day",
    anchorDate: "2026-12-15",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-12-15",
  });
  assert.equal(dayRange.days.length, 1);
  assert.equal(dayRange.days[0].dateKey, "2026-12-15");
  assert.equal(dayRange.days[0].isToday, true);

  const clampedLow = buildDateRange({
    mode: "nday",
    anchorDate: "2026-12-15",
    nDays: 1,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(clampedLow.days.length, 2);

  const clampedHigh = buildDateRange({
    mode: "nday",
    anchorDate: "2026-12-15",
    nDays: 10,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(clampedHigh.days.length, 7);

  const weekSun = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-15",
    weekStartsOn: 0,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(weekSun.days.length, 7);
  assert.equal(weekSun.days[0].dateKey, "2026-12-13");
  assert.equal(weekSun.days[6].dateKey, "2026-12-19");

  const weekMon = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-15",
    weekStartsOn: 1,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(weekMon.days[0].dateKey, "2026-12-14");
  assert.equal(weekMon.days[6].dateKey, "2026-12-20");

  // August 2026 begins on Saturday and has 31 days -> requires 6 week rows when weekStartsOn = 0.
  const sixRowMonth = buildDateRange({
    mode: "month",
    anchorDate: "2026-08-15",
    weekStartsOn: 0,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(sixRowMonth.weeks.length, 6);
  assert.equal(sixRowMonth.days.length, 42);
  assert.equal(sixRowMonth.days[0].dateKey, "2026-07-26");
  assert.equal(sixRowMonth.days[0].isCurrentMonth, false);
  assert.equal(sixRowMonth.days[6].dateKey, "2026-08-01");
  assert.equal(sixRowMonth.days[6].isCurrentMonth, true);

  // February 2026 starts on Sunday with 28 days -> padded to 5 rows (35 days), never 4 rows.
  const feb2026Month = buildDateRange({
    mode: "month",
    anchorDate: "2026-02-15",
    weekStartsOn: 0,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(feb2026Month.weeks.length, 5);
  assert.equal(feb2026Month.days.length, 35);

  // Month stepping clamps month-end days cleanly.
  assert.equal(stepAnchorDateKey("2026-01-31", "month", 1), "2026-02-28");
  assert.equal(stepAnchorDateKey("2024-01-31", "month", 1), "2024-02-29");
  assert.equal(stepAnchorDateKey("2026-12-15", "nday", 1, 4), "2026-12-19");
});

test("DST boundaries: America/Santiago midnight jump and Los Angeles fall-back/spring-forward", () => {
  // America/Santiago jumps from 2026-09-05 23:59:59 -04 to 2026-09-06 01:00:00 -03 (2026-09-06T04:00:00Z).
  const santiagoSep6Start = zonedDayStartMs("2026-09-06", "America/Santiago");
  assert.equal(new Date(santiagoSep6Start).toISOString(), "2026-09-06T04:00:00.000Z");

  const santiagoRange = buildDateRange({
    mode: "nday",
    anchorDate: "2026-09-05",
    nDays: 2,
    timeZone: "America/Santiago",
  });
  const endsAtSantiagoMidnightJump = makeEvent({
    mergeKey: "santiago-end",
    startIso: "2026-09-06T02:00:00.000Z", // 22:00 CLT Sep 5
    endIso: "2026-09-06T04:00:00.000Z", // First valid instant of Sep 6 (01:00 CLST)
    timeZone: "America/Santiago",
  });
  const sep5Layout = computeTimedEventLayout([endsAtSantiagoMidnightJump], santiagoRange.days[0], 0, {
    timeZone: "America/Santiago",
  });
  const sep6Layout = computeTimedEventLayout([endsAtSantiagoMidnightJump], santiagoRange.days[1], 1, {
    timeZone: "America/Santiago",
  });
  assert.equal(sep5Layout.length, 1);
  assert.equal(sep5Layout[0].endMinutes, 1440);
  assert.equal(sep6Layout.length, 0);

  // Event starting at 01:00 CLST on Sep 6 renders at the 1:00 AM row (minute 60), not 0:00 AM.
  const startsAtSantiago1am = makeEvent({
    mergeKey: "santiago-1am",
    startIso: "2026-09-06T04:00:00.000Z",
    endIso: "2026-09-06T05:00:00.000Z",
    timeZone: "America/Santiago",
  });
  const sep6Start1am = computeTimedEventLayout([startsAtSantiago1am], santiagoRange.days[1], 1, {
    timeZone: "America/Santiago",
  });
  assert.equal(sep6Start1am[0].startMinutes, 60);
  assert.equal(sep6Start1am[0].endMinutes, 120);

  // Los Angeles fall-back on 2026-11-01: 1:45 AM PDT -> 1:15 AM PST (30 min duration) must have positive height.
  const laFallBackRange = buildDateRange({
    mode: "day",
    anchorDate: "2026-11-01",
    timeZone: "America/Los_Angeles",
  });
  const fallBackCross = makeEvent({
    mergeKey: "la-fallback",
    startIso: "2026-11-01T08:45:00.000Z", // 1:45 AM PDT
    endIso: "2026-11-01T09:15:00.000Z", // 1:15 AM PST
    timeZone: "America/Los_Angeles",
  });
  const fallBackLayout = computeTimedEventLayout([fallBackCross], laFallBackRange.days[0], 0, {
    hourHeightPx: 60,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(fallBackLayout.length, 1);
  assert.equal(fallBackLayout[0].startMinutes, 105);
  assert.equal(fallBackLayout[0].endMinutes, 135);
  assert.equal(fallBackLayout[0].heightPx, 30);

  // Repeated fall-back hour disambiguation: earlier vs later differ by 1 hour.
  assert.equal(
    gridSlotToIso("2026-11-01", 90, "America/Los_Angeles", "earlier"),
    "2026-11-01T08:30:00.000Z"
  );
  assert.equal(
    gridSlotToIso("2026-11-01", 90, "America/Los_Angeles", "later"),
    "2026-11-01T09:30:00.000Z"
  );

  // Spring-forward skipped 2:30 AM on 2026-03-08 snaps forward to 3:00 AM PDT, preserving positive slot duration.
  const skippedStart = gridSlotToIso("2026-03-08", 150, "America/Los_Angeles");
  assert.equal(skippedStart, "2026-03-08T10:00:00.000Z");
  assert.equal(addMinutesToIso(skippedStart, 30), "2026-03-08T10:30:00.000Z");

  // Fall-back formatting includes both PDT and PST when start and end offsets differ.
  const formattedFallBack = formatEventTimeRange(fallBackCross, "America/Los_Angeles");
  assert.match(formattedFallBack, /PDT/);
  assert.match(formattedFallBack, /PST/);

  // Dragging 1:30-3:30 AM across March 8 spring-forward resolves both ends in display TZ.
  const springDrag = resolveTimeGridGesture({
    dateKey: "2026-03-08",
    timeZone: "America/Los_Angeles",
    anchorMinute: 90, // 1:30 AM
    releaseMinute: 195, // 3:15 slot -> exclusive end 3:30 AM (210)
    moved: true,
    slotStepMinutes: 15,
    defaultSlotDurationMinutes: 30,
  });
  assert.equal(springDrag.kind, "range");
  assert.equal(springDrag.slot.startIso, "2026-03-08T09:30:00.000Z"); // 1:30 AM PST
  assert.equal(springDrag.slot.endIso, "2026-03-08T10:30:00.000Z"); // 3:30 AM PDT

  // Release coordinates govern drag end even if move stopped earlier.
  const releaseWinsDrag = resolveTimeGridGesture({
    dateKey: "2026-12-15",
    timeZone: "UTC",
    anchorMinute: 600, // 10:00
    releaseMinute: 660, // 11:00 slot -> end 11:15
    moved: true,
    slotStepMinutes: 15,
    defaultSlotDurationMinutes: 30,
  });
  assert.equal(releaseWinsDrag.slot.startIso, "2026-12-15T10:00:00.000Z");
  assert.equal(releaseWinsDrag.slot.endIso, "2026-12-15T11:15:00.000Z");

  // 23-hour spring-forward day event (00:00 PST to 00:00 PDT next day = 23h elapsed) is not >= 24h elapsed.
  const twentyThreeHourEvent = makeEvent({
    mergeKey: "dst-23h",
    startIso: "2026-03-08T08:00:00.000Z",
    endIso: "2026-03-09T07:00:00.000Z",
    isAllDay: false,
  });
  assert.equal(isBannerEvent(twentyThreeHourEvent), false);
});

test("computeTimedEventLayout packs connected clusters, expands free spans, and avoids late-night overlap", () => {
  const range = buildDateRange({
    mode: "day",
    anchorDate: "2026-12-15",
    timeZone: "UTC",
  });
  const day = range.days[0];

  // Transitive cluster: A (09:00-10:30), B (09:30-10:00), C (10:00-11:00) -> 2 columns total.
  const a = makeEvent({
    mergeKey: "a",
    startIso: "2026-12-15T09:00:00.000Z",
    endIso: "2026-12-15T10:30:00.000Z",
  });
  const b = makeEvent({
    mergeKey: "b",
    startIso: "2026-12-15T09:30:00.000Z",
    endIso: "2026-12-15T10:00:00.000Z",
  });
  const c = makeEvent({
    mergeKey: "c",
    startIso: "2026-12-15T10:00:00.000Z",
    endIso: "2026-12-15T11:00:00.000Z",
  });
  // Separate disjoint event D (13:00-14:00) -> 1 column at 100% width.
  const d = makeEvent({
    mergeKey: "d",
    startIso: "2026-12-15T13:00:00.000Z",
    endIso: "2026-12-15T14:00:00.000Z",
  });

  const packed = computeTimedEventLayout([c, b, d, a], day, 0, {
    hourHeightPx: DEFAULT_HOUR_HEIGHT_PX,
    timeZone: "UTC",
  });

  const byKey = new Map(packed.map((item) => [item.event.mergeKey, item]));
  assert.equal(byKey.get("a")?.columnCount, 2);
  assert.equal(byKey.get("a")?.leftPct, 0);
  assert.equal(byKey.get("a")?.widthPct, 50);
  assert.equal(byKey.get("b")?.leftPct, 50);
  assert.equal(byKey.get("b")?.widthPct, 50);
  assert.equal(byKey.get("c")?.leftPct, 50);
  assert.equal(byKey.get("c")?.widthPct, 50);
  assert.equal(byKey.get("d")?.columnCount, 1);
  assert.equal(byKey.get("d")?.widthPct, 100);

  // Two-card late-night visual bounds collision: 23:40-23:55 + 23:55-23:59 (expanded upward to 23:45-24:00).
  const late1 = makeEvent({
    mergeKey: "late-1",
    startIso: "2026-12-15T23:40:00.000Z",
    endIso: "2026-12-15T23:55:00.000Z",
  });
  const late2 = makeEvent({
    mergeKey: "late-2",
    startIso: "2026-12-15T23:55:00.000Z",
    endIso: "2026-12-15T23:59:00.000Z",
  });

  const latePacked = computeTimedEventLayout([late1, late2], day, 0, {
    hourHeightPx: 60,
    minVisualMinutes: 15,
    timeZone: "UTC",
  });
  const l1 = latePacked.find((item) => item.event.mergeKey === "late-1");
  const l2 = latePacked.find((item) => item.event.mergeKey === "late-2");
  assert.ok(l1 && l2);
  assert.equal(l1.columnCount, 2);
  assert.equal(l2.columnCount, 2);
  assert.notEqual(l1.column, l2.column);
  assert.equal(l2.visualStartMinutes, 23 * 60 + 45);
  assert.equal(l2.visualEndMinutes, 24 * 60);
  assert.ok(l2.topPx + l2.heightPx <= 24 * 60);
});

test("midnight boundary slicing, week-crossing banners, and single chronological focus entry", () => {
  const range = buildDateRange({
    mode: "nday",
    anchorDate: "2026-12-18",
    nDays: 4, // Fri Dec 18 .. Mon Dec 21 (crosses Sat->Sun week boundary)
    timeZone: "America/Los_Angeles",
  });

  const endsAtMidnight = makeEvent({
    mergeKey: "ends-midnight",
    startIso: "2026-12-18T22:00:00-08:00",
    endIso: "2026-12-19T00:00:00-08:00",
  });
  const crossesMidnight = makeEvent({
    mergeKey: "cross-midnight",
    startIso: "2026-12-18T23:00:00-08:00",
    endIso: "2026-12-19T01:30:00-08:00",
  });
  const allDaySingle = makeEvent({
    mergeKey: "all-day-dec18",
    isAllDay: true,
    startIso: "2026-12-18",
    endIso: "2026-12-19",
  });
  const multiDayWeekBoundary = makeEvent({
    mergeKey: "offsite",
    isAllDay: true,
    startIso: "2026-12-18T00:00:00.000Z",
    endIso: "2026-12-22T00:00:00.000Z", // Dec 18..21 inclusive
  });

  const dec18Timed = computeTimedEventLayout(
    [endsAtMidnight, crossesMidnight, allDaySingle, multiDayWeekBoundary],
    range.days[0],
    0,
    { timeZone: "America/Los_Angeles" }
  );
  const dec19Timed = computeTimedEventLayout(
    [endsAtMidnight, crossesMidnight, allDaySingle, multiDayWeekBoundary],
    range.days[1],
    1,
    { timeZone: "America/Los_Angeles" }
  );

  // ends-midnight gets NO slice on Dec 19; cross-midnight gets slices on both days.
  assert.deepEqual(
    dec18Timed.map((s) => s.event.mergeKey),
    ["ends-midnight", "cross-midnight"]
  );
  assert.deepEqual(
    dec19Timed.map((s) => s.event.mergeKey),
    ["cross-midnight"]
  );
  assert.equal(dec18Timed[1].continuesAfter, true);
  assert.equal(dec19Timed[0].continuesBefore, true);

  // All-day date-only string does not shift backward in LA (-08:00).
  const banners = computeAllDayBannerLayout(
    [allDaySingle, multiDayWeekBoundary],
    range.days,
    "America/Los_Angeles"
  );
  const singleBanner = banners.items.find((b) => b.event.mergeKey === "all-day-dec18");
  assert.equal(singleBanner?.startCol, 0);
  assert.equal(singleBanner?.spanCols, 1);

  // Month grid splits week-crossing multi-day banner cleanly across consecutive week rows.
  const monthRange = buildDateRange({
    mode: "month",
    anchorDate: "2026-12-15",
    weekStartsOn: 0,
    timeZone: "America/Los_Angeles",
  });
  const monthRows = computeMonthGridLayout([multiDayWeekBoundary], monthRange.weeks, "America/Los_Angeles");
  const week3Banner = monthRows[2].banners.find((b) => b.event.mergeKey === "offsite");
  const week4Banner = monthRows[3].banners.find((b) => b.event.mergeKey === "offsite");
  assert.ok(week3Banner && week4Banner);
  assert.equal(week3Banner.startCol, 5); // Fri Dec 18
  assert.equal(week3Banner.spanCols, 2); // Fri-Sat
  assert.equal(week3Banner.continuesAfter, true);
  assert.equal(week4Banner.startCol, 0); // Sun Dec 20
  assert.equal(week4Banner.spanCols, 2); // Sun-Mon
  assert.equal(week4Banner.continuesBefore, true);

  // Chronological focus order yields one unique entry per mergeKey and sorts chronologically across banners & timed events.
  const weekRange = buildDateRange({
    mode: "week",
    anchorDate: "2026-12-15",
    weekStartsOn: 0,
    timeZone: "America/Los_Angeles",
  });
  const sunAllDay = makeEvent({
    mergeKey: "sun-allday",
    isAllDay: true,
    startIso: "2026-12-13",
    endIso: "2026-12-14",
  });
  const sunTimed = makeEvent({
    mergeKey: "sun-9am",
    startIso: "2026-12-13T17:00:00.000Z", // 9am PST Sunday
    endIso: "2026-12-13T18:00:00.000Z",
  });
  const friAllDay = makeEvent({
    mergeKey: "fri-allday",
    isAllDay: true,
    startIso: "2026-12-18",
    endIso: "2026-12-19",
  });
  const weekFocusOrder = getChronologicalEventOrder(
    [friAllDay, sunTimed, sunAllDay],
    weekRange
  );
  assert.deepEqual(
    weekFocusOrder.map((e) => e.mergeKey),
    ["sun-allday", "sun-9am", "fri-allday"]
  );

  const focusOrder = getChronologicalEventOrder(
    [endsAtMidnight, crossesMidnight, allDaySingle, multiDayWeekBoundary],
    range
  );
  assert.equal(focusOrder.length, 4);
  assert.equal(new Set(focusOrder.map((e) => e.mergeKey)).size, 4);
});
