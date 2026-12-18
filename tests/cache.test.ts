import test from "node:test";
import assert from "node:assert/strict";
import { createCalendarCacheStore } from "../src/client/cache/calendarStore";
import {
  createIdbPersistence,
  type DavecalCacheDbSchema,
} from "../src/client/cache/idbCache";
import type { IDBPDatabase } from "idb";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  SubCalendarRecord,
} from "../src/types/calendar";

function makeAccount(id: string, overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id,
    email: `${id}@example.com`,
    displayName: id,
    shortLabel: id,
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: "2026-12-11T10:00:00Z",
    syncError: null,
    changeSeq: "10",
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
    changeSeq: "10",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function makeEvent(
  id: string,
  accountId = "acc-1",
  subCalendarId = "cal-1",
  overrides: Partial<CalendarEventRecord> = {},
): CalendarEventRecord {
  return {
    id,
    accountId,
    subCalendarId,
    googleEventId: `g-${id}`,
    iCalUid: `uid-${id}`,
    status: "confirmed",
    title: `Event ${id}`,
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: null,
    startIso: "2026-12-15T18:00:00Z",
    endIso: "2026-12-15T19:00:00Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: null,
    selfResponseStatus: "accepted",
    attendees: [],
    recurringEventId: null,
    etag: null,
    deletedAt: null,
    changeSeq: "10",
    updatedAt: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("useSyncExternalStore snapshot identity and SSR safety without IndexedDB", async () => {
  const store = createCalendarCacheStore({ persistence: null });
  assert.equal(store.getServerSnapshot(), store.getServerSnapshot());
  assert.equal(store.getServerSnapshot().isHydrated, false);

  const first = store.getSnapshot();
  assert.equal(store.getSnapshot(), first);

  const bootstrap: BootstrapResponse = {
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1")],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  };
  store.applyBootstrapResponse(bootstrap);

  const second = store.getSnapshot();
  assert.notEqual(second, first);
  assert.equal(store.getSnapshot(), second);
  assert.equal(second.events.length, 1);
  assert.equal(second.cursor, "10");

  // IDB persistence gracefully degrades to null when indexedDB is unavailable (Node/SSR).
  const idb = createIdbPersistence("test-non-browser");
  assert.equal(await idb.loadSnapshot(), null);
});

test("bootstrap, delta tombstones, resetRequired, and stale response rejection", async () => {
  let resolveOldDelta!: (res: Response) => void;
  let markOldDeltaStarted!: () => void;
  const oldDeltaStarted = new Promise<void>((resolve) => {
    markOldDeltaStarted = resolve;
  });
  let callIndex = 0;

  const bootstrap1: BootstrapResponse = {
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1"), makeEvent("evt-2")],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  };

  const bootstrap2: BootstrapResponse = {
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-reset", "acc-1", "cal-1", { changeSeq: "25" })],
    cursor: "25",
    serverTimeIso: "2026-12-11T10:05:00Z",
  };

  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    callIndex += 1;
    if (url === "/api/bootstrap") {
      return jsonResponse(callIndex === 1 ? bootstrap1 : bootstrap2);
    }
    if (url === "/api/deltas?since=10") {
      return new Promise<Response>((resolve) => {
        resolveOldDelta = resolve;
        markOldDeltaStarted();
      });
    }
    if (url === "/api/deltas?since=15") {
      const resetDelta: DeltasResponse = {
        accounts: [],
        calendars: [],
        events: [],
        deletedEventIds: [],
        cursor: "20",
        resetRequired: true,
        serverTimeIso: "2026-12-11T10:04:00Z",
      };
      return jsonResponse(resetDelta);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const store = createCalendarCacheStore({ persistence: null, fetcher });
  await store.bootstrap();
  assert.equal(store.getSnapshot().cursor, "10");
  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id),
    ["evt-1", "evt-2"],
  );

  // Start a slow delta from cursor 10 and wait until the fetch is actually in flight.
  const slowDeltaPromise = store.pullDeltas();
  await oldDeltaStarted;

  // Meanwhile an external delta applies and advances cursor to 15, deleting evt-1 via deletedEventIds
  // and evt-2 via deletedAt.
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [
      makeEvent("evt-2", "acc-1", "cal-1", {
        deletedAt: "2026-12-11T10:02:00Z",
        changeSeq: "15",
      }),
      makeEvent("evt-3", "acc-1", "cal-1", { changeSeq: "15" }),
    ],
    deletedEventIds: ["evt-1"],
    cursor: "15",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:02:00Z",
  });

  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id),
    ["evt-3"],
  );
  assert.equal(store.getSnapshot().cursor, "15");

  // Resolve the old delta (started from cursor 10); it must be rejected as stale.
  resolveOldDelta(
    jsonResponse({
      accounts: [],
      calendars: [],
      events: [makeEvent("evt-stale", "acc-1", "cal-1", { changeSeq: "12" })],
      deletedEventIds: [],
      cursor: "12",
      resetRequired: false,
      serverTimeIso: "2026-12-11T10:01:00Z",
    } satisfies DeltasResponse),
  );
  await slowDeltaPromise;
  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id),
    ["evt-3"],
  );
  assert.equal(store.getSnapshot().cursor, "15");

  // Next delta returns resetRequired: true -> triggers bootstrap2 cleanly.
  await store.pullDeltas();
  assert.equal(store.getSnapshot().cursor, "25");
  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id),
    ["evt-reset"],
  );
});

