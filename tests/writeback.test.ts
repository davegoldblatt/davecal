import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as eventsPost } from "../src/app/api/events/route";
import {
  DELETE as eventDelete,
  PATCH as eventPatch,
} from "../src/app/api/events/[id]/route";
import { POST as eventRsvpPost } from "../src/app/api/events/[id]/rsvp/route";
import { GET as deltasGet } from "../src/app/api/deltas/route";
import { signSessionToken } from "../src/server/auth/token";
import { acquireGlobalSeqLock, createDbClient, type DbClient } from "../src/server/db/client";
import type { GoogleEventItem } from "../src/server/google/calendar-api";
import {
  clearCachedGoogleAccessToken,
  upsertConnectedGoogleAccount,
} from "../src/server/google/oauth";
import { syncAccount, upsertNormalizedGoogleEvent } from "../src/server/sync/engine";
import { generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";

interface SimulatedGoogleEvent extends GoogleEventItem {
  originalStartTime?: { date?: string; dateTime?: string; timeZone?: string };
  recurrence?: string[];
  visibility?: string;
  transparency?: string;
  guestsCanInviteOthers?: boolean;
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
  conferenceData?: {
    createRequest?: { requestId: string; conferenceSolutionKey: { type: "hangoutsMeet" } };
    entryPoints?: Array<{ entryPointType?: string; uri?: string; label?: string }>;
  } | null;
}

interface SimulatedCalendarStore {
  calendars: Array<{
    id: string;
    summary: string;
    primary?: boolean;
    accessRole: string;
    timeZone: string;
  }>;
  eventsByCal: Map<string, Map<string, SimulatedGoogleEvent>>;
  instancesByMaster: Map<string, SimulatedGoogleEvent[]>;
  requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }>;
  onInsert?: (
    calId: string,
    body: Partial<SimulatedGoogleEvent>,
    defaultInsert: () => Response,
  ) => Response | Promise<Response>;
  onInstances?: (
    calId: string,
    masterId: string,
    defaultInstances: () => Response,
  ) => Response | Promise<Response>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createGoogleSimulator(): SimulatedCalendarStore {
  return {
    calendars: [],
    eventsByCal: new Map(),
    instancesByMaster: new Map(),
    requests: [],
  };
}

function expandSeriesInstancesForSim(
  master: SimulatedGoogleEvent,
  count = 3,
): SimulatedGoogleEvent[] {
  if (!master.start?.dateTime || !master.end?.dateTime) {
    return [];
  }
  const startMs = Date.parse(master.start.dateTime);
  const endMs = Date.parse(master.end.dateTime);
  const out: SimulatedGoogleEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const occStart = new Date(startMs + i * 7 * 86400_000).toISOString();
    const occEnd = new Date(endMs + i * 7 * 86400_000).toISOString();
    const suffix = occStart.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    out.push({
      ...master,
      id: `${master.id}_${suffix}`,
      recurringEventId: master.id,
      originalStartTime: { dateTime: occStart },
      start: { dateTime: occStart, timeZone: master.start.timeZone },
      end: { dateTime: occEnd, timeZone: master.end.timeZone },
      recurrence: undefined,
    });
  }
  return out;
}

