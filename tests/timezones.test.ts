import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MAX_DISPLAY_TIMEZONES,
  addTimeZone,
  computeWorkingHourOverlap,
  getTimezoneAbbreviation,
  getZonedDayBoundsMs,
  normalizeTimeZones,
  removeTimeZone,
  resolveWallRangeToMs,
  toggleTimeZone,
} from "../src/client/slots/timezones";
import {
  TimezoneGutter,
  TimezoneGutterBody,
  TimezoneGutterHeader,
} from "../src/components/TimezoneGutter";

test("timezone list normalization and mutation enforce 1..5 valid zones and preserve primary", () => {
  const initial = normalizeTimeZones([
    "America/Los_Angeles",
    "America/New_York",
    "Invalid/Zone",
    "America/New_York",
  ]);
  assert.deepEqual(initial, ["America/Los_Angeles", "America/New_York"]);

  let list = initial;
  for (const tz of ["Europe/London", "Europe/Berlin", "Asia/Singapore", "Asia/Tokyo"]) {
    list = addTimeZone(list, tz);
  }
  assert.equal(list.length, MAX_DISPLAY_TIMEZONES);
  assert.deepEqual(list, [
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Singapore",
  ]);

  // Removing primary is a no-op; removing secondary succeeds.
  assert.deepEqual(removeTimeZone(list, "America/Los_Angeles"), list);
  const afterRemove = removeTimeZone(list, "Europe/Berlin");
  assert.equal(afterRemove.includes("Europe/Berlin"), false);
  assert.equal(afterRemove.length, 4);

  // Toggle adds or removes secondary, leaves primary intact.
  const toggled = toggleTimeZone(afterRemove, "Asia/Tokyo");
  assert.equal(toggled.includes("Asia/Tokyo"), true);
  assert.equal(toggleTimeZone(toggled, "America/Los_Angeles").length, 5);
});

test("getTimezoneAbbreviation formats common global zones compactly across seasons", () => {
  const winterMs = Date.parse("2026-12-15T18:00:00Z");
  const summerMs = Date.parse("2026-07-15T18:00:00Z");

  assert.equal(getTimezoneAbbreviation("America/Los_Angeles", winterMs, "generic"), "PT");
  assert.equal(getTimezoneAbbreviation("America/Los_Angeles", winterMs, "instant"), "PST");
  assert.equal(getTimezoneAbbreviation("America/Los_Angeles", summerMs, "instant"), "PDT");
  assert.equal(getTimezoneAbbreviation("America/New_York", summerMs, "generic"), "ET");
  assert.equal(getTimezoneAbbreviation("America/New_York", summerMs, "instant"), "EDT");
  assert.equal(getTimezoneAbbreviation("Europe/London", winterMs, "generic"), "GMT");
  assert.equal(getTimezoneAbbreviation("Europe/London", summerMs, "generic"), "BST");
  assert.equal(getTimezoneAbbreviation("Europe/Berlin", winterMs, "generic"), "CET");
  assert.equal(getTimezoneAbbreviation("Europe/Berlin", summerMs, "generic"), "CEST");
  assert.equal(getTimezoneAbbreviation("Asia/Singapore", winterMs, "generic"), "SGT");
  assert.equal(getTimezoneAbbreviation("Asia/Kathmandu", winterMs, "generic"), "NPT");
});