test("overlapping optimistic mutations roll back independently without reverting sibling edits or newer deltas", () => {
  const store = createCalendarCacheStore({ persistence: null });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [
      makeEvent("evt-1", "acc-1", "cal-1", {
        title: "Original",
        selfResponseStatus: "needsAction",
        changeSeq: "10",
      }),
      makeEvent("evt-2", "acc-1", "cal-1", { title: "Unrelated", changeSeq: "10" }),
    ],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  const opRsvp = store.applyOptimisticEventUpsert(
    makeEvent("evt-1", "acc-1", "cal-1", {
      title: "Original",
      selfResponseStatus: "accepted",
    }),
  );
  const opRename = store.applyOptimisticEventUpsert(
    makeEvent("evt-1", "acc-1", "cal-1", {
      title: "Renamed Title",
      selfResponseStatus: "accepted",
    }),
  );

  assert.equal(
    store.getSnapshot().events.find((e) => e.id === "evt-1")?.title,
    "Renamed Title",
  );

  // Concurrent delta arrives updating evt-2 and changing evt-1's location.
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [
      makeEvent("evt-1", "acc-1", "cal-1", {
        title: "Original",
        location: "Room 4B",
        selfResponseStatus: "needsAction",
        changeSeq: "12",
      }),
      makeEvent("evt-2", "acc-1", "cal-1", { title: "Updated Unrelated", changeSeq: "12" }),
    ],
    deletedEventIds: [],
    cursor: "12",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:01:00Z",
  });

  // Roll back only the first RSVP op; rename op and delta update on evt-2 must survive.
  opRsvp.rollback();
  assert.equal(
    store.getSnapshot().events.find((e) => e.id === "evt-1")?.title,
    "Renamed Title",
  );
  assert.equal(
    store.getSnapshot().events.find((e) => e.id === "evt-2")?.title,
    "Updated Unrelated",
  );

  // If rename also rolls back, confirmed delta state (Room 4B) remains intact.
  opRename.rollback();
  const confirmedEvt1 = store.getSnapshot().events.find((e) => e.id === "evt-1");
  assert.equal(confirmedEvt1?.title, "Original");
  assert.equal(confirmedEvt1?.location, "Room 4B");
});

test("optimistic create replaces temp ID on commit and retargets follow-up pending edit", () => {
  const store = createCalendarCacheStore({ persistence: null });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  const tempEvent = makeEvent("temp-1", "acc-1", "cal-1", {
    title: "Draft Lunch",
    changeSeq: "10",
  });
  const createOp = store.applyOptimisticEventUpsert(tempEvent);

  // Follow-up optimistic edit on the temp event while create is still in flight.
  const editOp = store.applyOptimisticEventUpsert({
    ...tempEvent,
    title: "Draft Lunch @ Harbor Cafe",
  });

  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id),
    ["temp-1"],
  );

  // Server responds with canonical ID; cursor stays at 10 (not advanced by single write!).
  createOp.commit(
    makeEvent("evt-real-1", "acc-1", "cal-1", {
      title: "Draft Lunch",
      changeSeq: "11",
    }),
  );

  assert.equal(store.getSnapshot().cursor, "10");
  assert.deepEqual(
    store.getSnapshot().events.map((e) => ({ id: e.id, title: e.title })),
    [{ id: "evt-real-1", title: "Draft Lunch @ Harbor Cafe" }],
  );

  // Rollback the follow-up edit reveals canonical server event under evt-real-1.
  editOp.rollback();
  assert.deepEqual(
    store.getSnapshot().events.map((e) => ({ id: e.id, title: e.title })),
    [{ id: "evt-real-1", title: "Draft Lunch" }],
  );
});

