import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type {
  AccountRecord,
  CalendarEventRecord,
  SubCalendarRecord,
} from "../src/types/calendar";
import { mergeCrossAccountEvents } from "../src/client/accounts/mergeEvents";
import {
  createPreMeetingHudTracker,
  evaluatePreMeetingHud,
  filterInvitedMergedEvents,
  resolveMenuBarSnapshot,
} from "../src/client/agenda/meetingAgenda";
import { compareChangeSeq } from "../src/client/cache/seq";
import {
  buildDateRange,
  computeTimedEventLayout,
  computeTimedEventGrabContext,
  resolveTimedEventDrop,
} from "../src/client/layout";
import { parseQuickEvent } from "../src/client/nlp";
import { copySlotsText, formatSlots } from "../src/client/slots/formatSlots";
import {
  createSyncKeyValueStorageAdapter,
  loadVideoCallPreferences,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
} from "../src/client/video";
import { resolveActiveParticipation } from "../src/client/workspace/participations";
import { createClientIdempotencyKey } from "../src/client/workspace/workspaceHelpers";
import {
  deleteGoogleEvent,
  insertGoogleEvent,
  patchGoogleEvent,
} from "../src/server/google/calendar-write-api";
import { buildSplitRecurrenceRules } from "../src/server/writeback/recurrence";
import { ALL_VARIANT_SPECS, getVariantSpec } from "../electron/theme-catalog";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PORTABLE_CORE_ENTRY_MODULES = [
  "src/types/calendar.ts",
  "src/client/cache/seq.ts",
  "src/client/accounts/visibility.ts",
  "src/client/accounts/mergeEvents.ts",
  "src/client/agenda/meetingAgenda.ts",
  "src/client/workspace/participations.ts",
  "src/client/workspace/workspaceHelpers.ts",
  "src/client/layout/index.ts",
  "src/client/nlp/index.ts",
  "src/client/slots/timezones.ts",
  "src/client/slots/formatSlots.ts",
  "src/client/video/index.ts",
  "src/client/keyboard/dates.ts",
  "src/client/keyboard/events.ts",
  "src/client/keyboard/search.ts",
  "src/client/keyboard/commands.ts",
  "src/client/keyboard/shortcuts.ts",
  "src/client/keyboard/dispatcher.ts",
  "src/client/theme/variants.ts",
  "electron/theme-catalog.ts",
  "src/server/google/conference.ts",
  "src/server/google/timezone.ts",
  "src/server/google/calendar-api.ts",
  "src/server/google/calendar-write-api.ts",
  "src/server/writeback/recurrence.ts",
] as const;

const MINIMAL_WINTERCG_SHIM_FILENAME = path.join(REPO_ROOT, "__portable_wintercg_shim__.d.ts");
const MINIMAL_WINTERCG_SHIM_SOURCE = `
declare class URLSearchParams {
  constructor(init?: string | Record<string, string> | string[][]);
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string): boolean;
  set(name: string, value: string): void;
  sort(): void;
  toString(): string;
}

declare class URL {
  constructor(url: string | URL, base?: string | URL);
  hash: string;
  host: string;
  hostname: string;
  href: string;
  readonly origin: string;
  password: string;
  pathname: string;
  port: string;
  protocol: string;
  search: string;
  readonly searchParams: URLSearchParams;
  username: string;
  toString(): string;
  toJSON(): string;
}

declare interface RequestInit {
  method?: string;
  headers?: Record<string, string> | [string, string][];
  body?: string | null;
  credentials?: "omit" | "same-origin" | "include";
}

declare interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

declare function fetch(input: string | URL, init?: RequestInit): Promise<Response>;
`;

