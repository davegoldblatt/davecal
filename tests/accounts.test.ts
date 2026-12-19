import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeSoloAccountTransition,
  computeToggleAccountTransition,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "../src/client/accounts/visibility";
import {
  dispatchAccountShortcut,
  matchAccountShortcut,
} from "../src/client/accounts/shortcuts";
import { applyShowAllPatches } from "../src/client/accounts/useAccountControls";
import { createCalendarCacheStore } from "../src/client/cache/calendarStore";
import { AccountBar, buildAccountReconnectHref } from "../src/components/AccountBar";
import type { AccountRecord, SubCalendarRecord } from "../src/types/calendar";

function makeAccount(
  id: string,
  overrides: Partial<AccountRecord> = {},
): AccountRecord {
  return {
    id,
    email: `${id}@example.com`,
    displayName: id,
    shortLabel: id,
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: "2026-12-11T10:00:00Z",
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function makeCalendar(
  id: string,
  accountId: string,
  overrides: Partial<SubCalendarRecord> = {},
): SubCalendarRecord {
  return {
    id,
    accountId,
    googleCalendarId: `${id}@group.calendar.google.com`,
    summary: "Primary",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

test("sortAccountsDeterministically preserves stable Cmd+1..9 ordering across label/color edits", () => {
  const acc1 = makeAccount("acc-1", {
    shortLabel: "Zed",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-11T10:00:00Z",
  });
  const acc2 = makeAccount("acc-2", {
    shortLabel: "Alpha",
    createdAt: "2026-12-02T00:00:00Z",
    updatedAt: "2026-12-11T09:00:00Z",
  });

  const before = sortAccountsDeterministically([acc2, acc1]);
  assert.deepEqual(
    before.map((a) => a.id),
    ["acc-1", "acc-2"],
  );

  const editedAcc1 = {
    ...acc1,
    shortLabel: "Personal",
    colorHex: "#059669",
    updatedAt: "2026-12-11T12:00:00Z",
  };
  const after = sortAccountsDeterministically([acc2, editedAcc1]);
  assert.deepEqual(
    after.map((a) => a.id),
    ["acc-1", "acc-2"],
  );
});

test("solo transitions handle disabled accounts, switching, clearing, and removal", () => {
  const acc1 = makeAccount("acc-1", { enabled: false });
  const acc2 = makeAccount("acc-2", { enabled: true });
  const accounts = [acc1, acc2];

  // Soloing disabled acc-1 sets soloAccountId to acc-1.
  const soloed1 = computeSoloAccountTransition(accounts, null, "acc-1");
  assert.equal(soloed1, "acc-1");

  // Switching solo to acc-2 updates target.
  const soloed2 = computeSoloAccountTransition(accounts, soloed1, "acc-2");
  assert.equal(soloed2, "acc-2");

  // Soloing acc-2 again clears solo back to null (restoring acc-1=false, acc-2=true).
  const unsoloed = computeSoloAccountTransition(accounts, soloed2, "acc-2");
  assert.equal(unsoloed, null);

  // Regular toggle on hidden acc-1 while acc-2 is soloed exits solo and enables acc-1.
  const toggleFromSolo = computeToggleAccountTransition(accounts, "acc-2", "acc-1");
  assert.deepEqual(toggleFromSolo, {
    nextSoloAccountId: null,
    patches: [{ accountId: "acc-1", patch: { enabled: true } }],
  });

  // Removing soloed account clears effective solo automatically.
  assert.equal(resolveSoloAccountId([acc2], "acc-1"), null);
});

test("showAllAccounts patches disabled accounts and rolls back only failed patches", async () => {
  const acc1 = makeAccount("acc-1", { enabled: false });
  const acc2 = makeAccount("acc-2", { enabled: false });
  const cal1 = makeCalendar("cal-1", "acc-1", { visible: false, muted: true });

  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      const url = String(input);
      if (url.endsWith("/acc-1")) {
        return new Response(JSON.stringify({ ...acc1, enabled: true, changeSeq: "2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "Server error" }), { status: 500 });
    },
  });

  store.applyBootstrapResponse({
    accounts: [acc1, acc2],
    calendars: [cal1],
    events: [],
    cursor: "1",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  const outcome = await applyShowAllPatches(
    store.getSnapshot().accounts,
    (id, patch) => store.patchAccount(id, patch),
  );

  assert.equal(outcome.nextSoloAccountId, null);
  assert.deepEqual(outcome.failedAccountIds, ["acc-2"]);
  const finalAccounts = store.getSnapshot().accounts;
  assert.equal(finalAccounts.find((a) => a.id === "acc-1")?.enabled, true);
  assert.equal(finalAccounts.find((a) => a.id === "acc-2")?.enabled, false);
  // Sub-calendar visible/muted choices stay preserved.
  const finalCal1 = store.getSnapshot().calendars.find((c) => c.id === "cal-1");
  assert.equal(finalCal1?.visible, false);
  assert.equal(finalCal1?.muted, true);
});

test("macOS Option+digit uses physical event.code and suppresses editable/dialog/repeat targets", () => {
  const acc1 = makeAccount("acc-1");
  const acc2 = makeAccount("acc-2");
  const ordered = [acc1, acc2];

  // macOS Option+2 emits key="™" with code="Digit2".
  const opt2Match = matchAccountShortcut({
    code: "Digit2",
    key: "™",
    metaKey: false,
    altKey: true,
    ctrlKey: false,
    shiftKey: false,
  });
  assert.deepEqual(opt2Match, { type: "solo", index: 2 });

  // Repeat or extra modifiers must not match.
  assert.equal(
    matchAccountShortcut({
      code: "Digit1",
      key: "1",
      metaKey: true,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      repeat: true,
    }),
    null,
  );
  assert.equal(
    matchAccountShortcut({
      code: "Digit1",
      key: "1",
      metaKey: true,
      altKey: false,
      ctrlKey: true,
      shiftKey: false,
    }),
    null,
  );

  // Editable target or dialog ancestor suppresses shortcut.
  assert.equal(
    matchAccountShortcut({
      code: "Digit1",
      key: "1",
      metaKey: true,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      target: { tagName: "INPUT" },
    }),
    null,
  );
  assert.equal(
    matchAccountShortcut({
      code: "Digit1",
      key: "1",
      metaKey: true,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      target: {
        tagName: "BUTTON",
        closest: (selector: string) =>
          selector.includes('[role="dialog"]') ? {} : null,
      },
    }),
    null,
  );

  // Dispatch calls exact handler and marks default prevented.
  const calls: string[] = [];
  let prevented = false;
  const handled = dispatchAccountShortcut(
    {
      code: "Digit0",
      key: "0",
      metaKey: true,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      },
    },
    ordered,
    {
      toggleAccount: (id) => calls.push(`toggle:${id}`),
      soloAccount: (id) => calls.push(`solo:${id}`),
      showAllAccounts: () => calls.push("show-all"),
    },
  );
  assert.equal(handled, true);
  assert.equal(prevented, true);
  assert.deepEqual(calls, ["show-all"]);

  // Out-of-range digit with 2 accounts does not match or swallow event.
  const outOfRange = dispatchAccountShortcut(
    {
      code: "Digit5",
      key: "5",
      metaKey: true,
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
    },
    ordered,
    {
      toggleAccount: (id) => calls.push(`toggle:${id}`),
      soloAccount: (id) => calls.push(`solo:${id}`),
      showAllAccounts: () => calls.push("show-all"),
    },
  );
  assert.equal(outOfRange, false);
});

test("AccountBar SSR render outputs accounts, solo reset control, Sync, and Add Account link", () => {
  const html = renderToStaticMarkup(
    React.createElement(AccountBar, {
      accounts: [
        makeAccount("acc-1", { shortLabel: "Personal", colorHex: "#2563EB" }),
        makeAccount("acc-2", {
          shortLabel: "Acme Workspace",
          colorHex: "#059669",
          syncError: "Token expired",
        }),
      ],
      calendars: [makeCalendar("cal-1", "acc-1")],
      soloAccountId: "acc-1",
    }),
  );

  assert.match(html, /Personal/);
  assert.match(html, /Acme Workspace/);
  assert.match(html, /Solo/);
  assert.match(html, /Show All/);
  assert.match(html, /Sync/);
  assert.match(html, /\+ Add Account/);
  assert.match(html, /\/api\/accounts\/oauth\/start/);
  assert.match(html, /account-sync-error-banner/);
  assert.match(html, /Sync paused for Acme Workspace/);
  assert.match(html, /Token expired/);
  assert.match(html, /Reconnect Acme Workspace/);
  assert.match(html, /login_hint=acc-2%40example\.com/);
  assert.match(html, /bg-rose-400/);
});

test("AccountBar surfaces shared sync error banner for multiple expired accounts and stays green when healthy", () => {
  const erroredHtml = renderToStaticMarkup(
    React.createElement(AccountBar, {
      accounts: [
        makeAccount("acc-1", {
          email: "one@example.com",
          shortLabel: "Personal",
          syncError: "Token has been expired or revoked.",
        }),
        makeAccount("acc-2", {
          email: "two@example.com",
          shortLabel: "Work",
          syncError: "Token has been expired or revoked.",
        }),
      ],
      calendars: [],
    }),
  );

  assert.match(erroredHtml, /Sync paused for 2 accounts:/);
  assert.match(erroredHtml, /Token has been expired or revoked\./);
  assert.match(erroredHtml, /Reconnect Personal/);
  assert.match(erroredHtml, /Reconnect Work/);
  assert.match(erroredHtml, /login_hint=one%40example\.com/);
  assert.match(erroredHtml, /login_hint=two%40example\.com/);
  assert.doesNotMatch(erroredHtml, /bg-emerald-400/);

  const healthyHtml = renderToStaticMarkup(
    React.createElement(AccountBar, {
      accounts: [
        makeAccount("acc-1", { email: "one@example.com", shortLabel: "Personal" }),
      ],
      calendars: [],
    }),
  );

  assert.doesNotMatch(healthyHtml, /account-sync-error-banner/);
  assert.match(healthyHtml, /bg-emerald-400/);

  assert.equal(
    buildAccountReconnectHref("/api/accounts/oauth/start", "user+1@example.com"),
    "/api/accounts/oauth/start?login_hint=user%2B1%40example.com",
  );
  assert.equal(
    buildAccountReconnectHref("/api/accounts/oauth/start?source=bar", "a@example.com"),
    "/api/accounts/oauth/start?source=bar&login_hint=a%40example.com",
  );
});