test("late save commit cannot resurrect an event deleted by a delta while save was in flight", () => {
  const store = createCalendarCacheStore({ persistence: null });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1", "acc-1", "cal-1", { changeSeq: "10" })],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  // Start an optimistic edit on evt-1.
  const saveOp = store.applyOptimisticEventUpsert(
    makeEvent("evt-1", "acc-1", "cal-1", { title: "Edited Title" }),
  );

  // While save is in flight, delta at cursor 15 deletes evt-1.
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [],
    deletedEventIds: ["evt-1"],
    cursor: "15",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:02:00Z",
  });

  // Stale save response from changeSeq 12 resolves later — evt-1 must remain deleted.
  saveOp.commit(
    makeEvent("evt-1", "acc-1", "cal-1", {
      title: "Edited Title",
      changeSeq: "12",
    }),
  );

  assert.equal(
    store.getSnapshot().events.find((e) => e.id === "evt-1"),
    undefined,
  );
});

test("401 authentication rejection clears cached owner data and invalidates in-flight bootstrap", async () => {
  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      if (String(input).startsWith("/api/deltas")) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      return jsonResponse({ error: "Unexpected" }, 500);
    },
  });

  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1")],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });
  assert.equal(store.getSnapshot().events.length, 1);

  await store.pullDeltas();
  const snap = store.getSnapshot();
  assert.equal(snap.authRequired, true);
  assert.equal(snap.accounts.length, 0);
  assert.equal(snap.events.length, 0);
  assert.equal(snap.cursor, null);
});

test("patchAccount optimistically updates account and sub-calendars and rolls back on API failure", async () => {
  let shouldFail = false;
  const acc1 = makeAccount("acc-1", {
    shortLabel: "Personal",
    colorHex: "#2563EB",
    changeSeq: "10",
  });
  const cal1 = makeCalendar("cal-1", "acc-1", { visible: true, muted: false });
  const cal2 = makeCalendar("cal-2", "acc-1", {
    primary: false,
    summary: "Holidays",
    visible: true,
    muted: false,
  });

  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (_input, init) => {
      if (shouldFail) {
        return jsonResponse({ error: "Upstream unavailable" }, 502);
      }
      const patch = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        account: {
          ...acc1,
          shortLabel: patch.shortLabel ?? acc1.shortLabel,
          colorHex: patch.colorHex ?? acc1.colorHex,
          changeSeq: "11",
        },
        calendars: [
          {
            ...cal2,
            visible: false,
            muted: true,
            changeSeq: "11",
          },
        ],
      });
    },
  });

  store.applyBootstrapResponse({
    accounts: [acc1],
    calendars: [cal1, cal2],
    events: [],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  await store.patchAccount("acc-1", {
    shortLabel: "Home",
    colorHex: "#059669",
    calendars: [{ id: "cal-2", visible: false, muted: true }],
  });

  let snap = store.getSnapshot();
  assert.equal(snap.accounts[0].shortLabel, "Home");
  assert.equal(snap.accounts[0].colorHex, "#059669");
  assert.equal(snap.calendars.find((c) => c.id === "cal-2")?.visible, false);
  assert.equal(snap.calendars.find((c) => c.id === "cal-2")?.muted, true);
  // Global cursor remains at 10 (single account patch never advances delta cursor).
  assert.equal(snap.cursor, "10");

  // Second patch fails -> rolls back cleanly to committed Home / #059669 / cal-2 visible:false.
  shouldFail = true;
  await assert.rejects(
    store.patchAccount("acc-1", {
      shortLabel: "Broken",
      calendars: [{ id: "cal-1", visible: false }],
    }),
    /Upstream unavailable/,
  );

  snap = store.getSnapshot();
  assert.equal(snap.accounts[0].shortLabel, "Home");
  assert.equal(snap.calendars.find((c) => c.id === "cal-1")?.visible, true);
});

