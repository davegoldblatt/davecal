import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { middleware } from "../src/middleware";
import {
  GET as handoffGet,
  HEAD as handoffHead,
  POST as handoffPost,
} from "../src/app/api/auth/desktop-handoff/route";
import { GET as oauthStartGet } from "../src/app/api/accounts/oauth/start/route";
import {
  DEFAULT_HANDOFF_NEXT_PATH,
  getActiveDesktopHandoffCount,
  MAX_ACTIVE_HANDOFF_TICKETS,
  mintDesktopHandoffTicket,
  mintDesktopHandoffTicketInDb,
  redeemDesktopHandoffTicket,
  redeemDesktopHandoffTicketInDb,
  resetDesktopHandoffStore,
  validateHandoffNextPath,
} from "../src/server/auth/handoff";
import { signSessionToken } from "../src/server/auth/token";
import { createDbClient } from "../src/server/db/client";

function extractCookiePair(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const regex = new RegExp(`${name}=([^;]+)`);
  const match = setCookieHeader.match(regex);
  return match ? `${name}=${match[1]}` : null;
}

test("validateHandoffNextPath allows safe same-origin relative paths and rejects open redirects", () => {
  assert.deepEqual(validateHandoffNextPath(undefined), {
    ok: true,
    next: DEFAULT_HANDOFF_NEXT_PATH,
  });
  assert.deepEqual(validateHandoffNextPath(""), {
    ok: true,
    next: DEFAULT_HANDOFF_NEXT_PATH,
  });
  assert.deepEqual(
    validateHandoffNextPath("/api/accounts/oauth/start?login_hint=user@example.com"),
    { ok: true, next: "/api/accounts/oauth/start?login_hint=user@example.com" },
  );

  for (const unsafe of [
    "//evil.example/oauth",
    "/\\evil.example",
    "https://evil.example/api/accounts/oauth/start",
    "javascript:alert(1)",
    "relative/no-leading-slash",
    "/api/accounts/oauth/start\r\nSet-Cookie: bad=1",
    "/api/accounts/oauth/start\u0000",
  ]) {
    const res = validateHandoffNextPath(unsafe);
    assert.equal(res.ok, false, `Expected "${unsafe}" to be rejected`);
  }
});

test("handoff ticket enforces domain separation, expiry, signature length safety, bounded nonce cap, and single-use atomicity", async () => {
  resetDesktopHandoffStore();
  const ownerSecret = "owner-secret-super-strong-handoff-123";
  const nowMs = 1_750_000_000_000;

  // Session tokens (signed under davecal-session-v1) must never be accepted as handoff tickets.
  const session = await signSessionToken(ownerSecret);
  const crossDomain = redeemDesktopHandoffTicket(session.token, ownerSecret, { nowMs });
  assert.equal(crossDomain.ok, false);

  // Malformed / truncated signatures must return invalid_signature without throwing or consuming valid tickets.
  const minted = mintDesktopHandoffTicket(ownerSecret, {
    next: "/api/accounts/oauth/start?login_hint=alex.personal@gmail.com",
    nowMs,
  });
  const [ver, payloadSeg] = minted.ticket.split(".");
  const shortSig = redeemDesktopHandoffTicket(`${ver}.${payloadSeg}.abc`, ownerSecret, { nowMs });
  assert.equal(shortSig.ok, false);
  assert.equal(shortSig.reason, "invalid_signature");

  // Wrong owner secret rejects without consuming the ticket.
  const wrongSecret = redeemDesktopHandoffTicket(minted.ticket, "different-owner-secret-value-999", {
    nowMs,
  });
  assert.equal(wrongSecret.ok, false);
  assert.equal(wrongSecret.reason, "invalid_signature");

  // Expired ticket (> 60s TTL) rejects cleanly.
  const expired = redeemDesktopHandoffTicket(minted.ticket, ownerSecret, {
    nowMs: nowMs + 61_000,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "expired");

  // Valid single-use redemption succeeds once, then replay returns already_used.
  const firstRedeem = redeemDesktopHandoffTicket(minted.ticket, ownerSecret, { nowMs: nowMs + 5_000 });
  assert.equal(firstRedeem.ok, true);
  assert.equal(
    firstRedeem.payload.next,
    "/api/accounts/oauth/start?login_hint=alex.personal@gmail.com",
  );

  const replay = redeemDesktopHandoffTicket(minted.ticket, ownerSecret, { nowMs: nowMs + 5_000 });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, "already_used");

  // Bounded nonce store caps active tickets at MAX_ACTIVE_HANDOFF_TICKETS (256), evicting oldest.
  resetDesktopHandoffStore();
  const oldest = mintDesktopHandoffTicket(ownerSecret, { nowMs });
  let latest = oldest;
  for (let i = 0; i < MAX_ACTIVE_HANDOFF_TICKETS; i += 1) {
    latest = mintDesktopHandoffTicket(ownerSecret, { nowMs: nowMs + i + 1 });
  }
  assert.equal(getActiveDesktopHandoffCount(), MAX_ACTIVE_HANDOFF_TICKETS);

  const evictedRes = redeemDesktopHandoffTicket(oldest.ticket, ownerSecret, { nowMs: nowMs + 500 });
  assert.equal(evictedRes.ok, false);
  assert.equal(evictedRes.reason, "already_used");

  const newestRes = redeemDesktopHandoffTicket(latest.ticket, ownerSecret, { nowMs: nowMs + 500 });
  assert.equal(newestRes.ok, true);
  resetDesktopHandoffStore();
});