test("computeWorkingHourOverlap handles PT+ET, UTC+Kathmandu 12:15 cutoff, and staggered NY/London DST", () => {
  const ptEt = computeWorkingHourOverlap(
    ["America/Los_Angeles", "America/New_York"],
    "2026-12-15"
  );
  assert.equal(ptEt.hasFullOverlap, true);
  assert.equal(ptEt.totalOverlapMinutes, 360);
  assert.deepEqual(
    ptEt.overlapIntervals.map((iv) => [iv.startMinute, iv.endMinute]),
    [[540, 900]] // 9:00am - 3:00pm PT
  );

  // UTC + Asia/Kathmandu (UTC+5:45): overlaps 09:00..12:15 UTC on Dec 15.
  const ktm = computeWorkingHourOverlap(["UTC", "Asia/Kathmandu"], "2026-12-15");
  assert.equal(ktm.hasFullOverlap, true);
  assert.equal(ktm.totalOverlapMinutes, 195);
  assert.equal(ktm.overlapIntervals[0]?.startIso, "2026-12-15T09:00:00.000Z");
  assert.equal(ktm.overlapIntervals[0]?.endIso, "2026-12-15T12:15:00.000Z");
  assert.deepEqual(ktm.hourlyRows[12]?.overlapFractions, [{ start: 0, end: 0.25 }]);

  // Staggered spring DST: NY already EDT on Mar 16, UK still GMT -> 13:00..18:00 UTC.
  const mar16 = computeWorkingHourOverlap(
    ["UTC", "America/New_York", "Europe/London"],
    "2026-03-16"
  );
  assert.equal(mar16.overlapIntervals[0]?.startIso, "2026-03-16T13:00:00.000Z");
  assert.equal(mar16.overlapIntervals[0]?.endIso, "2026-03-16T18:00:00.000Z");

  // By Mar 30, UK moved to BST -> 13:00..17:00 UTC.
  const mar30 = computeWorkingHourOverlap(
    ["UTC", "America/New_York", "Europe/London"],
    "2026-03-30"
  );
  assert.equal(mar30.overlapIntervals[0]?.startIso, "2026-03-30T13:00:00.000Z");
  assert.equal(mar30.overlapIntervals[0]?.endIso, "2026-03-30T17:00:00.000Z");
});

test("computeWorkingHourOverlap pins LA+Singapore seasonal flip and supports multi-day deltas", () => {
  // July 15 (LA on PDT UTC-7, SGT UTC+8 = 15h gap): 0 overlap between 9-6 windows.
  const july = computeWorkingHourOverlap(
    ["America/Los_Angeles", "Asia/Singapore"],
    "2026-07-15"
  );
  assert.equal(july.hasFullOverlap, false);
  assert.equal(july.totalOverlapMinutes, 0);
  assert.deepEqual(july.overlapIntervals, []);

  // Dec 15 (LA on PST UTC-8, SGT UTC+8 = 16h gap): 5pm-6pm LA == 9am-10am Dec 16 SGT.
  const dec = computeWorkingHourOverlap(
    ["America/Los_Angeles", "Asia/Singapore"],
    "2026-12-15"
  );
  assert.equal(dec.hasFullOverlap, true);
  assert.equal(dec.totalOverlapMinutes, 60);
  assert.equal(dec.overlapIntervals[0]?.startIso, "2026-12-16T01:00:00.000Z");
  assert.equal(dec.overlapIntervals[0]?.endIso, "2026-12-16T02:00:00.000Z");
  assert.equal(dec.hourlyRows[17]?.zones[1]?.dayDelta, 1);

  // Pago Pago (UTC-11) vs Kiritimati (UTC+14) = +2 calendar-day delta at certain hours.
  const idl = computeWorkingHourOverlap(
    ["Pacific/Pago_Pago", "Pacific/Kiritimati"],
    "2026-12-15"
  );
  assert.equal(idl.hourlyRows[23]?.zones[1]?.dayDelta, 2);
});