function buildGoogleFetch(store: SimulatedCalendarStore): typeof fetch {
  let seq = 1;
  return async (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawHeaders = new Headers(init?.headers);
    const headerRecord: Record<string, string> = {};
    rawHeaders.forEach((v, k) => {
      headerRecord[k.toLowerCase()] = v;
    });
    const parsedBody =
      typeof init?.body === "string" && init.body.startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;

    store.requests.push({ method, url: urlStr, headers: headerRecord, body: parsedBody });

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      return jsonResponse({ access_token: "test-access-token", expires_in: 3600 });
    }

    if (url.pathname === "/calendar/v3/users/me/calendarList") {
      return jsonResponse({ items: store.calendars });
    }

    const instancesMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)\/instances$/.exec(
      url.pathname,
    );
    if (instancesMatch && method === "GET") {
      const calId = decodeURIComponent(instancesMatch[1]);
      const masterId = decodeURIComponent(instancesMatch[2]);
      const defaultInstances = (): Response => {
        const key = `${calId}::${masterId}`;
        const calMap = store.eventsByCal.get(calId) ?? new Map<string, SimulatedGoogleEvent>();
        let list = store.instancesByMaster.get(key);
        if (!list) {
          const master = calMap.get(masterId);
          if (master?.recurrence?.length) {
            list = expandSeriesInstancesForSim(master, 3);
            for (const inst of list) {
              calMap.set(inst.id, inst);
            }
            store.instancesByMaster.set(key, list);
          } else {
            list = [];
          }
        }
        const timeMax = url.searchParams.get("timeMax");
        const filtered = timeMax
          ? list.filter((item) => {
              const t = item.originalStartTime?.dateTime ?? item.start?.dateTime ?? "";
              return !t || t <= timeMax;
            })
          : list;
        return jsonResponse({ items: filtered.filter((item) => item.status !== "cancelled") });
      };

      if (store.onInstances) {
        return store.onInstances(calId, masterId, defaultInstances);
      }
      return defaultInstances();
    }

    const eventMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (eventMatch) {
      const calId = decodeURIComponent(eventMatch[1]);
      const eventId = decodeURIComponent(eventMatch[2]);
      const calMap = store.eventsByCal.get(calId) ?? new Map<string, SimulatedGoogleEvent>();
      const existing = calMap.get(eventId);

      if (method === "GET") {
        if (!existing) {
          return jsonResponse({ error: { code: 404, message: "Not Found" } }, 404);
        }
        return jsonResponse(existing);
      }

      if (method === "PATCH") {
        if (!existing) {
          return jsonResponse({ error: { code: 404, message: "Not Found" } }, 404);
        }
        const ifMatch = headerRecord["if-match"];
        if (ifMatch && existing.etag && ifMatch !== existing.etag) {
          return jsonResponse(
            { error: { code: 412, message: "Precondition Failed" } },
            412,
          );
        }
        let mergedAttendees = existing.attendees;
        if (parsedBody && Array.isArray(parsedBody.attendees)) {
          const incoming = parsedBody.attendees as NonNullable<SimulatedGoogleEvent["attendees"]>;
          if (parsedBody.attendeesOmitted === true && existing.attendees) {
            const patchByEmail = new Map(
              incoming.map((a) => [(a.email ?? "").toLowerCase(), a]),
            );
            mergedAttendees = existing.attendees.map((orig) => {
              const hit = patchByEmail.get((orig.email ?? "").toLowerCase());
              return hit ? { ...orig, ...hit } : orig;
            });
          } else {
            mergedAttendees = incoming;
          }
        }
        const next: SimulatedGoogleEvent = {
          ...existing,
          ...(parsedBody as Partial<SimulatedGoogleEvent>),
          attendees: mergedAttendees,
          start: parsedBody?.start
            ? { ...(existing.start ?? {}), ...(parsedBody.start as object) }
            : existing.start,
          end: parsedBody?.end
            ? { ...(existing.end ?? {}), ...(parsedBody.end as object) }
            : existing.end,
          etag: `"etag-${++seq}"`,
          updated: new Date().toISOString(),
        };
        if (parsedBody && "conferenceData" in parsedBody && parsedBody.conferenceData === null) {
          delete next.conferenceData;
          delete next.hangoutLink;
        } else if (
          url.searchParams.get("conferenceDataVersion") === "1" &&
          Boolean((parsedBody as Partial<SimulatedGoogleEvent> | null)?.conferenceData?.createRequest)
        ) {
          next.hangoutLink = "https://meet.google.com/abc-defg-hij";
          next.conferenceData = {
            entryPoints: [
              {
                entryPointType: "video",
                uri: "https://meet.google.com/abc-defg-hij",
              },
            ],
          };
        }
        if (next.start?.dateTime && parsedBody?.start && (parsedBody.start as { date?: null }).date === null) {
          delete next.start.date;
        }
        if (next.start?.date && parsedBody?.start && (parsedBody.start as { dateTime?: null }).dateTime === null) {
          delete next.start.dateTime;
        }
        calMap.set(eventId, next);
        return jsonResponse(next);
      }

      if (method === "DELETE") {
        if (!existing) {
          return jsonResponse({ error: { code: 404, message: "Not Found" } }, 404);
        }
        const ifMatch = headerRecord["if-match"];
        if (ifMatch && existing.etag && ifMatch !== existing.etag) {
          return jsonResponse(
            { error: { code: 412, message: "Precondition Failed" } },
            412,
          );
        }
        calMap.delete(eventId);
        // Remove from cached master instances if it was a single occurrence
        if (existing.recurringEventId) {
          const key = `${calId}::${existing.recurringEventId}`;
          const list = store.instancesByMaster.get(key);
          if (list) {
            store.instancesByMaster.set(
              key,
              list.filter((i) => i.id !== eventId),
            );
          }
        }
        return new Response(null, { status: 204 });
      }
    }

    const listOrInsertMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
    if (listOrInsertMatch) {
      const calId = decodeURIComponent(listOrInsertMatch[1]);
      let calMap = store.eventsByCal.get(calId);
      if (!calMap) {
        calMap = new Map();
        store.eventsByCal.set(calId, calMap);
      }

      if (method === "GET") {
        return jsonResponse({
          items: Array.from(calMap.values()),
          nextSyncToken: `sync-tok-${seq}`,
        });
      }

      if (method === "POST") {
        const body = (parsedBody ?? {}) as Partial<SimulatedGoogleEvent>;
        const performDefaultInsert = (): Response => {
          const eventId = body.id || `g-${randomUUID().replace(/-/g, "")}`;
          if (calMap!.has(eventId)) {
            return jsonResponse(
              { error: { code: 409, message: "The requested identifier already exists." } },
              409,
            );
          }
          const wantsMeet =
            url.searchParams.get("conferenceDataVersion") === "1" &&
            Boolean(body.conferenceData?.createRequest);
          const created: SimulatedGoogleEvent = {
            ...body,
            id: eventId,
            iCalUID: `${eventId}@google.com`,
            status: "confirmed",
            etag: `"etag-${++seq}"`,
            updated: new Date().toISOString(),
            ...(wantsMeet
              ? {
                  hangoutLink: "https://meet.google.com/abc-defg-hij",
                  conferenceData: {
                    entryPoints: [
                      {
                        entryPointType: "video",
                        uri: "https://meet.google.com/abc-defg-hij",
                      },
                    ],
                  },
                }
              : {}),
          };
          calMap!.set(eventId, created);
          return jsonResponse(created, 200);
        };

        if (store.onInsert) {
          return store.onInsert(calId, body, performDefaultInsert);
        }
        return performDefaultInsert();
      }
    }

    return jsonResponse({ error: { code: 404, message: `Unhandled URL ${urlStr}` } }, 404);
  };
}

async function seedAccountWithCalendar(
  db: DbClient,
  params: {
    googleSub: string;
    email: string;
    displayName: string;
    googleCalendarId: string;
    accessRole: string;
    primary?: boolean;
    timeZone?: string;
    envelopeKey: string;
  },
) {
  const { account } = await upsertConnectedGoogleAccount(db, {
    googleSub: params.googleSub,
    email: params.email,
    displayName: params.displayName,
    refreshToken: `rt-${params.googleSub}`,
    accessToken: `at-${params.googleSub}`,
    expiresInSeconds: 3600,
    envelopeKey: params.envelopeKey,
  });

  const calId = randomUUID();
  await db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    await tx.query(
      `INSERT INTO calendars (
         id, account_id, google_calendar_id, summary, is_primary, access_role,
         visible, muted, time_zone, change_seq
       )
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE, $7, nextval('global_change_seq'))`,
      [
        calId,
        account.id,
        params.googleCalendarId,
        params.displayName,
        params.primary ?? true,
        params.accessRole,
        params.timeZone ?? "America/Los_Angeles",
      ],
    );
  });

  return { account, subCalendarId: calId, googleCalendarId: params.googleCalendarId };
}