test("deleting or committing follow-up edit on temp create uses canonical server ID", () => {
  const store = createCalendarCacheStore({ persistence: null });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  // Case A: delete before create resolves.
  const temp1 = makeEvent("temp-1", "acc-1", "cal-1", { title: "To Delete" });
  const createOp1 = store.applyOptimisticEventUpsert(temp1);
  const deleteOp1 = store.applyOptimisticEventDelete("temp-1");
  assert.equal(store.getSnapshot().events.length, 0);

  createOp1.commit(makeEvent("evt-real-1", "acc-1", "cal-1", { title: "To Delete", changeSeq: "11" }));
  assert.equal(store.getSnapshot().events.length, 0);

  deleteOp1.commit();
  assert.equal(store.getSnapshot().events.length, 0);

  // Case B: follow-up edit committed without a server record must not restore temp-2.
  const temp2 = makeEvent("temp-2", "acc-1", "cal-1", { title: "Initial" });
  const createOp2 = store.applyOptimisticEventUpsert(temp2);
  const editOp2 = store.applyOptimisticEventUpsert({ ...temp2, title: "Updated" });

  createOp2.commit(makeEvent("evt-real-2", "acc-1", "cal-1", { title: "Initial", changeSeq: "12" }));
  editOp2.commit();
  assert.deepEqual(
    store.getSnapshot().events.map((e) => ({ id: e.id, title: e.title })),
    [{ id: "evt-real-2", title: "Updated" }],
  );
});

test("older save commit cannot restore event after local delete or bootstrap omission", () => {
  const store = createCalendarCacheStore({ persistence: null });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [
      makeEvent("evt-1", "acc-1", "cal-1", { changeSeq: "10" }),
      makeEvent("evt-2", "acc-1", "cal-1", { changeSeq: "10" }),
    ],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });

  // Local delete after saveOp1 starts (even with unrelated cursor bump to 11).
  const saveOp1 = store.applyOptimisticEventUpsert(
    makeEvent("evt-1", "acc-1", "cal-1", { title: "Stale Edit 1" }),
  );
  const delOp1 = store.applyOptimisticEventDelete("evt-1");
  delOp1.commit();
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [],
    deletedEventIds: [],
    cursor: "11",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:01:00Z",
  });
  saveOp1.commit(
    makeEvent("evt-1", "acc-1", "cal-1", { title: "Stale Edit 1", changeSeq: "12" }),
  );
  assert.equal(store.getSnapshot().events.find((e) => e.id === "evt-1"), undefined);

  // Full refresh (bootstrap) at cursor 15 omits evt-2; delayed save at changeSeq 12 stays blocked.
  const saveOp2 = store.applyOptimisticEventUpsert(
    makeEvent("evt-2", "acc-1", "cal-1", { title: "Stale Edit 2" }),
  );
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [],
    cursor: "15",
    serverTimeIso: "2026-12-11T10:02:00Z",
  });
  saveOp2.commit(
    makeEvent("evt-2", "acc-1", "cal-1", { title: "Stale Edit 2", changeSeq: "12" }),
  );
  assert.equal(store.getSnapshot().events.find((e) => e.id === "evt-2"), undefined);
});

test("delayed bootstrap response cannot overwrite newer delta changes or roll cursor backwards", async () => {
  let resolveSlowBootstrap!: (res: Response) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      if (String(input) === "/api/bootstrap") {
        return new Promise<Response>((resolve) => {
          resolveSlowBootstrap = resolve;
          markStarted();
        });
      }
      throw new Error(`Unexpected URL: ${input}`);
    },
  });

  const slowBoot = store.bootstrap();
  await started;

  // Newer delta arrives while slow bootstrap is in flight.
  store.applyDeltasResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1", "acc-1", "cal-1", { title: "Newer Title", changeSeq: "20" })],
    deletedEventIds: [],
    cursor: "20",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:05:00Z",
  });

  resolveSlowBootstrap(
    jsonResponse({
      accounts: [makeAccount("acc-1")],
      calendars: [makeCalendar("cal-1", "acc-1")],
      events: [makeEvent("evt-1", "acc-1", "cal-1", { title: "Older Title", changeSeq: "11" })],
      cursor: "11",
      serverTimeIso: "2026-12-11T10:01:00Z",
    } satisfies BootstrapResponse),
  );
  await slowBoot;

  assert.equal(store.getSnapshot().cursor, "20");
  assert.equal(store.getSnapshot().events[0]?.title, "Newer Title");
});

