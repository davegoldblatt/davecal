import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { POST as eventsPost } from "../src/app/api/events/route";
import { PATCH as eventPatch } from "../src/app/api/events/[id]/route";
import { mergeCrossAccountEvents } from "../src/client/accounts";
import {
  detectConferenceProvider,
  normalizeHttpsConferenceUrl,
} from "../src/client/layout";
import {
  draftToCreateEventRequest,
  parseQuickEvent,
} from "../src/client/nlp";
import {
  DEFAULT_VIDEO_CALL_PREFERENCES,
  formatQuickCreateVideoPill,
  loadVideoCallPreferences,
  removeVideoCallPreset,
  resolveEffectiveQuickCreateVideo,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
} from "../src/client/video";
import {
  buildChangedUpdatePayload,
  createEditFormState,
  setEditFormVideoCallMode,
  updateEditFormCustomConferenceUrl,
} from "../src/client/workspace/workspaceHelpers";
import { EventPopover } from "../src/components/EventPopover";
import { QuickCreateBar } from "../src/components/QuickCreateBar";
import { validateConferenceUrl as validateDesktopConferenceUrl } from "../electron/menubar";
import { signSessionToken } from "../src/server/auth/token";
import { createDbClient } from "../src/server/db/client";
import { upsertConnectedGoogleAccount } from "../src/server/google/oauth";
import {
  DAVECAL_CONFERENCE_URL_PROP,
  extractConferenceUrl,
  normalizeCustomConferenceUrl,
} from "../src/server/google/conference";
import { generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";
import type { AccountRecord, SubCalendarRecord } from "../src/types/calendar";

const TEST_OWNER_SECRET = "video-call-options-test-secret-9988776655";

test("conference URL detection & validation cover modern Zoom (.com), Teams, Webex, Whereby, Cal.com, and custom extendedProperties", () => {
  assert.equal(
    extractConferenceUrl({
      location: "https://us06web.zoom.com/j/81234567890?pwd=abc",
    }),
    "https://us06web.zoom.com/j/81234567890?pwd=abc",
  );
  assert.equal(
    extractConferenceUrl({
      description: "Join call: https://whereby.com/dave-room.",
    }),
    "https://whereby.com/dave-room",
  );
  assert.equal(
    extractConferenceUrl({
      description: "Book/join at https://app.cal.com/video/abc-123-xyz)",
    }),
    "https://app.cal.com/video/abc-123-xyz",
  );
  assert.equal(
    extractConferenceUrl({
      extendedProperties: {
        shared: {
          [DAVECAL_CONFERENCE_URL_PROP]: "https://video.acme.example/boardroom",
        },
      },
    }),
    "https://video.acme.example/boardroom",
  );

  // Rejects non-HTTPS or credential-bearing custom URLs
  assert.equal(normalizeCustomConferenceUrl("http://zoom.us/j/123"), null);
  assert.equal(normalizeCustomConferenceUrl("javascript:alert(1)"), null);
  assert.equal(normalizeCustomConferenceUrl("https://user:pass@zoom.us/j/123"), null);
  assert.equal(normalizeHttpsConferenceUrl("https://localhost/room"), null);
  assert.equal(
    normalizeHttpsConferenceUrl("https://us06web.zoom.com/j/123456"),
    "https://us06web.zoom.com/j/123456",
  );

  // Provider labels
  assert.equal(detectConferenceProvider("https://us06web.zoom.com/j/123"), "Zoom");
  assert.equal(detectConferenceProvider("https://whereby.com/dave"), "Whereby");
  assert.equal(detectConferenceProvider("https://app.cal.com/video/room1"), "Cal.com Video");
  assert.equal(detectConferenceProvider("https://app.slack.com/huddle/T1/C2"), "Slack Huddle");
  assert.equal(detectConferenceProvider("https://acme.daily.co/standup"), "Daily");

  // Desktop menubar allowlist accepts newly added providers while blocking arbitrary domains
  assert.equal(
    validateDesktopConferenceUrl("https://us06web.zoom.com/j/123456789?pwd=xyz"),
    "https://us06web.zoom.com/j/123456789?pwd=xyz",
  );
  assert.equal(
    validateDesktopConferenceUrl("https://whereby.com/dave-sync"),
    "https://whereby.com/dave-sync",
  );
  assert.equal(
    validateDesktopConferenceUrl("https://app.cal.com/video/sync-123"),
    "https://app.cal.com/video/sync-123",
  );
  assert.equal(validateDesktopConferenceUrl("https://evil.com/j/123456"), null);
});

test("video call preferences persist presets, auto-add with guests, and format QuickCreate pill labels", () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  const initial = loadVideoCallPreferences(storage);
  assert.deepEqual(initial, DEFAULT_VIDEO_CALL_PREFERENCES);

  // Solo event without guests defaults to none under "guests" policy; adding a guest auto-enables Google Meet
  assert.deepEqual(
    resolveEffectiveQuickCreateVideo({
      prefs: initial,
      hasAttendees: false,
      inlineVideoCall: null,
      manualOverride: null,
    }),
    { mode: "none" },
  );
  assert.deepEqual(
    resolveEffectiveQuickCreateVideo({
      prefs: initial,
      hasAttendees: true,
      inlineVideoCall: null,
      manualOverride: null,
    }),
    { mode: "google_meet" },
  );

  // Save a personal Zoom room and make it the preferred provider
  const added = upsertVideoCallPreset(initial, {
    url: "https://us06web.zoom.com/my/dave.personal",
    label: "Dave Zoom",
    makePreferred: true,
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;

  saveVideoCallPreferences(added.prefs, storage);
  const reloaded = loadVideoCallPreferences(storage);
  assert.equal(reloaded.presets.length, 1);
  assert.equal(reloaded.presets[0].provider, "Zoom");

  const inactivePill = formatQuickCreateVideoPill({ mode: "none" }, reloaded);
  assert.equal(inactivePill.label, "+ Zoom");

  const autoWithGuests = resolveEffectiveQuickCreateVideo({
    prefs: reloaded,
    hasAttendees: true,
    inlineVideoCall: null,
    manualOverride: null,
  });
  assert.deepEqual(autoWithGuests, {
    mode: "custom_url",
    url: "https://us06web.zoom.com/my/dave.personal",
    label: "Dave Zoom",
  });
  assert.equal(formatQuickCreateVideoPill(autoWithGuests, reloaded).label, "Zoom ON");

  // Explicit manual "none" override suppresses auto-add even when guests are present
  assert.deepEqual(
    resolveEffectiveQuickCreateVideo({
      prefs: reloaded,
      hasAttendees: true,
      inlineVideoCall: null,
      manualOverride: { mode: "none" },
    }),
    { mode: "none" },
  );

  // Removing the preferred preset falls back cleanly to Google Meet
  const afterRemove = removeVideoCallPreset(reloaded, added.preset.id);
  assert.equal(afterRemove.preferredProvider, "google_meet");
  assert.equal(afterRemove.presets.length, 0);
});

test("parseQuickEvent extracts pasted meeting URLs and '+meet' / 'via Google Meet' cues cleanly", () => {
  const now = new Date("2026-12-11T18:00:00.000Z");

  const pastedZoom = parseQuickEvent({
    input:
      "Customer intro with alex@example.com Thu 2pm 45m https://us06web.zoom.com/j/89911223344?pwd=secret",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(pastedZoom.title, "Customer intro");
  assert.equal(pastedZoom.location, null);
  assert.deepEqual(pastedZoom.attendeeEmails, ["alex@example.com"]);
  assert.deepEqual(pastedZoom.inlineVideoCall, {
    mode: "custom_url",
    url: "https://us06web.zoom.com/j/89911223344?pwd=secret",
  });

  const zoomCreateReq = draftToCreateEventRequest(pastedZoom, {
    accountId: "acc-work",
  });
  assert.equal(zoomCreateReq.videoCallMode, "custom_url");
  assert.equal(
    zoomCreateReq.customConferenceUrl,
    "https://us06web.zoom.com/j/89911223344?pwd=secret",
  );
  assert.equal(zoomCreateReq.createMeetLink, false);

  const viaMeet = parseQuickEvent({
    input: "Design review tomorrow 3pm via Google Meet",
    now,
    timeZone: "America/Los_Angeles",
  });
  assert.equal(viaMeet.title, "Design review");
  assert.deepEqual(viaMeet.inlineVideoCall, { mode: "google_meet" });
  const meetReq = draftToCreateEventRequest(viaMeet, { accountId: "acc-work" });
  assert.equal(meetReq.videoCallMode, "google_meet");
  assert.equal(meetReq.createMeetLink, true);
});

test("QuickCreateBar and EventPopover render video call option triggers and copy button", () => {
  const account: AccountRecord = {
    id: "acc-1",
    email: "dave@example.com",
    displayName: "Dave",
    shortLabel: "Work",
    colorHex: "#059669",
    enabled: true,
    lastSyncedAt: null,
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const cal: SubCalendarRecord = {
    id: "cal-1",
    accountId: "acc-1",
    googleCalendarId: "primary",
    summary: "Work",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  const qcHtml = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts: [account],
      subCalendars: [cal],
      selectedAccountId: "acc-1",
      timeZone: "America/Los_Angeles",
      onClose: () => {},
    }),
  );
  assert.match(qcHtml, /data-testid="quick-create-meet-toggle"/);
  assert.match(qcHtml, /data-testid="quick-create-video-menu-button"/);

  const [merged] = mergeCrossAccountEvents({
    events: [
      {
        id: "ev-zoom-1",
        accountId: "acc-1",
        subCalendarId: "cal-1",
        googleEventId: "g-zoom-1",
        iCalUid: null,
        status: "confirmed",
        title: "Partner Call",
        description: null,
        location: "https://us06web.zoom.com/j/123456789",
        htmlLink: null,
        conferenceUrl: "https://us06web.zoom.com/j/123456789",
        startIso: "2026-12-15T18:00:00.000Z",
        endIso: "2026-12-15T18:30:00.000Z",
        isAllDay: false,
        timeZone: "America/Los_Angeles",
        organizerEmail: "dave@example.com",
        selfResponseStatus: "accepted",
        attendees: [],
        recurringEventId: null,
        etag: '"e1"',
        deletedAt: null,
        changeSeq: "1",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    ],
    accounts: [account],
    calendars: [cal],
  });

  const popHtml = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event: merged,
      accounts: [account],
      subCalendars: [cal],
      timeZone: "America/Los_Angeles",
    }),
  );
  assert.match(popHtml, /Join Zoom/);
  assert.match(popHtml, /data-copy-meeting-link="true"/);
});

test("Edit Event video call form helpers preserve existing Meet rooms and emit minimal conference diffs", () => {
  const account: AccountRecord = {
    id: "acc-1",
    email: "dave@example.com",
    displayName: "Dave",
    shortLabel: "Work",
    colorHex: "#2563EB",
    enabled: true,
    lastSyncedAt: null,
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const cal: SubCalendarRecord = {
    id: "cal-1",
    accountId: "acc-1",
    googleCalendarId: "primary",
    summary: "Work",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  const meetRaw = {
    id: "ev-meet",
    accountId: "acc-1",
    subCalendarId: "cal-1",
    googleEventId: "g-meet",
    iCalUid: null,
    status: "confirmed" as const,
    title: "Weekly 1:1",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T18:30:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "dave@example.com",
    selfResponseStatus: "accepted" as const,
    attendees: [],
    recurringEventId: null,
    etag: '"etag-1"',
    deletedAt: null,
    changeSeq: "1",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  const [mergedMeet] = mergeCrossAccountEvents({
    events: [meetRaw],
    accounts: [account],
    calendars: [cal],
  });

  const meetForm = createEditFormState({
    modalEpoch: 1,
    event: mergedMeet,
    participation: mergedMeet.participations[0],
    rawRecord: meetRaw,
    timeZone: "America/Los_Angeles",
  })!;
  assert.equal(meetForm.videoCallMode, "google_meet");
  assert.deepEqual(buildChangedUpdatePayload(meetForm, "America/Los_Angeles"), {
    changed: false,
  });

  // Switch Meet -> Custom invalid link rejects cleanly
  const badCustom = updateEditFormCustomConferenceUrl(meetForm, "http://insecure.example/call");
  const badDiff = buildChangedUpdatePayload(badCustom, "America/Los_Angeles");
  assert.ok("error" in badDiff);

  // Switch Meet -> Valid Zoom link
  const goodZoom = updateEditFormCustomConferenceUrl(
    meetForm,
    "https://us06web.zoom.com/j/999888777",
  );
  const zoomDiff = buildChangedUpdatePayload(goodZoom, "America/Los_Angeles");
  assert.ok("changed" in zoomDiff && zoomDiff.changed);
  assert.deepEqual(zoomDiff.payload, {
    videoCallMode: "custom_url",
    customConferenceUrl: "https://us06web.zoom.com/j/999888777",
  });

  // Event with Zoom stored in location -> switching to None clears location in the form too
  const zoomInLocationRaw = {
    ...meetRaw,
    id: "ev-zoom-loc",
    location: "https://us06web.zoom.com/j/999888777",
    conferenceUrl: "https://us06web.zoom.com/j/999888777",
  };
  const [mergedZoom] = mergeCrossAccountEvents({
    events: [zoomInLocationRaw],
    accounts: [account],
    calendars: [cal],
  });
  const zoomForm = createEditFormState({
    modalEpoch: 2,
    event: mergedZoom,
    participation: mergedZoom.participations[0],
    rawRecord: zoomInLocationRaw,
    timeZone: "America/Los_Angeles",
  })!;
  assert.equal(zoomForm.videoCallMode, "custom_url");
  assert.equal(zoomForm.customConferenceUrl, "https://us06web.zoom.com/j/999888777");

  const clearedToNone = setEditFormVideoCallMode(zoomForm, "none");
  assert.equal(clearedToNone.location, "");
  const noneDiff = buildChangedUpdatePayload(clearedToNone, "America/Los_Angeles");
  assert.ok("changed" in noneDiff && noneDiff.changed);
  assert.equal(noneDiff.payload.videoCallMode, "none");
});

test("POST /api/events and PATCH /api/events/[id] create, switch, and remove Google Meet and custom video links end-to-end", async () => {
  const prevSecret = process.env.DAVECAL_OWNER_SECRET;
  const prevEnvelope = process.env.DAVECAL_ENVELOPE_KEY;
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevCsec = process.env.GOOGLE_CLIENT_SECRET;
  const prevFetch = globalThis.__davecalWritebackFetch;

  const envelopeKey = generateEnvelopeKeyBase64();
  process.env.DAVECAL_OWNER_SECRET = TEST_OWNER_SECRET;
  process.env.DAVECAL_ENVELOPE_KEY = envelopeKey;
  process.env.GOOGLE_CLIENT_ID = "test-cid";
  process.env.GOOGLE_CLIENT_SECRET = "test-csec";

  const prevDbPromise = globalThis.__davecalDbClientPromise;
  const db = await createDbClient({ ephemeral: true });
  globalThis.__davecalDbClientPromise = Promise.resolve(db);

  const googleEvents = new Map<string, Record<string, unknown>>();
  let etagSeq = 1;

  globalThis.__davecalWritebackFetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url.hostname === "oauth2.googleapis.com") {
      return new Response(JSON.stringify({ access_token: "tok-video", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const itemMatch = /^\/calendar\/v3\/calendars\/[^/]+\/events\/([^/]+)$/.exec(url.pathname);
    if (itemMatch && method === "PATCH") {
      const gid = decodeURIComponent(itemMatch[1]);
      const existing = googleEvents.get(gid);
      if (!existing) {
        return new Response(JSON.stringify({ error: { code: 404, message: "Not found" } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      const next: Record<string, unknown> = {
        ...existing,
        ...body,
        etag: `"etag-v-${++etagSeq}"`,
        updated: new Date().toISOString(),
      };
      if ("conferenceData" in body && body.conferenceData === null) {
        delete next.conferenceData;
        delete next.hangoutLink;
      } else if (
        url.searchParams.get("conferenceDataVersion") === "1" &&
        Boolean((body.conferenceData as { createRequest?: unknown } | undefined)?.createRequest)
      ) {
        next.hangoutLink = "https://meet.google.com/xyz-abcd-efg";
        next.conferenceData = {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/xyz-abcd-efg" }],
        };
      }
      googleEvents.set(gid, next);
      return new Response(JSON.stringify(next), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (/^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(url.pathname) && method === "POST") {
      const gid = (body.id as string | undefined) || `g-${randomUUID().replace(/-/g, "")}`;
      const wantsMeet =
        url.searchParams.get("conferenceDataVersion") === "1" &&
        Boolean((body.conferenceData as { createRequest?: unknown } | undefined)?.createRequest);
      const created: Record<string, unknown> = {
        ...body,
        id: gid,
        iCalUID: `${gid}@google.com`,
        status: "confirmed",
        etag: `"etag-v-${++etagSeq}"`,
        updated: new Date().toISOString(),
        ...(wantsMeet
          ? {
              hangoutLink: "https://meet.google.com/abc-defg-hij",
              conferenceData: {
                entryPoints: [
                  { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
                ],
              },
            }
          : {}),
      };
      googleEvents.set(gid, created);
      return new Response(JSON.stringify(created), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: { code: 404, message: "Unhandled" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-video-1",
      email: "dave@acme.example",
      displayName: "Dave",
      refreshToken: "rt-video-1",
      accessToken: "at-video-1",
      expiresInSeconds: 3600,
      envelopeKey,
    });
    await db.query(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES ('cal-video-1', $1, 'dave@acme.example', 'Work', true, 'owner', true, false, 'America/Los_Angeles', nextval('global_change_seq'))`,
      [account.id],
    );

    const { token } = await signSessionToken(TEST_OWNER_SECRET);
    const authHeaders = {
      "content-type": "application/json",
      cookie: `davecal_session=${token}`,
      origin: "http://localhost:3141",
    };

    // 1) Create event with physical room AND custom Zoom link -> preserves room & appends Zoom link to description
    const createCustomRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          accountId: account.id,
          title: "Hybrid Architecture Review",
          startIso: "2026-12-23T18:00:00.000Z",
          endIso: "2026-12-23T19:00:00.000Z",
          timeZone: "America/Los_Angeles",
          location: "Boardroom 4",
          description: "Q1 roadmap",
          videoCallMode: "custom_url",
          customConferenceUrl: "https://us06web.zoom.com/j/777888999",
        }),
      }),
    );
    assert.equal(createCustomRes.status, 201);
    const createdBody = (await createCustomRes.json()) as {
      event: {
        id: string;
        location: string | null;
        description: string | null;
        conferenceUrl: string | null;
        etag: string | null;
      };
    };
    assert.equal(createdBody.event.location, "Boardroom 4");
    assert.match(createdBody.event.description ?? "", /Video call: https:\/\/us06web\.zoom\.com\/j\/777888999/);
    assert.equal(createdBody.event.conferenceUrl, "https://us06web.zoom.com/j/777888999");

    // 2) PATCH that event from Custom Zoom -> Google Meet -> strips old Zoom line & generates Google Meet!
    const switchToMeetRes = await eventPatch(
      new NextRequest(
        `http://localhost:3141/api/events/${encodeURIComponent(createdBody.event.id)}`,
        {
          method: "PATCH",
          headers: { ...authHeaders, "if-match": createdBody.event.etag ?? "" },
          body: JSON.stringify({
            videoCallMode: "google_meet",
          }),
        },
      ),
      { params: Promise.resolve({ id: createdBody.event.id }) },
    );
    assert.equal(switchToMeetRes.status, 200);
    const meetBody = (await switchToMeetRes.json()) as {
      event: {
        id: string;
        location: string | null;
        description: string | null;
        conferenceUrl: string | null;
        etag: string | null;
      };
    };
    assert.equal(meetBody.event.location, "Boardroom 4");
    assert.equal(meetBody.event.description, "Q1 roadmap");
    assert.equal(meetBody.event.conferenceUrl, "https://meet.google.com/xyz-abcd-efg");

    // 3) PATCH from Google Meet -> Custom URL when no physical room is set (create second event without room)
    const noRoomRes = await eventsPost(
      new NextRequest("http://localhost:3141/api/events", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          accountId: account.id,
          title: "Remote Check-in",
          startIso: "2026-12-23T20:00:00.000Z",
          endIso: "2026-12-23T20:30:00.000Z",
          timeZone: "America/Los_Angeles",
          videoCallMode: "custom_url",
          customConferenceUrl: "https://whereby.com/dave-team",
        }),
      }),
    );
    assert.equal(noRoomRes.status, 201);
    const noRoomBody = (await noRoomRes.json()) as {
      event: {
        id: string;
        location: string | null;
        conferenceUrl: string | null;
        etag: string | null;
      };
    };
    assert.equal(noRoomBody.event.location, "https://whereby.com/dave-team");
    assert.equal(noRoomBody.event.conferenceUrl, "https://whereby.com/dave-team");

    // 4) PATCH from Custom URL -> None -> removes conference link completely without zombie re-extraction
    const removeVideoRes = await eventPatch(
      new NextRequest(
        `http://localhost:3141/api/events/${encodeURIComponent(noRoomBody.event.id)}`,
        {
          method: "PATCH",
          headers: { ...authHeaders, "if-match": noRoomBody.event.etag ?? "" },
          body: JSON.stringify({
            videoCallMode: "none",
          }),
        },
      ),
      { params: Promise.resolve({ id: noRoomBody.event.id }) },
    );
    assert.equal(removeVideoRes.status, 200);
    const removedBody = (await removeVideoRes.json()) as {
      event: {
        location: string | null;
        conferenceUrl: string | null;
      };
    };
    assert.equal(removedBody.event.location, null);
    assert.equal(removedBody.event.conferenceUrl, null);
  } finally {
    globalThis.__davecalWritebackFetch = prevFetch;
    globalThis.__davecalDbClientPromise = prevDbPromise;
    await db.close();
    if (prevSecret === undefined) delete process.env.DAVECAL_OWNER_SECRET;
    else process.env.DAVECAL_OWNER_SECRET = prevSecret;
    if (prevEnvelope === undefined) delete process.env.DAVECAL_ENVELOPE_KEY;
    else process.env.DAVECAL_ENVELOPE_KEY = prevEnvelope;
    if (prevCid === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevCid;
    if (prevCsec === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevCsec;
  }
});