test("API auth gate, create + Meet, replay vs outside edit vs removed guest/Meet, and delayed-reply guard", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  const store = createGoogleSimulator();
  const simFetch = buildGoogleFetch(store);
  globalThis.__davecalDbClientPromise = Promise.resolve(db);
  globalThis.__davecalWritebackFetch = simFetch;

  try {
    const ownerSecret = "test-owner-secret-create";
    const envelopeKey = generateEnvelopeKeyBase64();
    process.env.DAVECAL_OWNER_SECRET = ownerSecret;
    process.env.DAVECAL_ENVELOPE_KEY = envelopeKey;
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "csec";

    const work = await seedAccountWithCalendar(db, {
      googleSub: "sub-work",
      email: "alex@acme.example",
      displayName: "Work",
      googleCalendarId: "alex@acme.example",
      accessRole: "owner",
      envelopeKey,
    });
    const readonlyCalId = randomUUID();
    await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      await tx.query(
        `INSERT INTO calendars (
           id, account_id, google_calendar_id, summary, is_primary, access_role,
           visible, muted, time_zone, change_seq
         )
         VALUES ($1, $2, $3, $4, FALSE, 'reader', TRUE, FALSE, 'UTC', nextval('global_change_seq'))`,
        [readonlyCalId, work.account.id, "holidays@group.v.calendar.google.com", "Holidays"],
      );
    });

    // 1) Auth & origin & read-only enforcement
    const unauthRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "Unauth",
          startIso: "2026-12-17T22:00:00.000Z",
          endIso: "2026-12-17T22:30:00.000Z",
        }),
      }),
    );
    assert.equal(unauthRes.status, 401);

    const { token: sessionToken } = await signSessionToken(ownerSecret);
    const badOriginRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `davecal_session=${sessionToken}`,
          origin: "https://evil.example.com",
        },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "CSRF",
          startIso: "2026-12-17T22:00:00.000Z",
          endIso: "2026-12-17T22:30:00.000Z",
        }),
      }),
    );
    assert.equal(badOriginRes.status, 403);

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${ownerSecret}`,
    };

    const readonlyRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          accountId: work.account.id,
          subCalendarId: readonlyCalId,
          title: "Cannot write here",
          startIso: "2026-12-17T22:00:00.000Z",
          endIso: "2026-12-17T22:30:00.000Z",
        }),
      }),
    );
    assert.equal(readonlyRes.status, 403);

    // 2) Create with Meet + guest, then retry removing last guest and turning Meet off
    let dropCreateOnce = false;
    store.onInsert = (_calId, _body, defaultInsert) => {
      const resp = defaultInsert();
      if (!dropCreateOnce) {
        dropCreateOnce = true;
        return jsonResponse({ error: { code: 500, message: "Lost reply" } }, 500);
      }
      return resp;
    };

    const lostGuestCreateRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-guest-meet" },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "Lunch",
          startIso: "2026-12-18T20:00:00.000Z",
          endIso: "2026-12-18T21:00:00.000Z",
          timeZone: "America/Los_Angeles",
          attendeeEmails: ["avery@example.com"],
          createMeetLink: true,
        }),
      }),
    );
    assert.equal(lostGuestCreateRes.status, 502);
    store.onInsert = undefined;

    const retryRemovedGuestAndMeet = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-guest-meet" },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "Team lunch",
          startIso: "2026-12-18T20:15:00.000Z",
          endIso: "2026-12-18T21:15:00.000Z",
          timeZone: "America/Los_Angeles",
          attendeeEmails: [],
          createMeetLink: false,
        }),
      }),
    );
    assert.equal(retryRemovedGuestAndMeet.status, 200);
    const retryRemovedBody = (await retryRemovedGuestAndMeet.json()) as {
      event: {
        title: string;
        startIso: string;
        endIso: string;
        attendees: unknown[];
        conferenceUrl: string | null;
      };
      replayed: boolean;
    };
    assert.equal(retryRemovedBody.replayed, true);
    assert.equal(retryRemovedBody.event.title, "Team lunch");
    assert.equal(retryRemovedBody.event.startIso, "2026-12-18T20:15:00.000Z");
    assert.equal(retryRemovedBody.event.endIso, "2026-12-18T21:15:00.000Z");
    assert.deepEqual(retryRemovedBody.event.attendees, []);
    assert.equal(retryRemovedBody.event.conferenceUrl, null);

    // 3) Unchanged replay after an external Google edit must preserve Google's external edit
    let dropForExternalEdit = false;
    store.onInsert = (_calId, _body, defaultInsert) => {
      const resp = defaultInsert();
      if (!dropForExternalEdit) {
        dropForExternalEdit = true;
        return jsonResponse({ error: { code: 500, message: "Lost reply" } }, 500);
      }
      return resp;
    };
    const origReq = {
      accountId: work.account.id,
      title: "Original Draft",
      startIso: "2026-12-19T18:00:00.000Z",
      endIso: "2026-12-19T19:00:00.000Z",
      timeZone: "America/Los_Angeles",
      attendeeEmails: [],
      createMeetLink: false,
    };
    const lostOrigRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-ext-edit" },
        body: JSON.stringify(origReq),
      }),
    );
    assert.equal(lostOrigRes.status, 502);
    store.onInsert = undefined;

    // External collaborator renames the event directly on Google Calendar
    const calMap = store.eventsByCal.get(work.googleCalendarId)!;
    const createdDirectly = Array.from(calMap.values()).find((e) => e.summary === "Original Draft")!;
    createdDirectly.summary = "Externally Renamed on Google";
    createdDirectly.etag = '"etag-ext-99"';

    // Exact unchanged replay returns "Externally Renamed on Google" without overwriting.
    const unchangedReplayRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-ext-edit" },
        body: JSON.stringify(origReq),
      }),
    );
    assert.equal(unchangedReplayRes.status, 200);
    const unchangedBody = (await unchangedReplayRes.json()) as {
      event: { title: string };
    };
    assert.equal(unchangedBody.event.title, "Externally Renamed on Google");

    // 4) Delayed response concurrency guard: first create stalls after Google insert,
    // second retry edits to "Second Title" and commits Postgres first; delayed response must not revert Postgres to "First Title"
    let releaseFirstInsertResponse!: () => void;
    const firstInsertGate = new Promise<void>((resolve) => {
      releaseFirstInsertResponse = resolve;
    });
    let stalledFirst = false;
    store.onInsert = async (_calId, _body, defaultInsert) => {
      const resp = defaultInsert();
      if (!stalledFirst) {
        stalledFirst = true;
        await firstInsertGate;
      }
      return resp;
    };

    const req1Promise = eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-race" },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "First Title",
          startIso: "2026-12-21T18:00:00.000Z",
          endIso: "2026-12-21T19:00:00.000Z",
          timeZone: "America/Los_Angeles",
        }),
      }),
    );

    // Wait until Google received the first insert
    while (!stalledFirst) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const req2Res = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "idem-race" },
        body: JSON.stringify({
          accountId: work.account.id,
          title: "Second Title",
          startIso: "2026-12-21T18:00:00.000Z",
          endIso: "2026-12-21T19:00:00.000Z",
          timeZone: "America/Los_Angeles",
        }),
      }),
    );
    assert.equal(req2Res.status, 200);
    const req2Body = (await req2Res.json()) as { event: { id: string; title: string; changeSeq: string } };
    assert.equal(req2Body.event.title, "Second Title");

    releaseFirstInsertResponse();
    const req1Res = await req1Promise;
    assert.equal(req1Res.status, 201);
    store.onInsert = undefined;

    const dbRowAfterRace = await db.query<{ title: string }>(
      `SELECT title FROM events WHERE id = $1`,
      [req2Body.event.id],
    );
    assert.equal(dbRowAfterRace.rows[0]?.title, "Second Title");

    // 5) All-day creation maps YYYY-MM-DD cleanly
    const allDayRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          accountId: work.account.id,
          title: "Offsite",
          startIso: "2026-12-20T00:00:00.000Z",
          endIso: "2026-12-23T00:00:00.000Z",
          isAllDay: true,
          timeZone: "America/Los_Angeles",
        }),
      }),
    );
    assert.equal(allDayRes.status, 201);
    const allDayBody = (await allDayRes.json()) as {
      event: { startIso: string; endIso: string; isAllDay: boolean };
    };
    assert.equal(allDayBody.event.isAllDay, true);
    assert.equal(allDayBody.event.startIso, "2026-12-20");
    assert.equal(allDayBody.event.endIso, "2026-12-23");
  } finally {
    delete globalThis.__davecalWritebackFetch;
    delete globalThis.__davecalDbClientPromise;
    await db.close();
    process.env = prevEnv;
  }
});

test("multi-account RSVP answers strictly one participant and rejects non-attendees", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  const store = createGoogleSimulator();
  const simFetch = buildGoogleFetch(store);
  globalThis.__davecalDbClientPromise = Promise.resolve(db);
  globalThis.__davecalWritebackFetch = simFetch;

  try {
    const ownerSecret = "test-owner-secret-rsvp";
    const envelopeKey = generateEnvelopeKeyBase64();
    process.env.DAVECAL_OWNER_SECRET = ownerSecret;
    process.env.DAVECAL_ENVELOPE_KEY = envelopeKey;
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "csec";

    const personal = await seedAccountWithCalendar(db, {
      googleSub: "sub-personal-rsvp",
      email: "personal@gmail.com",
      displayName: "Personal",
      googleCalendarId: "personal@gmail.com",
      accessRole: "owner",
      envelopeKey,
    });
    const work = await seedAccountWithCalendar(db, {
      googleSub: "sub-work-rsvp",
      email: "alex@acme.example",
      displayName: "Work",
      googleCalendarId: "alex@acme.example",
      accessRole: "owner",
      envelopeKey,
    });

    clearCachedGoogleAccessToken(personal.account.id);
    clearCachedGoogleAccessToken(work.account.id);

    const sharedICalUid = "standup-shared-ical@google.com";
    const personalOcc1: SimulatedGoogleEvent = {
      id: "series_p_20261217",
      iCalUID: sharedICalUid,
      recurringEventId: "series_p",
      status: "confirmed",
      summary: "Weekly Standup",
      start: { dateTime: "2026-12-17T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-17T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"p-etag-1"',
      attendees: [
        { email: "manager@acme.example", organizer: true, responseStatus: "accepted" },
        { email: "personal@gmail.com", self: true, responseStatus: "needsAction" },
      ],
    };
    const workOcc1: SimulatedGoogleEvent = {
      id: "series_w_20261217",
      iCalUID: sharedICalUid,
      recurringEventId: "series_w",
      status: "confirmed",
      summary: "Weekly Standup",
      start: { dateTime: "2026-12-17T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-17T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"w-etag-1"',
      attendees: [
        { email: "manager@acme.example", organizer: true, responseStatus: "accepted" },
        // Shared-calendar scenario: distinct `self: true` calendar participant AND matching `accountEmail` guest
        { email: "team-shared@acme.example", self: true, responseStatus: "needsAction" },
        { email: "alex@acme.example", responseStatus: "needsAction" },
      ],
    };
    const workOcc2: SimulatedGoogleEvent = {
      id: "series_w_20261224",
      iCalUID: sharedICalUid,
      recurringEventId: "series_w",
      status: "confirmed",
      summary: "Weekly Standup",
      start: { dateTime: "2026-12-24T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-24T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"w-etag-2"',
      attendees: [
        { email: "manager@acme.example", organizer: true, responseStatus: "accepted" },
        { email: "alex@acme.example", self: true, responseStatus: "needsAction" },
      ],
    };
    const nonAttendeeEvent: SimulatedGoogleEvent = {
      id: "non_attendee_evt",
      iCalUID: "non-attendee@google.com",
      status: "confirmed",
      summary: "Read-only Observer Copy",
      start: { dateTime: "2026-12-19T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-19T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"na-etag-1"',
      attendees: [
        { email: "someone-else@acme.example", responseStatus: "accepted" },
      ],
    };

    store.eventsByCal.set(personal.googleCalendarId, new Map([[personalOcc1.id, personalOcc1]]));
    store.eventsByCal.set(
      work.googleCalendarId,
      new Map([
        [workOcc1.id, workOcc1],
        [workOcc2.id, workOcc2],
        [nonAttendeeEvent.id, nonAttendeeEvent],
      ]),
    );

    const seeded = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const p1 = await upsertNormalizedGoogleEvent(tx, {
        accountId: personal.account.id,
        accountEmail: personal.account.email,
        subCalendarId: personal.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: personalOcc1,
      });
      const w1 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: workOcc1,
      });
      const w2 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: workOcc2,
      });
      const na = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: nonAttendeeEvent,
      });
      return { p1, w1, w2, na };
    });

    // Account mismatch guard
    const mismatchRes = await eventRsvpPost(
      new NextRequest(`http://localhost:3141/api/events/${seeded.w1.id}/rsvp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerSecret}`,
        },
        body: JSON.stringify({
          accountId: personal.account.id,
          responseStatus: "accepted",
        }),
      }),
      { params: Promise.resolve({ id: seeded.w1.id }) },
    );
    assert.equal(mismatchRes.status, 400);

    // Non-attendee guard: must not add the account as a new guest
    const nonAttendeeRes = await eventRsvpPost(
      new NextRequest(`http://localhost:3141/api/events/${seeded.na.id}/rsvp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerSecret}`,
        },
        body: JSON.stringify({
          accountId: work.account.id,
          responseStatus: "accepted",
        }),
      }),
      { params: Promise.resolve({ id: seeded.na.id }) },
    );
    assert.equal(nonAttendeeRes.status, 400);
    assert.equal(
      store.eventsByCal.get(work.googleCalendarId)!.get(nonAttendeeEvent.id)!.attendees?.length,
      1,
    );

    const preCursorRes = await deltasGet(
      new NextRequest("http://localhost:3141/api/deltas?since=0", {
        headers: { authorization: `Bearer ${ownerSecret}` },
      }),
    );
    const c0 = ((await preCursorRes.json()) as { cursor: string }).cursor;

    const rsvpRes = await eventRsvpPost(
      new NextRequest(`http://localhost:3141/api/events/${seeded.w1.id}/rsvp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerSecret}`,
        },
        body: JSON.stringify({
          accountId: work.account.id,
          responseStatus: "accepted",
        }),
      }),
      { params: Promise.resolve({ id: seeded.w1.id }) },
    );
    assert.equal(rsvpRes.status, 200);

    // Verify only the `self: true` entry changed on Google; the second email entry stayed `needsAction`.
    const googleAttendees = store.eventsByCal.get(work.googleCalendarId)!.get(workOcc1.id)!.attendees!;
    assert.equal(
      googleAttendees.find((a) => a.email === "team-shared@acme.example")?.responseStatus,
      "accepted",
    );
    assert.equal(
      googleAttendees.find((a) => a.email === "alex@acme.example")?.responseStatus,
      "needsAction",
    );

    const deltaRes = await deltasGet(
      new NextRequest(`http://localhost:3141/api/deltas?since=${c0}`, {
        headers: { authorization: `Bearer ${ownerSecret}` },
      }),
    );
    const deltas = (await deltaRes.json()) as {
      events: Array<{ id: string; selfResponseStatus: string }>;
    };
    assert.deepEqual(
      deltas.events.map((e) => ({ id: e.id, status: e.selfResponseStatus })),
      [{ id: seeded.w1.id, status: "accepted" }],
    );

    const checkRows = await db.query<{ id: string; self_response_status: string }>(
      `SELECT id, self_response_status FROM events WHERE id IN ($1, $2, $3)`,
      [seeded.w1.id, seeded.p1.id, seeded.w2.id],
    );
    const statusById = new Map(checkRows.rows.map((r) => [r.id, r.self_response_status]));
    assert.equal(statusById.get(seeded.w1.id), "accepted");
    assert.equal(statusById.get(seeded.p1.id), "needsAction");
    assert.equal(statusById.get(seeded.w2.id), "needsAction");
  } finally {
    delete globalThis.__davecalWritebackFetch;
    delete globalThis.__davecalDbClientPromise;
    await db.close();
    process.env = prevEnv;
  }
});