test("idbCache rebuilds full snapshot on next write after a failed disk transaction instead of advancing cursor", async () => {
  const diskData = {
    accounts: new Map<string, AccountRecord>(),
    calendars: new Map<string, SubCalendarRecord>(),
    events: new Map<string, CalendarEventRecord>(),
    meta: new Map<string, { key: string; cursor: string | null }>(),
  };

  let failNextCommit = false;

  const fakeDb = {
    transaction(storeNames: string[]) {
      const pendingOps: Array<() => void> = [];
      const tx = {
        objectStore(name: string) {
          const storeMap: Map<string, unknown> =
            name === "accounts"
              ? diskData.accounts
              : name === "calendars"
                ? diskData.calendars
                : name === "events"
                  ? diskData.events
                  : diskData.meta;
          return {
            clear: async () => {
              pendingOps.push(() => storeMap.clear());
            },
            put: async (value: { id?: string; key?: string }) => {
              const key = name === "meta" ? String(value.key) : String(value.id);
              pendingOps.push(() => {
                storeMap.set(key, value);
              });
            },
            delete: async (key: string) => {
              pendingOps.push(() => {
                storeMap.delete(key);
              });
            },
            getAll: async () => Array.from(storeMap.values()),
            get: async (key: string) => storeMap.get(key),
          };
        },
        get done() {
          void storeNames;
          if (failNextCommit) {
            failNextCommit = false;
            return Promise.reject(new Error("QuotaExceededError"));
          }
          for (const op of pendingOps) {
            op();
          }
          return Promise.resolve();
        },
      };
      return tx;
    },
  };

  const persistence = createIdbPersistence("test-recovery", {
    openDb: async () => fakeDb as unknown as IDBPDatabase<DavecalCacheDbSchema>,
  });

  const store = createCalendarCacheStore({ persistence });
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [],
    cursor: "10",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(diskData.meta.get("snapshot")?.cursor, "10");

  // First delta (cursor 11, evt-1) fails disk transaction.
  failNextCommit = true;
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [makeEvent("evt-1", "acc-1", "cal-1", { changeSeq: "11" })],
    deletedEventIds: [],
    cursor: "11",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:01:00Z",
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(diskData.meta.get("snapshot")?.cursor, "10");
  assert.equal(persistence.hasPendingWriteFailure?.(), true);

  // Second delta (cursor 12, evt-2) rebuilds full snapshot including evt-1 and evt-2.
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [makeEvent("evt-2", "acc-1", "cal-1", { changeSeq: "12" })],
    deletedEventIds: [],
    cursor: "12",
    resetRequired: false,
    serverTimeIso: "2026-12-11T10:02:00Z",
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(persistence.hasPendingWriteFailure?.(), false);
  assert.equal(diskData.meta.get("snapshot")?.cursor, "12");
  assert.deepEqual(Array.from(diskData.events.keys()).sort(), ["evt-1", "evt-2"]);
});