test("resolveWallRangeToMs and getZonedDayBoundsMs handle Spring Forward and Fall Back DST", () => {
  // LA Spring Forward 2026-03-08 (23-hour day, skips 02:00-02:59).
  const springBounds = getZonedDayBoundsMs("2026-03-08", "America/Los_Angeles");
  assert.equal(springBounds.dayDurationMinutes, 1380);
  assert.equal(resolveWallRangeToMs("2026-03-08", 120, 165, "America/Los_Angeles"), null);
  const acrossSpring = resolveWallRangeToMs("2026-03-08", 90, 210, "America/Los_Angeles");
  assert.ok(acrossSpring);
  assert.equal(acrossSpring.endMs - acrossSpring.startMs, 60 * 60_000);

  // Santiago 2026-09-06 skips midnight (00:00-00:59), day starts at 01:00.
  assert.equal(resolveWallRangeToMs("2026-09-06", 0, 60, "America/Santiago"), null);
  const santiagoPartial = resolveWallRangeToMs("2026-09-06", 0, 120, "America/Santiago");
  assert.ok(santiagoPartial);
  assert.equal(santiagoPartial.endMs - santiagoPartial.startMs, 60 * 60_000);

  // Lord Howe 2026-10-04 skips 02:00-02:29; 02:00-03:00 preserves valid 02:30-03:00.
  const lordHowe = resolveWallRangeToMs("2026-10-04", 120, 180, "Australia/Lord_Howe");
  assert.ok(lordHowe);
  assert.equal(lordHowe.endMs - lordHowe.startMs, 30 * 60_000);

  // LA Fall Back 2026-11-01 (25-hour day, 01:00-01:59 repeats).
  const fallBounds = getZonedDayBoundsMs("2026-11-01", "America/Los_Angeles");
  assert.equal(fallBounds.dayDurationMinutes, 1500);

  const earlier15 = resolveWallRangeToMs("2026-11-01", 75, 90, "America/Los_Angeles", "earlier");
  const later15 = resolveWallRangeToMs("2026-11-01", 75, 90, "America/Los_Angeles", "later");
  assert.ok(earlier15 && later15);
  assert.equal(earlier15.endMs - earlier15.startMs, 15 * 60_000);
  assert.equal(later15.endMs - later15.startMs, 15 * 60_000);
  assert.equal(later15.startMs - earlier15.startMs, 60 * 60_000);

  // 1:45am - 2:00am in occurrence 1 must stay 15m (ending 09:00Z = 1:00am PST), not 75m.
  const boundary15 = resolveWallRangeToMs("2026-11-01", 105, 120, "America/Los_Angeles", "earlier");
  assert.ok(boundary15);
  assert.equal(boundary15.endMs - boundary15.startMs, 15 * 60_000);
  assert.equal(new Date(boundary15.endMs).toISOString(), "2026-11-01T09:00:00.000Z");

  // Moving start of 1:00-2:00am back 15m to 0:45-2:00am adds 15m (75m total), keeping 1:00am PST end.
  const extendedStart = resolveWallRangeToMs("2026-11-01", 45, 120, "America/Los_Angeles", "earlier");
  assert.ok(extendedStart);
  assert.equal(extendedStart.endMs - extendedStart.startMs, 75 * 60_000);
  assert.equal(new Date(extendedStart.endMs).toISOString(), "2026-11-01T09:00:00.000Z");
});

test("computeWorkingHourOverlap preserves Lord Howe partial 2am row and London transition header", () => {
  // Lord Howe 2026-10-04 skips 02:00-02:29, so 02:30-03:00 is valid (half row [0.5, 1]).
  const lordHoweOverlap = computeWorkingHourOverlap(
    ["Australia/Lord_Howe"],
    "2026-10-04",
    { startHour: 2, endHour: 4 }
  );
  const row2 = lordHoweOverlap.hourlyRows[2];
  assert.equal(row2?.isNonexistentPrimaryHour, false);
  assert.equal(row2?.primaryLabel, "2:30a");
  assert.deepEqual(row2?.overlapFractions, [{ start: 0.5, end: 1 }]);

  // London on March 29, 2026 transitions GMT -> BST; header shows GMT/BST rather than only GMT.
  const mar29Header = renderToStaticMarkup(
    React.createElement(TimezoneGutterHeader, {
      timeZones: ["Europe/London", "UTC"],
      referenceDateYmd: "2026-03-29",
    })
  );
  assert.match(mar29Header, /GMT\/BST/);
});

test("TimezoneGutter components render cleanly via SSR for 1 to 5 zones", () => {
  const zones = [
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Singapore",
  ];
  const compositeHtml = renderToStaticMarkup(
    React.createElement(TimezoneGutter, {
      timeZones: zones,
      referenceDateYmd: "2026-12-15",
      hourHeightPx: 60,
      onChangeTimeZones: () => {},
    })
  );
  assert.match(compositeHtml, /PT/);
  assert.match(compositeHtml, /ET/);
  assert.match(compositeHtml, /GMT/);
  assert.match(compositeHtml, /CET/);
  assert.match(compositeHtml, /SGT/);

  const splitHeader = renderToStaticMarkup(
    React.createElement(TimezoneGutterHeader, {
      timeZones: ["America/Los_Angeles", "Asia/Singapore"],
      referenceDateYmd: "2026-07-15",
    })
  );
  assert.match(splitHeader, /0h overlap/);

  const splitBody = renderToStaticMarkup(
    React.createElement(TimezoneGutterBody, {
      timeZones: ["America/Los_Angeles", "America/New_York"],
      referenceDateYmd: "2026-12-15",
      hourHeightPx: 48,
    })
  );
  assert.match(splitBody, /data-timezone-overlap-strip="true"/);
});