test("middleware and /api/auth/desktop-handoff enforce auth, HEAD 405, hostname consistency, atomic single-use, and OAuth start handoff", async () => {
  const prevEnv = { ...process.env };
  resetDesktopHandoffStore();

  try {
    process.env.DAVECAL_OWNER_SECRET = "owner-secret-super-strong-handoff-789";
    process.env.DAVECAL_APP_ORIGIN = "http://localhost:3141";
    process.env.GOOGLE_CLIENT_ID = "local-client-id.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "local-google-oauth-secret-fixture";
    delete process.env.GOOGLE_REDIRECT_URI;

    // 1. Middleware allows unauthenticated GET /api/auth/desktop-handoff, blocks unauthenticated POST & HEAD.
    const mwGet = await middleware(
      new NextRequest("http://localhost:3141/api/auth/desktop-handoff?ticket=abc", {
        method: "GET",
      }),
    );
    assert.equal(mwGet.status, 200);

    const mwPostNoAuth = await middleware(
      new NextRequest("http://localhost:3141/api/auth/desktop-handoff", {
        method: "POST",
      }),
    );
    assert.equal(mwPostNoAuth.status, 401);

    const mwHeadNoAuth = await middleware(
      new NextRequest("http://localhost:3141/api/auth/desktop-handoff?ticket=abc", {
        method: "HEAD",
      }),
    );
    assert.equal(mwHeadNoAuth.status, 401);

    // 2. POST requires valid owner auth and rejects unsafe next paths.
    const unauthPost = await handoffPost(
      new Request("http://localhost:3141/api/auth/desktop-handoff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(unauthPost.status, 401);
    assert.equal(unauthPost.headers.get("cache-control"), "no-store");

    const unsafeNextPost = await handoffPost(
      new Request("http://localhost:3141/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ next: "//evil.example/steal" }),
      }),
    );
    assert.equal(unsafeNextPost.status, 400);

    // 3. Authorized Bearer POST mints a single-use ticket defaulting to /api/accounts/oauth/start.
    const mintRes = await handoffPost(
      new Request("http://localhost:3141/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(mintRes.status, 200);
    assert.equal(mintRes.headers.get("cache-control"), "no-store");
    const minted = (await mintRes.json()) as {
      ticket: string;
      handoffPath: string;
      handoffUrl: string;
      next: string;
    };
    assert.ok(minted.ticket.startsWith("v1."));
    assert.equal(minted.next, "/api/accounts/oauth/start");
    assert.equal(minted.handoffUrl, `http://localhost:3141${minted.handoffPath}`);

    // 4. Explicit HEAD returns 405 without consuming the ticket.
    const headRes = await handoffHead();
    assert.equal(headRes.status, 405);
    assert.equal(headRes.headers.get("allow"), "GET, POST");

    // 5. Hostname mismatch (127.0.0.1 vs configured localhost) returns 400 without burning ticket.
    const mismatchRes = await handoffGet(
      new Request(`http://127.0.0.1:3141${minted.handoffPath}`, {
        method: "GET",
        headers: { host: "127.0.0.1:3141" },
      }),
    );
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchRes.headers.get("set-cookie"), null);

    // 6. Two simultaneous GET redemptions on the trusted hostname yield exactly one 302 and one 401.
    const [resA, resB] = await Promise.all([
      handoffGet(
        new Request(minted.handoffUrl, {
          method: "GET",
          headers: { host: "localhost:3141" },
        }),
      ),
      handoffGet(
        new Request(minted.handoffUrl, {
          method: "GET",
          headers: { host: "localhost:3141" },
        }),
      ),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [302, 401]);

    const winner = resA.status === 302 ? resA : resB;
    const loser = resA.status === 401 ? resA : resB;

    assert.equal(winner.headers.get("location"), "http://localhost:3141/api/accounts/oauth/start");
    assert.equal(winner.headers.get("cache-control"), "no-store");
    assert.equal(winner.headers.get("referrer-policy"), "no-referrer");
    assert.equal(loser.headers.get("cache-control"), "no-store");
    assert.equal(loser.headers.get("set-cookie"), null);

    const setCookieHeader = winner.headers.get("set-cookie");
    const sessionCookie = extractCookiePair(setCookieHeader, "davecal_session");
    assert.ok(sessionCookie, "Expected davecal_session cookie on 302 handoff response");
    assert.match(setCookieHeader ?? "", /HttpOnly/i);
    assert.match(setCookieHeader ?? "", /SameSite=lax/i);

    // 7. Subsequent replay also returns 401.
    const replayRes = await handoffGet(
      new Request(minted.handoffUrl, {
        method: "GET",
        headers: { host: "localhost:3141" },
      }),
    );
    assert.equal(replayRes.status, 401);

    // 8. End-to-end: the issued session cookie authenticates the real OAuth start route handler.
    const oauthStartRes = await oauthStartGet(
      new Request("http://localhost:3141/api/accounts/oauth/start", {
        method: "GET",
        headers: { cookie: sessionCookie },
      }),
    );
    assert.equal(oauthStartRes.status, 307);
    const googleUrl = new URL(oauthStartRes.headers.get("location")!);
    assert.equal(googleUrl.origin, "https://accounts.google.com");
    assert.equal(
      googleUrl.searchParams.get("redirect_uri"),
      "http://localhost:3141/api/accounts/oauth/callback",
    );

    // 9. Multi-instance cloud deployment (VERCEL=1) without DATABASE_URL fails closed with 503.
    process.env.VERCEL = "1";
    delete process.env.DATABASE_URL;
    const cloudNoDbPostRes = await handoffPost(
      new Request("http://localhost:3141/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(cloudNoDbPostRes.status, 503);

    const cloudNoDbGetRes = await handoffGet(
      new Request(minted.handoffUrl, {
        method: "GET",
        headers: { host: "localhost:3141" },
      }),
    );
    assert.equal(cloudNoDbGetRes.status, 503);
  } finally {
    resetDesktopHandoffStore();
    process.env = prevEnv;
  }
});

test("multi-instance cloud (VERCEL=1) desktop handoff persists single-use tickets in Postgres and redirects straight to Google OAuth", async () => {
  const prevEnv = { ...process.env };
  const prevGlobalDb = globalThis.__davecalDbClientPromise;
  const db = await createDbClient({ ephemeral: true });

  try {
    process.env.VERCEL = "1";
    process.env.DATABASE_URL = "postgres://ephemeral-test.invalid/davecal";
    process.env.DAVECAL_OWNER_SECRET = "owner-secret-super-strong-cloud-handoff-999";
    process.env.DAVECAL_APP_ORIGIN = "https://calendar.example.com";
    process.env.GOOGLE_CLIENT_ID = "cloud-client-id.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "cloud-google-oauth-secret-fixture";
    delete process.env.GOOGLE_REDIRECT_URI;
    globalThis.__davecalDbClientPromise = Promise.resolve(db);

    // 1. Mint a ticket with login_hint via POST /api/auth/desktop-handoff (as desktop Reconnect does).
    const startPath = "/api/accounts/oauth/start?login_hint=alex%40example.com";
    const mintRes = await handoffPost(
      new Request("https://calendar.example.com/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          host: "calendar.example.com",
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ next: startPath }),
      }),
    );
    assert.equal(mintRes.status, 200);
    const minted = (await mintRes.json()) as {
      ticket: string;
      handoffPath: string;
      handoffUrl: string;
      next: string;
    };
    assert.equal(minted.next, startPath);
    assert.equal(minted.handoffUrl, `https://calendar.example.com${minted.handoffPath}`);

    // Confirm the ticket nonce lives in the database (not in-memory process state).
    assert.equal(getActiveDesktopHandoffCount(), 0);
    const countBefore = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM desktop_handoff_nonces`,
    );
    assert.equal(Number(countBefore.rows[0]?.c ?? 0), 1);

    // 2. Concurrent GET redemptions yield exactly one 302 with Secure session cookie and one 401.
    const [resA, resB] = await Promise.all([
      handoffGet(
        new Request(minted.handoffUrl, {
          method: "GET",
          headers: { host: "calendar.example.com" },
        }),
      ),
      handoffGet(
        new Request(minted.handoffUrl, {
          method: "GET",
          headers: { host: "calendar.example.com" },
        }),
      ),
    ]);
    assert.deepEqual([resA.status, resB.status].sort((a, b) => a - b), [302, 401]);

    const winner = resA.status === 302 ? resA : resB;
    assert.equal(winner.headers.get("location"), `https://calendar.example.com${startPath}`);
    const setCookie = winner.headers.get("set-cookie");
    const sessionCookie = extractCookiePair(setCookie, "davecal_session");
    assert.ok(sessionCookie);
    assert.match(setCookie ?? "", /Secure/i);

    // 3. Follow redirect straight into /api/accounts/oauth/start -> lands on Google Sign-In with login_hint.
    const oauthRes = await oauthStartGet(
      new Request(`https://calendar.example.com${startPath}`, {
        method: "GET",
        headers: { cookie: sessionCookie },
      }),
    );
    assert.equal(oauthRes.status, 307);
    const googleUrl = new URL(oauthRes.headers.get("location")!);
    assert.equal(googleUrl.origin, "https://accounts.google.com");
    assert.equal(googleUrl.searchParams.get("login_hint"), "alex@example.com");

    // 4. Direct DB-backed expiry & replay checks.
    const nowMs = 1_760_000_000_000;
    const expTicket = await mintDesktopHandoffTicketInDb(db, process.env.DAVECAL_OWNER_SECRET, {
      next: startPath,
      nowMs,
    });
    const tooLate = await redeemDesktopHandoffTicketInDb(
      db,
      expTicket.ticket,
      process.env.DAVECAL_OWNER_SECRET,
      { nowMs: nowMs + 61_000 },
    );
    assert.equal(tooLate.ok, false);
    assert.equal(tooLate.reason, "expired");

    const onTime = await redeemDesktopHandoffTicketInDb(
      db,
      expTicket.ticket,
      process.env.DAVECAL_OWNER_SECRET,
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(onTime.ok, true);

    const replay = await redeemDesktopHandoffTicketInDb(
      db,
      expTicket.ticket,
      process.env.DAVECAL_OWNER_SECRET,
      { nowMs: nowMs + 5_000 },
    );
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "already_used");
  } finally {
    globalThis.__davecalDbClientPromise = prevGlobalDb;
    process.env = prevEnv;
    await db.close();
  }
});

test("POST /api/auth/desktop-handoff reports effective oauthCallbackOrigin across trusted aliases and explicit GOOGLE_REDIRECT_URI", async () => {
  const prevEnv = { ...process.env };
  resetDesktopHandoffStore();

  try {
    process.env.DAVECAL_OWNER_SECRET = "owner-secret-super-strong-callback-origin-123";
    process.env.DAVECAL_APP_ORIGIN = "https://calendar.example.com,https://alias.example.com";
    delete process.env.GOOGLE_REDIRECT_URI;
    delete process.env.VERCEL;
    delete process.env.DATABASE_URL;

    // Request arrives on secondary trusted alias; OAuth callback still resolves to primary origin.
    const aliasRes = await handoffPost(
      new Request("https://alias.example.com/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          host: "alias.example.com",
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(aliasRes.status, 200);
    const aliasPayload = (await aliasRes.json()) as {
      handoffUrl: string;
      oauthCallbackOrigin: string;
    };
    assert.equal(new URL(aliasPayload.handoffUrl).origin, "https://alias.example.com");
    assert.equal(aliasPayload.oauthCallbackOrigin, "https://calendar.example.com");

    // Explicit GOOGLE_REDIRECT_URI on another host is surfaced via oauthCallbackOrigin.
    process.env.GOOGLE_REDIRECT_URI = "https://login.example.com/api/accounts/oauth/callback";
    const redirectOverrideRes = await handoffPost(
      new Request("https://calendar.example.com/api/auth/desktop-handoff", {
        method: "POST",
        headers: {
          host: "calendar.example.com",
          authorization: `Bearer ${process.env.DAVECAL_OWNER_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(redirectOverrideRes.status, 200);
    const overridePayload = (await redirectOverrideRes.json()) as {
      handoffUrl: string;
      oauthCallbackOrigin: string;
    };
    assert.equal(new URL(overridePayload.handoffUrl).origin, "https://calendar.example.com");
    assert.equal(overridePayload.oauthCallbackOrigin, "https://login.example.com");
  } finally {
    resetDesktopHandoffStore();
    process.env = prevEnv;
  }
});