test("empty pullDeltas preserves exact array references, skips IDB writes, and coalesces concurrent delta requests", async () => {
  let saveSnapshotCalls = 0;
  let saveDeltaCalls = 0;
  let fetchCount = 0;
  let notifyFirstFetchStarted!: () => void;
  const firstFetchStarted = new Promise<void>((r) => {
    notifyFirstFetchStarted = r;
  });
  let releaseFirstFetch!: () => void;
  const firstFetchGate = new Promise<void>((r) => {
    releaseFirstFetch = r;
  });

  const store = createCalendarCacheStore({
    persistence: {
      loadSnapshot: async () => null,
      replaceSnapshot: async () => {
        saveSnapshotCalls += 1;
      },
      applyDelta: async () => {
        saveDeltaCalls += 1;
      },
      commitRecords: async () => {},
      clear: async () => {},
      hasPendingWriteFailure: () => false,
    },
    fetcher: async (input) => {
      const url = String(input);
      if (url.startsWith("/api/deltas")) {
        fetchCount += 1;
        if (fetchCount === 1) {
          notifyFirstFetchStarted();
          await firstFetchGate;
        }
        const payload: DeltasResponse = {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "25",
          resetRequired: false,
          serverTimeIso: "2026-12-18T12:00:00Z",
        };
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1")],
    calendars: [makeCalendar("cal-1", "acc-1")],
    events: [makeEvent("evt-1", "acc-1", "cal-1", { changeSeq: "25" })],
    cursor: "25",
    serverTimeIso: "2026-12-18T11:59:00Z",
  });
  assert.equal(saveSnapshotCalls, 1);

  const beforeSnap = store.getSnapshot();
  const p1 = store.pullDeltas();
  await firstFetchStarted;
  const p2 = store.pullDeltas();
  const p3 = store.pullDeltas();
  const p4 = store.pullDeltas();
  releaseFirstFetch();
  await Promise.all([p1, p2, p3, p4]);

  const afterSnap = store.getSnapshot();
  assert.equal(afterSnap.events, beforeSnap.events, "events array identity must remain ===");
  assert.equal(afterSnap.accounts, beforeSnap.accounts, "accounts array identity must remain ===");
  assert.equal(afterSnap.calendars, beforeSnap.calendars, "calendars array identity must remain ===");
  assert.equal(saveDeltaCalls, 0, "0-change delta polls must skip IDB write transactions");
  assert.equal(fetchCount, 2, "concurrent pullDeltas calls coalesce into 1 active + 1 trailing fetch");
});

test("lower-cursor resetRequired clears stale tombstones, withdraws stale events, retries mid-reset commits, and batches multi-record writes", async () => {
  let bootstrapCalls = 0;
  let onFirstResetBootstrapStarted!: () => void;
  const firstResetBootstrapStarted = new Promise<void>((r) => {
    onFirstResetBootstrapStarted = r;
  });
  let releaseFirstResetBootstrap!: () => void;
  const firstResetBootstrapGate = new Promise<void>((r) => {
    releaseFirstResetBootstrap = r;
  });

  let midResetCommittedEvent: CalendarEventRecord | null = null;

  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      const url = String(input);
      if (url.startsWith("/api/deltas")) {
        const payload: DeltasResponse = {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "15",
          resetRequired: true,
          serverTimeIso: "2026-12-18T12:05:00Z",
        };
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      if (url === "/api/bootstrap") {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) {
          onFirstResetBootstrapStarted();
          await firstResetBootstrapGate;
        }
        const events: CalendarEventRecord[] = [
          makeEvent("evt-reborn", "acc-1", "cal-1", {
            title: "Rebuilt at Lower Cursor",
            changeSeq: "10",
          }),
          ...(midResetCommittedEvent ? [midResetCommittedEvent] : []),
        ];
        const boot: BootstrapResponse = {
          accounts: [makeAccount("acc-1", { changeSeq: "8" })],
          calendars: [makeCalendar("cal-1", "acc-1", { changeSeq: "9" })],
          events,
          cursor: midResetCommittedEvent ? "16" : "15",
          serverTimeIso: "2026-12-18T12:05:01Z",
        };
        return new Response(JSON.stringify(boot), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // Start at high cursor 500 with a tombstone at seq 501 for evt-reborn and an old stale event.
  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-1", { changeSeq: "500" })],
    calendars: [makeCalendar("cal-1", "acc-1", { changeSeq: "500" })],
    events: [
      makeEvent("evt-reborn", "acc-1", "cal-1", { changeSeq: "499" }),
      makeEvent("evt-stale-only", "acc-1", "cal-1", { changeSeq: "500" }),
    ],
    cursor: "500",
    serverTimeIso: "2026-12-18T12:00:00Z",
  });
  store.applyDeltasResponse({
    accounts: [],
    calendars: [],
    events: [],
    deletedEventIds: ["evt-reborn"],
    cursor: "501",
    resetRequired: false,
    serverTimeIso: "2026-12-18T12:01:00Z",
  });

  const resetPromise = store.pullDeltas();
  await firstResetBootstrapStarted;

  // Stale pre-reset events must already be withdrawn while reset bootstrap is in flight.
  assert.equal(store.getSnapshot().events.length, 0);

  // Commit an optimistic mutation while reset bootstrap #1 is in flight (server already at seq 16).
  const optimisticHandle = store.applyOptimisticEventUpsert(
    makeEvent("optimistic-mid", "acc-1", "cal-1", { changeSeq: "0" }),
  );
  midResetCommittedEvent = makeEvent("evt-mid-committed", "acc-1", "cal-1", {
    title: "Committed Mid-Reset",
    changeSeq: "16",
  });
  optimisticHandle.commit(midResetCommittedEvent);

  releaseFirstResetBootstrap();
  await resetPromise;

  const recovered = store.getSnapshot();
  assert.equal(bootstrapCalls, 2, "must retry reset bootstrap once when a mutation committed mid-reset");
  assert.equal(recovered.cursor, "16");
  assert.deepEqual(
    recovered.events.map((e) => e.id).sort(),
    ["evt-mid-committed", "evt-reborn"],
    "lower-cursor evt-reborn (seq 10) must not be suppressed by pre-reset tombstone (seq 501)",
  );

  // batchMutations + applyConfirmedServerChanges emits exactly 1 notification for multi-row split + deletes.
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });
  const gen = store.getSyncGeneration();
  store.batchMutations(() => {
    const h = store.applyOptimisticEventUpsert(
      makeEvent("evt-reborn", "acc-1", "cal-1", { title: "Optimistic Split", changeSeq: "16" }),
    );
    h.commit(makeEvent("evt-reborn", "acc-1", "cal-1", { title: "Confirmed Split", changeSeq: "20" }));
    store.applyConfirmedServerChanges({
      expectedGeneration: gen,
      upsertEvents: [
        makeEvent("evt-split-2", "acc-1", "cal-1", { changeSeq: "21" }),
        makeEvent("evt-split-3", "acc-1", "cal-1", { changeSeq: "22" }),
      ],
      deletedEventIds: ["evt-mid-committed"],
      deletedChangeSeq: "22",
    });
  });
  unsub();

  assert.equal(notifications, 1, "batched multi-event mutation must notify subscribers once");
  assert.deepEqual(
    store.getSnapshot().events.map((e) => e.id).sort(),
    ["evt-reborn", "evt-split-2", "evt-split-3"],
  );

  // Delayed deletion at seq 19 must NOT erase evt-reborn already confirmed at seq 20.
  store.applyConfirmedServerChanges({
    expectedGeneration: store.getSyncGeneration(),
    expectedResetEpoch: store.getResetEpoch(),
    deletedEventIds: ["evt-reborn"],
    deletedChangeSeq: "19",
  });
  const staleOptDelete = store.applyOptimisticEventDelete("evt-reborn");
  staleOptDelete.commit("19");
  assert.equal(
    store.getSnapshot().events.some((e) => e.id === "evt-reborn"),
    true,
    "older deletion sequence must not erase a newer confirmed event",
  );

  // Delayed confirmed changes captured at pre-reset resetEpoch are ignored after a cursor reset.
  const preResetEpoch = store.getResetEpoch();
  store.applyBootstrapResponse(
    {
      accounts: [makeAccount("acc-1", { changeSeq: "5" })],
      calendars: [makeCalendar("cal-1", "acc-1", { changeSeq: "5" })],
      events: [],
      cursor: "5",
      serverTimeIso: "2026-12-18T12:10:00Z",
    },
    { allowCursorReset: true },
  );
  store.applyConfirmedServerChanges({
    expectedGeneration: store.getSyncGeneration(),
    expectedResetEpoch: preResetEpoch,
    upsertEvents: [makeEvent("evt-leaked-pre-reset", "acc-1", "cal-1", { changeSeq: "4" })],
  });
  assert.equal(
    store.getSnapshot().events.length,
    0,
    "delayed pre-reset applyConfirmedServerChanges must be rejected after resetEpoch advances",
  );
});

