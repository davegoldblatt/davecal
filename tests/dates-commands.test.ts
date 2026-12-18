import test from "node:test";
import assert from "node:assert/strict";
import type { AccountRecord, MergedCalendarEvent } from "../src/types/calendar";
import { buildCommandCenterItems } from "../src/client/keyboard/commands";
import {
  formatDateKey,
  getZonedDateParts,
  parseNaturalDateJump,
  resolveEventDate,
  resolveEventDateKey,
  stepAnchorDate,
  zonedNoonToDate,
} from "../src/client/keyboard/dates";

function makeAccount(id: string, shortLabel: string, enabled = true): AccountRecord {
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

test("stepAnchorDate clamps Jan 31 month steps, steps N-day spans, and preserves calendar day across US DST transitions", () => {
  const tz = "America/Los_Angeles";

  // Jan 31 + 1 month -> Feb 28 (non-leap 2026) and Feb 29 (leap 2024).
  const jan31_2026 = zonedNoonToDate({ year: 2026, month: 1, day: 31 }, tz);
  const feb2026 = stepAnchorDate(jan31_2026, "month", 1, { timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(feb2026, tz)), "2026-02-28");

  const jan31_2024 = zonedNoonToDate({ year: 2024, month: 1, day: 31 }, tz);
  const feb2024 = stepAnchorDate(jan31_2024, "month", 1, { timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(feb2024, tz)), "2024-02-29");

  // 3-day step crossing US spring-forward DST (Mar 7 -> Mar 10, 2026).
  const mar7 = zonedNoonToDate({ year: 2026, month: 3, day: 7 }, tz);
  const mar10 = stepAnchorDate(mar7, "nday", 1, { nDays: 3, timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(mar10, tz)), "2026-03-10");

  // 3-day step backward across US fall-back DST (Nov 2 -> Oct 30, 2026).
  const nov2 = zonedNoonToDate({ year: 2026, month: 11, day: 2 }, tz);
  const oct30 = stepAnchorDate(nov2, "nday", -1, { nDays: 3, timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(oct30, tz)), "2026-10-30");

  // Week & day step.
  const nextWeek = stepAnchorDate(mar7, "week", 1, { timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(nextWeek, tz)), "2026-03-14");
  const prevDay = stepAnchorDate(mar7, "day", -1, { timeZone: tz });
  assert.equal(formatDateKey(getZonedDateParts(prevDay, tz)), "2026-03-06");
});

test("resolveEventDate preserves date-only all-day events without UTC midnight backward shift", () => {
  const allDayEvent: MergedCalendarEvent = {
    mergeKey: "holiday-1",
    iCalUid: null,
    primaryEventId: "evt-holiday",
    primaryAccountId: "acc-1",
    primaryColorHex: "#059669",
    primaryShortLabel: "Personal",
    title: "Christmas",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-25T00:00:00.000Z",
    endIso: "2026-12-26T00:00:00.000Z",
    isAllDay: true,
    timeZone: "UTC",
    status: "confirmed",
    organizerEmail: null,
    attendees: [],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [],
    updatedAt: "2026-12-11T10:00:00.000Z",
  };

  const tz = "America/Los_Angeles";
  assert.equal(resolveEventDateKey(allDayEvent, tz), "2026-12-25");
  const resolved = resolveEventDate(allDayEvent, tz);
  assert.equal(formatDateKey(getZonedDateParts(resolved, tz)), "2026-12-25");
});

test("parseNaturalDateJump handles march 14, next tuesday, normalized previous/prev cues, and DST UTC boundary", () => {
  const refFriDec11 = new Date("2026-12-11T18:00:00.000Z"); // Fri Dec 11 2026 10:00 PST
  const refMonDec14 = new Date("2026-12-14T18:00:00.000Z"); // Mon Dec 14 2026 10:00 PST
  const tz = "America/Los_Angeles";

  assert.equal(
    parseNaturalDateJump("march 14", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2027-03-14"
  );
  assert.equal(
    parseNaturalDateJump("next tuesday", { referenceDate: refFriDec11, timeZone: tz })?.dateKey,
    "2026-12-15"
  );
  assert.equal(
    parseNaturalDateJump("tuesday", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2026-12-15"
  );
  assert.equal(
    parseNaturalDateJump("next tuesday", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2026-12-22"
  );
  assert.equal(
    parseNaturalDateJump("previous Tuesday", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2026-12-08"
  );
  assert.equal(
    parseNaturalDateJump("prev Tue", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2026-12-08"
  );
  assert.equal(
    parseNaturalDateJump("last Tuesday", { referenceDate: refMonDec14, timeZone: tz })?.dateKey,
    "2026-12-08"
  );

  // Elapsed-hour offset at US spring-forward 02:30 UTC displaying UTC stays 2026-03-08 (23:30 UTC).
  const dstRef = new Date("2026-03-08T02:30:00.000Z");
  assert.equal(
    parseNaturalDateJump("in 21 hours", { referenceDate: dstRef, timeZone: "UTC" })?.dateKey,
    "2026-03-08"
  );

  // Elapsed-hour offset from 2026-03-08T06:30Z ("in 1 hour" -> 07:30Z) must land on
  // March 7 in America/Los_Angeles regardless of host TZ (e.g. New York DST spring-forward).
  const nySpringRef = new Date("2026-03-08T06:30:00.000Z");
  assert.equal(
    parseNaturalDateJump("in 1 hour", {
      referenceDate: nySpringRef,
      timeZone: "America/Los_Angeles",
    })?.dateKey,
    "2026-03-07"
  );

  // Midnight boundary between NY (2026-12-12) and LA (2026-12-11) at 06:30Z.
  const crossTzRef = new Date("2026-12-12T06:30:00.000Z");
  assert.equal(
    parseNaturalDateJump("tomorrow", { referenceDate: crossTzRef, timeZone: "America/New_York" })?.dateKey,
    "2026-12-13"
  );
  assert.equal(
    parseNaturalDateJump("tomorrow", { referenceDate: crossTzRef, timeZone: "America/Los_Angeles" })?.dateKey,
    "2026-12-12"
  );
});

test("buildCommandCenterItems ranks view switches cleanly against ambiguous '3 days', exposes account shortcuts, and surfaces natural-language date jumps", () => {
  const accounts = [
    makeAccount("acc-1", "Personal", false),
    makeAccount("acc-2", "Acme Workspace", true),
  ];
  const ref = new Date("2026-12-11T18:00:00.000Z");

  // "3 days" ranks 3-Day View first, with the concrete resolved date alternative labeled below.
  const threeDays = buildCommandCenterItems("3 days", {
    accounts,
    viewMode: "week",
    nDays: 4,
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(threeDays[0]?.action.type, "set-view");
  if (threeDays[0]?.action.type === "set-view") {
    assert.equal(threeDays[0].action.viewMode, "nday");
    assert.equal(threeDays[0].action.nDays, 3);
  }
  const dateAlt = threeDays.find((item) => item.action.type === "jump-date");
  assert.ok(dateAlt?.title.includes("2026"));
  assert.ok(dateAlt?.subtitle?.includes("2026-12-14"));

  // "march 14" ranks Jump to Mar 14, 2027 first.
  const marchJump = buildCommandCenterItems("march 14", {
    accounts,
    viewMode: "week",
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(marchJump[0]?.action.type, "jump-date");
  if (marchJump[0]?.action.type === "jump-date") {
    assert.equal(marchJump[0].action.dateKey, "2027-03-14");
  }

  // "solo acme" surfaces Solo Acme Workspace with Opt+2 shortcut.
  const soloAcme = buildCommandCenterItems("solo acme", {
    accounts,
    viewMode: "week",
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(soloAcme[0]?.action.type, "solo-account");
  if (soloAcme[0]?.action.type === "solo-account") {
    assert.equal(soloAcme[0].action.accountId, "acc-2");
    assert.equal(soloAcme[0].action.accountIndex, 2);
  }

  // "day" ranks Switch to Day View first (never 2-Day View), and "3 day view" ranks 3-Day View first.
  const dayItems = buildCommandCenterItems("day", {
    accounts,
    viewMode: "week",
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.deepEqual(dayItems[0]?.action, { type: "set-view", viewMode: "day" });

  const threeDayViewItems = buildCommandCenterItems("3 day view", {
    accounts,
    viewMode: "week",
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.deepEqual(threeDayViewItems[0]?.action, {
    type: "set-view",
    viewMode: "nday",
    nDays: 3,
  });

  // "sync" surfaces Sync All Accounts (`Cmd+R`).
  const syncItems = buildCommandCenterItems("sync", {
    accounts,
    viewMode: "week",
    referenceDate: ref,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(syncItems[0]?.action.type, "sync");
});