test("429 instance lookup protection, privacy + EXDATE + moved-occurrence split rules, stale occurrence ETag, and recovery", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  const store = createGoogleSimulator();
  const simFetch = buildGoogleFetch(store);
  globalThis.__davecalDbClientPromise = Promise.resolve(db);
  globalThis.__davecalWritebackFetch = simFetch;

  try {
    const ownerSecret = "test-owner-secret-split";
    const envelopeKey = generateEnvelopeKeyBase64();
    process.env.DAVECAL_OWNER_SECRET = ownerSecret;
    process.env.DAVECAL_ENVELOPE_KEY = envelopeKey;
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "csec";

    const work = await seedAccountWithCalendar(db, {
      googleSub: "sub-split",
      email: "alex@acme.example",
      displayName: "Work",
      googleCalendarId: "alex@acme.example",
      accessRole: "owner",
      envelopeKey,
    });
    clearCachedGoogleAccessToken(work.account.id);

    const master: SimulatedGoogleEvent = {
      id: "weekly_master",
      iCalUID: "weekly-master@google.com",
      status: "confirmed",
      summary: "Weekly Sync",
      visibility: "private",
      transparency: "opaque",
      guestsCanInviteOthers: false,
      hangoutLink: "https://meet.google.com/abc-defg-hij",
      start: { dateTime: "2026-12-10T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-10T18:30:00Z", timeZone: "America/Los_Angeles" },
      recurrence: [
        "RRULE:FREQ=WEEKLY;COUNT=5",
        "EXDATE:20261203T180000Z,20261231T180000Z",
      ],
      etag: '"master-etag-1"',
    };
    // occ1 originalStart is Dec 10, moved after Dec 17 cutoff to Dec 18 -> must survive split.
    const occ1: SimulatedGoogleEvent = {
      id: "weekly_master_20261210T180000Z",
      iCalUID: "weekly-master@google.com",
      recurringEventId: "weekly_master",
      originalStartTime: { dateTime: "2026-12-10T18:00:00Z" },
      status: "confirmed",
      summary: "Weekly Sync",
      start: { dateTime: "2026-12-18T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-18T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"occ1-etag"',
    };
    const occ2: SimulatedGoogleEvent = {
      id: "weekly_master_20261217T180000Z",
      iCalUID: "weekly-master@google.com",
      recurringEventId: "weekly_master",
      originalStartTime: { dateTime: "2026-12-17T18:00:00Z" },
      status: "confirmed",
      summary: "Weekly Sync",
      start: { dateTime: "2026-12-17T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-17T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"occ2-etag"',
    };
    // occ3 originalStart is Dec 24, moved before Dec 17 cutoff to Dec 15 -> must be tombstoned on Dec 17 split.
    const occ3: SimulatedGoogleEvent = {
      id: "weekly_master_20261224T180000Z",
      iCalUID: "weekly-master@google.com",
      recurringEventId: "weekly_master",
      originalStartTime: { dateTime: "2026-12-24T18:00:00Z" },
      status: "confirmed",
      summary: "Weekly Sync",
      start: { dateTime: "2026-12-15T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-15T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"occ3-etag"',
    };

    store.eventsByCal.set(
      work.googleCalendarId,
      new Map([
        [master.id, master],
        [occ1.id, occ1],
        [occ2.id, occ2],
        [occ3.id, occ3],
      ]),
    );
    store.instancesByMaster.set(`${work.googleCalendarId}::${master.id}`, [occ1, occ2, occ3]);

    const rows = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const r1 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: occ1,
      });
      const r2 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: occ2,
      });
      const r3 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: occ3,
      });
      return { r1, r2, r3 };
    });

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${ownerSecret}`,
    };

    // 1) Stale occurrence version: Google moved occ2 to "occ2-etag-v2" while client sends "occ2-etag"
    occ2.etag = '"occ2-etag-v2"';
    const staleFollowingRes = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${rows.r2.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "if-match": '"occ2-etag"' },
        body: JSON.stringify({
          title: "Should Conflict",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: rows.r2.id }) },
    );
    assert.equal(staleFollowingRes.status, 409);
    // Master must remain untouched
    assert.deepEqual(
      store.eventsByCal.get(work.googleCalendarId)!.get(master.id)!.recurrence,
      ["RRULE:FREQ=WEEKLY;COUNT=5", "EXDATE:20261203T180000Z,20261231T180000Z"],
    );

    // Sync local occ2 back to current etag for the next step
    occ2.etag = '"occ2-etag"';
    await db.query(`UPDATE events SET etag = $1 WHERE id = $2`, ['"occ2-etag"', rows.r2.id]);

    // 2) Split-series partial failure 
    // Google accepts the split series edit, then occurrence lookup (/instances for new series) returns 429.
    // Must fail cleanly (502), retain existing local occurrences, not return master as an occurrence card.
    store.onInstances = (_calId, mId, defaultInstances) => {
      if (mId !== master.id) {
        return jsonResponse({ error: { code: 429, message: "Rate Limited" } }, 429);
      }
      return defaultInstances();
    };
    const expandFailRes = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${rows.r2.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "split-429-recover" },
        body: JSON.stringify({
          title: "Weekly Sync v2",
          startIso: "2026-12-17T19:00:00.000Z",
          endIso: "2026-12-17T19:45:00.000Z",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: rows.r2.id }) },
    );
    assert.equal(expandFailRes.status, 502);
    // Existing local occurrences must remain intact (not hidden/cancelled)
    const stillActive = await db.query<{ id: string }>(
      `SELECT id FROM events WHERE id IN ($1, $2, $3) AND deleted_at IS NULL`,
      [rows.r1.id, rows.r2.id, rows.r3.id],
    );
    assert.equal(stillActive.rows.length, 3);

    // Now Google removes the old occ2 (already split off) AND /instances stops returning 429.
    // Retry with the same idempotencyKey + edited title "Weekly Sync v3" must still succeed cleanly.
    store.eventsByCal.get(work.googleCalendarId)!.delete(occ2.id);
    store.onInstances = undefined;

    const recoveredSplitRes = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${rows.r2.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "split-429-recover" },
        body: JSON.stringify({
          title: "Weekly Sync v3",
          startIso: "2026-12-17T19:00:00.000Z",
          endIso: "2026-12-17T19:45:00.000Z",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: rows.r2.id }) },
    );
    assert.equal(recoveredSplitRes.status, 200);
    const splitPayload = (await recoveredSplitRes.json()) as {
      event: { id: string; googleEventId: string; recurringEventId: string | null; title: string };
      updatedEvents: Array<{ id: string; googleEventId: string; recurringEventId: string | null }>;
    };
    assert.equal(splitPayload.updatedEvents.length, 3);
    assert.notEqual(splitPayload.event.googleEventId, splitPayload.event.recurringEventId);
    assert.equal(splitPayload.event.title, "Weekly Sync v3");

    // Verify privacy, conferenceData, EXDATE partitioning, and moved-occurrence survival
    const splitMasterId = splitPayload.event.recurringEventId!;
    const splitSeriesOnGoogle = store.eventsByCal.get(work.googleCalendarId)!.get(splitMasterId)!;
    assert.equal(splitSeriesOnGoogle.visibility, "private");
    assert.equal(splitSeriesOnGoogle.guestsCanInviteOthers, false);
    assert.equal(Boolean(splitSeriesOnGoogle.conferenceData || splitSeriesOnGoogle.hangoutLink), true);
    // EXDATE shifts from 18:00Z -> 19:00Z to match the moved tail series DTSTART so Dec 31 stays excluded
    assert.deepEqual(splitSeriesOnGoogle.recurrence, [
      "RRULE:FREQ=WEEKLY;COUNT=4",
      "EXDATE:20261231T190000Z",
    ]);
    assert.deepEqual(store.eventsByCal.get(work.googleCalendarId)!.get(master.id)!.recurrence, [
      "RRULE:FREQ=WEEKLY;UNTIL=20261217T175959Z",
      "EXDATE:20261203T180000Z",
    ]);

    const oldOccCheck = await db.query<{ id: string; deleted_at: string | null }>(
      `SELECT id, deleted_at FROM events WHERE id IN ($1, $2, $3)`,
      [rows.r1.id, rows.r2.id, rows.r3.id],
    );
    const delMap = new Map(oldOccCheck.rows.map((r) => [r.id, r.deleted_at]));
    // occ1 (originalStart Dec 10, moved to Dec 18) must survive; occ2 & occ3 (moved to Dec 15) must be tombstoned
    assert.equal(delMap.get(rows.r1.id), null);
    assert.notEqual(delMap.get(rows.r2.id), null);
    assert.notEqual(delMap.get(rows.r3.id), null);

    // Deleting the middle occurrence (updatedEvents[1]) with scope=single must leave 1st & 3rd intact.
    const middleOcc = splitPayload.updatedEvents[1];
    const delMiddleRes = await eventDelete(
      new NextRequest(`http://localhost:3141/api/events/${middleOcc.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerSecret}` },
      }),
      { params: Promise.resolve({ id: middleOcc.id }) },
    );
    assert.equal(delMiddleRes.status, 200);
    assert.ok(store.eventsByCal.get(work.googleCalendarId)!.has(splitMasterId));
    const remainingSplitRows = await db.query<{ id: string }>(
      `SELECT id FROM events WHERE recurring_event_id = $1 AND deleted_at IS NULL`,
      [splitMasterId],
    );
    assert.deepEqual(
      new Set(remainingSplitRows.rows.map((r) => r.id)),
      new Set([splitPayload.updatedEvents[0].id, splitPayload.updatedEvents[2].id]),
    );

    // 3) Rejected split restores master RRULE cleanly, and DELETE ?scope=following truncates future occurrences
    const delMaster: SimulatedGoogleEvent = {
      id: "del_master",
      iCalUID: "del-master@google.com",
      status: "confirmed",
      summary: "Friday Sync",
      start: { dateTime: "2026-12-04T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-04T18:30:00Z", timeZone: "America/Los_Angeles" },
      recurrence: ["RRULE:FREQ=WEEKLY"],
      etag: '"del-master-1"',
    };
    const delOcc1: SimulatedGoogleEvent = {
      id: "del_master_20261204T180000Z",
      iCalUID: "del-master@google.com",
      recurringEventId: "del_master",
      originalStartTime: { dateTime: "2026-12-04T18:00:00Z" },
      status: "confirmed",
      summary: "Friday Sync",
      start: { dateTime: "2026-12-04T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-04T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"del-occ1"',
    };
    const delOcc2: SimulatedGoogleEvent = {
      id: "del_master_20261211T180000Z",
      iCalUID: "del-master@google.com",
      recurringEventId: "del_master",
      originalStartTime: { dateTime: "2026-12-11T18:00:00Z" },
      status: "confirmed",
      summary: "Friday Sync",
      start: { dateTime: "2026-12-11T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-11T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"del-occ2"',
    };
    const delOcc3: SimulatedGoogleEvent = {
      id: "del_master_20261218T180000Z",
      iCalUID: "del-master@google.com",
      recurringEventId: "del_master",
      originalStartTime: { dateTime: "2026-12-18T18:00:00Z" },
      status: "confirmed",
      summary: "Friday Sync",
      start: { dateTime: "2026-12-18T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-18T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"del-occ3"',
    };
    store.eventsByCal.get(work.googleCalendarId)!.set(delMaster.id, delMaster);
    store.eventsByCal.get(work.googleCalendarId)!.set(delOcc1.id, delOcc1);
    store.eventsByCal.get(work.googleCalendarId)!.set(delOcc2.id, delOcc2);
    store.eventsByCal.get(work.googleCalendarId)!.set(delOcc3.id, delOcc3);
    store.instancesByMaster.set(`${work.googleCalendarId}::${delMaster.id}`, [
      delOcc1,
      delOcc2,
      delOcc3,
    ]);

    const delSeed = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const d1 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: delOcc1,
      });
      const d2 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: delOcc2,
      });
      const d3 = await upsertNormalizedGoogleEvent(tx, {
        accountId: work.account.id,
        accountEmail: work.account.email,
        subCalendarId: work.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: delOcc3,
      });
      return { d1, d2, d3 };
    });

    store.onInsert = () => jsonResponse({ error: { code: 400, message: "Bad split" } }, 400);
    const rejectedSplitRes = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${delSeed.d2.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "split-reject-del" },
        body: JSON.stringify({
          title: "Rejected",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: delSeed.d2.id }) },
    );
    assert.equal(rejectedSplitRes.status, 502);
    assert.equal(((await rejectedSplitRes.json()) as { masterRestored: boolean }).masterRestored, true);
    assert.deepEqual(
      store.eventsByCal.get(work.googleCalendarId)!.get(delMaster.id)!.recurrence,
      ["RRULE:FREQ=WEEKLY"],
    );
    store.onInsert = undefined;

    const delFollowingRes = await eventDelete(
      new NextRequest(`http://localhost:3141/api/events/${delSeed.d2.id}?scope=following`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerSecret}` },
      }),
      { params: Promise.resolve({ id: delSeed.d2.id }) },
    );
    assert.equal(delFollowingRes.status, 200);
    const delFollowingBody = (await delFollowingRes.json()) as { deletedEventIds: string[] };
    assert.deepEqual(
      new Set(delFollowingBody.deletedEventIds),
      new Set([delSeed.d2.id, delSeed.d3.id]),
    );
    assert.equal(
      store.eventsByCal
        .get(work.googleCalendarId)!
        .get(delMaster.id)!
        .recurrence?.[0].includes("UNTIL=20261211T175959Z"),
      true,
    );

    // 4) Verify syncAccount stays healthy too
    store.calendars = [
      {
        id: work.googleCalendarId,
        summary: "Work",
        primary: true,
        accessRole: "owner",
        timeZone: "America/Los_Angeles",
      },
    ];
    const syncRes = await syncAccount(db, work.account.id, { fetchFn: simFetch });
    assert.equal(syncRes.status, "synced");
  } finally {
    delete globalThis.__davecalWritebackFetch;
    delete globalThis.__davecalDbClientPromise;
    await db.close();
    process.env = prevEnv;
  }
});

test("cross-account mirror privacy/guest redaction, out-of-window COUNT split accuracy, non-Meet->Meet split, and external split recovery conflict guard", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  const store = createGoogleSimulator();
  const simFetch = buildGoogleFetch(store);
  globalThis.__davecalDbClientPromise = Promise.resolve(db);
  globalThis.__davecalWritebackFetch = simFetch;

  try {
    const ownerSecret = "test-owner-secret-privacy-split";
    const envelopeKey = generateEnvelopeKeyBase64();
    process.env.DAVECAL_OWNER_SECRET = ownerSecret;
    process.env.DAVECAL_ENVELOPE_KEY = envelopeKey;
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "csec";

    const organizer = await seedAccountWithCalendar(db, {
      googleSub: "sub-org-priv",
      email: "organizer@example.com",
      displayName: "Organizer",
      googleCalendarId: "organizer@example.com",
      accessRole: "owner",
      envelopeKey,
    });
    const invitee = await seedAccountWithCalendar(db, {
      googleSub: "sub-inv-priv",
      email: "invitee@example.com",
      displayName: "Invitee",
      googleCalendarId: "invitee@example.com",
      accessRole: "owner",
      envelopeKey,
    });
    const sharedLimited = await seedAccountWithCalendar(db, {
      googleSub: "sub-shared-lim",
      email: "assistant@example.com",
      displayName: "Assistant Shared",
      googleCalendarId: "organizer@example.com",
      accessRole: "writerWithoutPrivateAccess",
      primary: false,
      envelopeKey,
    });
    clearCachedGoogleAccessToken(organizer.account.id);
    clearCachedGoogleAccessToken(invitee.account.id);
    clearCachedGoogleAccessToken(sharedLimited.account.id);

    const sharedUid = "confidential-review-uid@google.com";
    const orgGoogleEvent: SimulatedGoogleEvent = {
      id: "org_evt_1",
      iCalUID: sharedUid,
      status: "confirmed",
      summary: "Board Compensation Review",
      description: "Private compensation deck",
      location: "Boardroom",
      htmlLink: "https://calendar.google.com/calendar/event?eid=org1",
      visibility: "private",
      guestsCanSeeOtherGuests: false,
      organizer: { email: "organizer@example.com", self: true },
      attendees: [
        { email: "organizer@example.com", organizer: true, self: true, responseStatus: "accepted" },
        { email: "invitee@example.com", responseStatus: "accepted" },
        { email: "secret-guest@example.com", responseStatus: "accepted" },
      ],
      extendedProperties: {
        private: { organizerOnlyNote: "do-not-leak" },
      },
      start: { dateTime: "2026-12-16T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-16T19:00:00Z", timeZone: "America/Los_Angeles" },
      etag: '"org-etag-1"',
    };
    const invGoogleEvent: SimulatedGoogleEvent = {
      id: "inv_evt_99_20261216T180000Z",
      iCalUID: sharedUid,
      recurringEventId: "inv_series_99",
      status: "confirmed",
      summary: "Board Compensation Review",
      htmlLink: "https://calendar.google.com/calendar/event?eid=inv99",
      guestsCanSeeOtherGuests: false,
      organizer: { email: "organizer@example.com" },
      attendees: [
        { email: "organizer@example.com", organizer: true, responseStatus: "accepted" },
        { email: "invitee@example.com", self: true, responseStatus: "accepted" },
      ],
      start: { dateTime: "2026-12-16T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-16T19:00:00Z", timeZone: "America/Los_Angeles" },
      etag: '"inv-etag-1"',
    };

    store.eventsByCal.set(organizer.googleCalendarId, new Map([[orgGoogleEvent.id, orgGoogleEvent]]));
    store.eventsByCal.set(invitee.googleCalendarId, new Map([[invGoogleEvent.id, invGoogleEvent]]));

    const seeded = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      const orgRow = await upsertNormalizedGoogleEvent(tx, {
        accountId: organizer.account.id,
        accountEmail: organizer.account.email,
        subCalendarId: organizer.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: orgGoogleEvent,
      });
      const invRow = await upsertNormalizedGoogleEvent(tx, {
        accountId: invitee.account.id,
        accountEmail: invitee.account.email,
        subCalendarId: invitee.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: invGoogleEvent,
      });
      const limRow = await upsertNormalizedGoogleEvent(tx, {
        accountId: sharedLimited.account.id,
        accountEmail: sharedLimited.account.email,
        subCalendarId: sharedLimited.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: {
          id: orgGoogleEvent.id,
          iCalUID: sharedUid,
          status: "confirmed",
          summary: "(No title)",
          visibility: "private",
          start: orgGoogleEvent.start,
          end: orgGoogleEvent.end,
          etag: orgGoogleEvent.etag,
        },
      });
      return { orgRow, invRow, limRow };
    });

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${ownerSecret}`,
    };

    // 1) Organizer updates title -> writerWithoutPrivateAccess mirror stays redacted "(No title)",
    // and cross-account invitee mirror does NOT receive hidden guest "secret-guest@example.com"
    // and preserves invitee's own recurringEventId & htmlLink!
    const patchPrivRes = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${seeded.orgRow.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          title: "Board Compensation Review Updated",
        }),
      }),
      { params: Promise.resolve({ id: seeded.orgRow.id }) },
    );
    assert.equal(patchPrivRes.status, 200);

    const checkRows = await db.query<{
      id: string;
      title: string;
      description: string | null;
      html_link: string | null;
      recurring_event_id: string | null;
      attendees: Array<{ email: string }>;
    }>(
      `SELECT id, title, description, html_link, recurring_event_id, attendees
       FROM events
       WHERE id IN ($1, $2, $3)`,
      [seeded.orgRow.id, seeded.invRow.id, seeded.limRow.id],
    );
    const byId = new Map(checkRows.rows.map((r) => [r.id, r]));
    assert.equal(byId.get(seeded.limRow.id)!.title, "(No title)");
    assert.equal(byId.get(seeded.limRow.id)!.description, null);

    const invAfter = byId.get(seeded.invRow.id)!;
    assert.equal(invAfter.title, "Board Compensation Review Updated");
    assert.equal(invAfter.recurring_event_id, "inv_series_99");
    assert.equal(invAfter.html_link, "https://calendar.google.com/calendar/event?eid=inv99");
    assert.deepEqual(
      invAfter.attendees.map((a) => a.email).sort(),
      ["invitee@example.com", "organizer@example.com"],
    );

    // 2) Long-running finite COUNT=20 weekly series started 15 weeks before the split occurrence
    // (well outside a narrow local cache) + custom Zoom conferenceData replaced with Google Meet on split.
    const longMaster: SimulatedGoogleEvent = {
      id: "long_count_master",
      iCalUID: "long-count@google.com",
      status: "confirmed",
      summary: "Engineering Weekly",
      location: "https://example.zoom.us/j/999111222",
      extendedProperties: {
        shared: { davecalConferenceUrl: "https://example.zoom.us/j/999111222" },
      },
      conferenceData: {
        entryPoints: [{ entryPointType: "video", uri: "https://example.zoom.us/j/999111222" }],
      },
      // Started 2026-09-03; 15 weeks later is 2026-12-17 (16th occurrence -> priorCount = 15, remaining = 5)
      start: { dateTime: "2026-09-03T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-09-03T18:30:00Z", timeZone: "America/Los_Angeles" },
      recurrence: ["RRULE:FREQ=WEEKLY;COUNT=20"],
      etag: '"long-master-1"',
    };
    const longOcc16: SimulatedGoogleEvent = {
      id: "long_count_master_20261217T180000Z",
      iCalUID: "long-count@google.com",
      recurringEventId: "long_count_master",
      originalStartTime: { dateTime: "2026-12-17T18:00:00Z" },
      status: "confirmed",
      summary: "Engineering Weekly",
      location: "https://example.zoom.us/j/999111222",
      start: { dateTime: "2026-12-17T18:00:00Z", timeZone: "America/Los_Angeles" },
      end: { dateTime: "2026-12-17T18:30:00Z", timeZone: "America/Los_Angeles" },
      etag: '"long-occ16-1"',
    };
    store.eventsByCal.get(organizer.googleCalendarId)!.set(longMaster.id, longMaster);
    store.eventsByCal.get(organizer.googleCalendarId)!.set(longOcc16.id, longOcc16);
    store.instancesByMaster.set(`${organizer.googleCalendarId}::${longMaster.id}`, [longOcc16]);

    const seededLongOcc = await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      return upsertNormalizedGoogleEvent(tx, {
        accountId: organizer.account.id,
        accountEmail: organizer.account.email,
        subCalendarId: organizer.subCalendarId,
        calendarTimeZone: "America/Los_Angeles",
        item: longOcc16,
      });
    });

    // Simulate 429 on new split /instances first so we also test external-edit protection on recovery
    store.onInstances = (_calId, mId, defaultInstances) => {
      if (mId !== longMaster.id) {
        return jsonResponse({ error: { code: 429, message: "Rate Limited" } }, 429);
      }
      return defaultInstances();
    };
    const firstLongSplit = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${seededLongOcc.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "long-count-split-key" },
        body: JSON.stringify({
          title: "Engineering Weekly Meet",
          videoCallMode: "google_meet",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: seededLongOcc.id }) },
    );
    assert.equal(firstLongSplit.status, 502);

    // Find the created split master on simulated Google and verify COUNT=5 (20 - 15) + Meet link!
    const createdSplitEntry = Array.from(
      store.eventsByCal.get(organizer.googleCalendarId)!.values(),
    ).find((e) => e.summary === "Engineering Weekly Meet" && Boolean(e.recurrence?.length));
    assert.ok(createdSplitEntry);
    assert.deepEqual(createdSplitEntry!.recurrence, ["RRULE:FREQ=WEEKLY;COUNT=5"]);
    assert.equal(createdSplitEntry!.hangoutLink, "https://meet.google.com/abc-defg-hij");

    // Simulate an external edit on Google before retrying with a different title -> must 409 instead of clobbering!
    store.onInstances = undefined;
    createdSplitEntry!.summary = "Externally Renamed On Google";
    const conflictingRecovery = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${seededLongOcc.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "long-count-split-key" },
        body: JSON.stringify({
          title: "Attempted Overwrite Title",
          videoCallMode: "google_meet",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: seededLongOcc.id }) },
    );
    assert.equal(conflictingRecovery.status, 409);
    assert.equal(
      store.eventsByCal.get(organizer.googleCalendarId)!.get(createdSplitEntry!.id)!.summary,
      "Externally Renamed On Google",
    );

    // Unchanged exact retry still recovers cleanly without overwriting the external edit!
    const exactRetryRecovery = await eventPatch(
      new NextRequest(`http://localhost:3141/api/events/${seededLongOcc.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "idempotency-key": "long-count-split-key" },
        body: JSON.stringify({
          title: "Engineering Weekly Meet",
          videoCallMode: "google_meet",
          scope: "following",
        }),
      }),
      { params: Promise.resolve({ id: seededLongOcc.id }) },
    );
    assert.equal(exactRetryRecovery.status, 200);
    assert.equal(
      store.eventsByCal.get(organizer.googleCalendarId)!.get(createdSplitEntry!.id)!.summary,
      "Externally Renamed On Google",
    );

    // 3) Cloud POST /api/events revised retry rejects external rename with 409 instead of overwriting it!
    const initialCreateRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "create-ext-edit-guard-1" },
        body: JSON.stringify({
          accountId: organizer.account.id,
          subCalendarId: organizer.subCalendarId,
          title: "Initial Draft Meeting",
          startIso: "2026-12-21T18:00:00.000Z",
          endIso: "2026-12-21T18:30:00.000Z",
          isAllDay: false,
          timeZone: "America/Los_Angeles",
        }),
      }),
    );
    assert.equal(initialCreateRes.status, 201);
    const createdPayload = (await initialCreateRes.json()) as {
      event: { googleEventId: string };
    };
    const googleCreated = store.eventsByCal
      .get(organizer.googleCalendarId)!
      .get(createdPayload.event.googleEventId)!;
    googleCreated.summary = "Externally Renamed After Create";

    const conflictingCreateRetry = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "create-ext-edit-guard-1" },
        body: JSON.stringify({
          accountId: organizer.account.id,
          subCalendarId: organizer.subCalendarId,
          title: "Initial Draft Meeting",
          startIso: "2026-12-21T18:15:00.000Z", // user changed only start time before retrying
          endIso: "2026-12-21T18:45:00.000Z",
          isAllDay: false,
          timeZone: "America/Los_Angeles",
        }),
      }),
    );
    assert.equal(conflictingCreateRetry.status, 409);
    assert.equal(
      store.eventsByCal
        .get(organizer.googleCalendarId)!
        .get(createdPayload.event.googleEventId)!.summary,
      "Externally Renamed After Create",
    );
  } finally {
    delete globalThis.__davecalWritebackFetch;
    delete globalThis.__davecalDbClientPromise;
    await db.close();
    process.env = prevEnv;
  }
});