test("resetRequired delta after local PGlite reset replaces cached higher cursor with fresh cursor 0 snapshot", async () => {
  const store = createCalendarCacheStore({
    persistence: null,
    fetcher: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/deltas")) {
        const payload: DeltasResponse = {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "0",
          resetRequired: true,
          serverTimeIso: "2026-12-18T19:00:00Z",
        };
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      const freshBootstrap: BootstrapResponse = {
        accounts: [],
        calendars: [],
        events: [],
        cursor: "0",
        serverTimeIso: "2026-12-18T19:00:01Z",
      };
      return new Response(JSON.stringify(freshBootstrap), { status: 200 });
    },
  });

  store.applyBootstrapResponse({
    accounts: [makeAccount("acc-old")],
    calendars: [makeCalendar("cal-old", "acc-old")],
    events: [makeEvent("evt-old", "acc-old", "cal-old", { changeSeq: "500" })],
    cursor: "500",
    serverTimeIso: "2026-12-11T10:00:00Z",
  });
  assert.equal(store.getSnapshot().accounts.length, 1);
  assert.equal(store.getSnapshot().cursor, "500");

  await store.pullDeltas();
  assert.equal(store.getSnapshot().cursor, "0");
  assert.equal(store.getSnapshot().accounts.length, 0);
  assert.equal(store.getSnapshot().events.length, 0);
});