test("shared portable core compiles with zero diagnostics under strict lib:es2022 (no-dom, types:[]) without pulling DOM, Node, IDB, DB, or TSX modules", () => {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2022.d.ts"],
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: REPO_ROOT,
    paths: {
      "@/*": ["./src/*"],
    },
  };

  const baseHost = ts.createCompilerHost(options, true);
  const virtualShimSourceFile = ts.createSourceFile(
    MINIMAL_WINTERCG_SHIM_FILENAME,
    MINIMAL_WINTERCG_SHIM_SOURCE,
    ts.ScriptTarget.ES2022,
    true,
  );

  const customHost: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      if (path.resolve(fileName) === MINIMAL_WINTERCG_SHIM_FILENAME) {
        return true;
      }
      return baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      if (path.resolve(fileName) === MINIMAL_WINTERCG_SHIM_FILENAME) {
        return MINIMAL_WINTERCG_SHIM_SOURCE;
      }
      return baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (path.resolve(fileName) === MINIMAL_WINTERCG_SHIM_FILENAME) {
        return virtualShimSourceFile;
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };

  const rootNames = [
    MINIMAL_WINTERCG_SHIM_FILENAME,
    ...PORTABLE_CORE_ENTRY_MODULES.map((rel) => path.join(REPO_ROOT, rel)),
  ];

  const program = ts.createProgram(rootNames, options, customHost);
  const diagnostics = ts.getPreEmitDiagnostics(program);

  if (diagnostics.length > 0) {
    const formatted = diagnostics
      .map((d) => {
        const rel = d.file ? path.relative(REPO_ROOT, d.file.fileName) : "global";
        const line =
          d.file && d.start !== undefined
            ? d.file.getLineAndCharacterOfPosition(d.start).line + 1
            : 0;
        return `${rel}:${line} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
      })
      .join("\n");
    assert.fail(`Portable core no-dom compilation failed:\n${formatted}`);
  }

  const resolvedFiles = program.getSourceFiles().map((sf) => sf.fileName);
  const forbiddenPatterns: Array<{ label: string; pattern: RegExp }> = [
    { label: "DOM ambient library", pattern: /lib\.dom(?:\.iterable)?\.d\.ts$/i },
    { label: "@types/node ambient declarations", pattern: /node_modules\/@types\/node\//i },
    { label: "IndexedDB (idb)", pattern: /node_modules\/idb\/|src\/client\/cache\/idbCache\.ts$/i },
    { label: "PostgreSQL / PGlite server DB", pattern: /node_modules\/(?:pg|@electric-sql\/pglite)\/|src\/server\/db\//i },
    { label: "Server OAuth / Vault Node crypto", pattern: /src\/server\/(?:google\/oauth|vault)\//i },
    { label: "React DOM .tsx components", pattern: /\.tsx$/i },
  ];

  for (const filePath of resolvedFiles) {
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.pattern.test(filePath),
        false,
        `Forbidden ${rule.label} pulled into portable core graph: ${path.relative(REPO_ROOT, filePath)}`,
      );
    }
  }
});

test("shared portable core executes end-to-end with browser DOM globals absent", async () => {
  const globalRecord = globalThis as Record<string, unknown>;
  const browserKeys = ["window", "document", "navigator", "localStorage", "indexedDB"] as const;
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

  for (const key of browserKeys) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Reflect.deleteProperty(globalRecord, key);
  }

  try {
    assert.equal(typeof globalRecord.window, "undefined");
    assert.equal(typeof globalRecord.document, "undefined");
    assert.equal(typeof globalRecord.navigator, "undefined");

    assert.equal(compareChangeSeq("9", "10"), -1);
    assert.equal(ALL_VARIANT_SPECS.length, 12);
    assert.equal(getVariantSpec("remix").id, "remix");

    const account: AccountRecord = {
      id: "acc-1",
      provider: "google",
      email: "owner@example.com",
      displayName: "Owner",
      shortLabel: "OWN",
      colorHex: "#2563EB",
      enabled: true,
      lastSyncedAt: "2026-12-24T16:00:00.000Z",
      syncError: null,
      changeSeq: "1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-12-24T16:00:00.000Z",
    };
    const calendar: SubCalendarRecord = {
      id: "cal-1",
      accountId: "acc-1",
      googleCalendarId: "owner@example.com",
      summary: "Primary",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "America/Los_Angeles",
      changeSeq: "1",
      updatedAt: "2026-12-24T16:00:00.000Z",
    };
    const event: CalendarEventRecord = {
      id: "ev-1",
      accountId: "acc-1",
      subCalendarId: "cal-1",
      googleEventId: "g-1",
      iCalUid: "uid-1@example.com",
      status: "confirmed",
      title: "Architecture Sync",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: "https://meet.google.com/abc-defg-hij",
      startIso: "2026-12-24T18:00:30.000Z",
      endIso: "2026-12-24T18:30:00.000Z",
      isAllDay: false,
      timeZone: "America/Los_Angeles",
      organizerEmail: "owner@example.com",
      selfResponseStatus: "accepted",
      attendees: [
        { email: "owner@example.com", self: true, organizer: true, responseStatus: "accepted" },
      ],
      recurringEventId: null,
      etag: "etag-1",
      deletedAt: null,
      changeSeq: "2",
      updatedAt: "2026-12-24T16:00:00.000Z",
    };

    const merged = mergeCrossAccountEvents({
      accounts: [account],
      calendars: [calendar],
      events: [event],
    });
    assert.equal(merged.length, 1);
    assert.equal(resolveActiveParticipation(merged[0], null)?.accountId, "acc-1");

    const range = buildDateRange({
      mode: "week",
      anchorDate: "2026-12-24",
      timeZone: "America/Los_Angeles",
    });
    assert.equal(range.days.length, 7);
    const dayCol = range.days.find((d) => d.dateKey === "2026-12-24")!;
    const layout = computeTimedEventLayout(merged, dayCol, 0, { timeZone: "America/Los_Angeles" });
    assert.equal(layout.length, 1);

    const grab = computeTimedEventGrabContext({
      event: merged[0],
      grabDateKey: "2026-12-24",
      grabPointerMinute: 605,
      timeZone: "America/Los_Angeles",
    });
    assert.ok(grab);
    const dropped = resolveTimedEventDrop({
      grab: grab!,
      hoverDateKey: "2026-12-24",
      hoverPointerMinute: 635,
      slotStepMinutes: 15,
      timeZone: "America/Los_Angeles",
    });
    assert.equal(dropped.changed, true);

    const draft = parseQuickEvent({
      input: "Design review tomorrow 2pm 45m +meet",
      now: new Date("2026-12-24T18:00:00.000Z"),
      timeZone: "America/Los_Angeles",
    });
    assert.equal(draft.title, "Design review");
    assert.equal(draft.durationMinutes, 45);
    assert.deepEqual(draft.inlineVideoCall, { mode: "google_meet" });

    const slotsText = formatSlots(
      [{ startIso: "2026-12-24T19:00:00.000Z", endIso: "2026-12-24T20:00:00.000Z" }],
      { timeZones: ["America/Los_Angeles"] },
    );
    assert.match(slotsText, /11:00am/);

    // Verify boolean-returning native clipboard adapter (Expo Clipboard.setStringAsync semantics).
    let copiedPayload = "";
    const okCopy = await copySlotsText(slotsText, async (v) => {
      copiedPayload = v;
      return true;
    });
    assert.deepEqual(okCopy, { ok: true, attempted: true });
    assert.equal(copiedPayload, slotsText);

    const failedCopy = await copySlotsText(slotsText, async () => false);
    assert.deepEqual(failedCopy, { ok: false, attempted: true });

    // Verify synchronous KV adapter (expo-sqlite/kv-store semantics).
    const kvBacking = new Map<string, string>();
    const syncAdapter = createSyncKeyValueStorageAdapter({
      getItemSync: (k) => kvBacking.get(k) ?? null,
      setItemSync: (k, v) => {
        kvBacking.set(k, v);
      },
    });
    const basePrefs = loadVideoCallPreferences(syncAdapter);
    const upserted = upsertVideoCallPreset(basePrefs, {
      url: "https://meet.google.com/abc-defg-hij",
      label: "Team Room",
      makePreferred: true,
    });
    assert.equal(upserted.ok, true);
    if (upserted.ok) {
      saveVideoCallPreferences(upserted.prefs, syncAdapter);
    }
    const reloadedPrefs = loadVideoCallPreferences(syncAdapter);
    assert.equal(reloadedPrefs.presets.length, 1);

    // Verify agenda & pre-meeting HUD helpers.
    const nowMs = Date.parse("2026-12-24T18:00:00.000Z");
    const invited = filterInvitedMergedEvents(merged, ["owner@example.com"]);
    assert.equal(invited.length, 1);
    const agendaSnap = resolveMenuBarSnapshot(invited, nowMs, {
      timeZone: "America/Los_Angeles",
      ownEmails: ["owner@example.com"],
    });
    assert.equal(agendaSnap.nextEvent?.title, "Architecture Sync");
    const hudCandidate = evaluatePreMeetingHud(invited, createPreMeetingHudTracker(), nowMs, {
      timeZone: "America/Los_Angeles",
      ownEmails: ["owner@example.com"],
    });
    assert.equal(hudCandidate?.secondsUntilStart, 30);

    // Verify pure Google Calendar v3 write REST transport with injected fetchFn.
    const calls: Array<{ url: string; method: string; headers: unknown }> = [];
    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url: urlStr, method, headers: init?.headers });
      if (method === "DELETE") {
        return new Response(null, { status: 410 });
      }
      return new Response(JSON.stringify({ id: "g-written", summary: "Written" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const inserted = await insertGoogleEvent(
      "tok-1",
      "owner@example.com",
      { summary: "Written" },
      { conferenceDataVersion: 1, fetchFn: fakeFetch },
    );
    assert.equal(inserted.id, "g-written");
    assert.match(calls[0].url, /conferenceDataVersion=1/);

    await patchGoogleEvent(
      "tok-1",
      "owner@example.com",
      "g-written",
      { summary: "Patched" },
      { ifMatch: '"etag-9"', fetchFn: fakeFetch },
    );
    const delStatus = await deleteGoogleEvent("tok-1", "owner@example.com", "g-written", {
      fetchFn: fakeFetch,
    });
    assert.equal(delStatus, "already_deleted");

    const split = buildSplitRecurrenceRules({
      masterRecurrence: ["RRULE:FREQ=WEEKLY;COUNT=5"],
      originalStart: { dateTime: "2026-12-24T18:00:00.000Z" },
      priorOccurrenceCount: 2,
    });
    assert.equal(split.splitRecurrence[0], "RRULE:FREQ=WEEKLY;COUNT=3");
    assert.ok(createClientIdempotencyKey().length >= 8);
  } finally {
    for (const [key, desc] of savedDescriptors.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        Reflect.deleteProperty(globalRecord, key);
      }
    }
  }
});
