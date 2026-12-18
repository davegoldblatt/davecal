import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { middleware } from "../src/middleware";
import { POST as loginPost } from "../src/app/api/auth/login/route";
import { POST as logoutPost } from "../src/app/api/auth/logout/route";
import { GET as sessionGet } from "../src/app/api/auth/session/route";
import { GET as healthGet } from "../src/app/api/health/route";
import { GET as oauthStartGet } from "../src/app/api/accounts/oauth/start/route";
import { GET as oauthCallbackGet } from "../src/app/api/accounts/oauth/callback/route";
import { GET as cronGet } from "../src/app/api/sync/cron/route";
import { GET as bootstrapGet } from "../src/app/api/bootstrap/route";
import { GET as deltasGet } from "../src/app/api/deltas/route";
import { GET as accountsGet } from "../src/app/api/accounts/route";
import { DELETE as accountDelete, PATCH as accountPatch } from "../src/app/api/accounts/[id]/route";
import { POST as syncPost } from "../src/app/api/sync/route";
import { createDbClient } from "../src/server/db/client";
import { signOAuthStateToken, signSessionToken } from "../src/server/auth/token";
import { resetLoginRateLimiter } from "../src/server/auth/rateLimit";
import { summarizeCronSyncResponse } from "../scripts/summarize-cron-sync.mjs";
import { upsertConnectedGoogleAccount } from "../src/server/google/oauth";

function extractCookiePair(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const regex = new RegExp(`${name}=([^;]+)`);
  const match = setCookieHeader.match(regex);
  return match ? `${name}=${match[1]}` : null;
}

test("middleware and route handlers enforce owner auth, Bearer precedence, CSRF origins, cron isolation, and OAuth state clearing", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  globalThis.__davecalDbClientPromise = Promise.resolve(db);

  try {
    process.env.DAVECAL_OWNER_SECRET = "owner-secret-super-strong-123";
    process.env.CRON_SECRET = "cron-secret-super-strong-456";
    process.env.GOOGLE_CLIENT_ID = "google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "google-client-secret";
    process.env.DAVECAL_ENVELOPE_KEY = Buffer.alloc(32, 7).toString("base64");

    // 1. Public health check returns 200 without auth.
    const healthRes = await healthGet();
    assert.equal(healthRes.status, 200);

    // 2. Unauthenticated UI redirects to /login; unauthenticated API gets 401.
    const mwUi = await middleware(new NextRequest("http://localhost:3141/"));
    assert.equal(mwUi.status, 307);
    assert.equal(new URL(mwUi.headers.get("location")!).pathname, "/login");

    const mwApi = await middleware(new NextRequest("http://localhost:3141/api/bootstrap"));
    assert.equal(mwApi.status, 401);

    // 3. Missing owner secret rejects safely.
    delete process.env.DAVECAL_OWNER_SECRET;
    const mwNoSecret = await middleware(new NextRequest("http://localhost:3141/api/bootstrap"));
    assert.equal(mwNoSecret.status, 503);
    process.env.DAVECAL_OWNER_SECRET = "owner-secret-super-strong-123";

    // 4. Login issues HttpOnly SameSite=Lax cookie & requires trusted Origin.
    const missingLoginOrigin = await loginPost(
      new Request("http://localhost:3141/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "owner-secret-super-strong-123" }),
      }),
    );
    assert.equal(missingLoginOrigin.status, 403);

    const badLoginOrigin = await loginPost(
      new Request("http://localhost:3141/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ secret: "owner-secret-super-strong-123" }),
      }),
    );
    assert.equal(badLoginOrigin.status, 403);

    const loginRes = await loginPost(
      new Request("http://localhost:3141/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3141",
        },
        body: JSON.stringify({ secret: "owner-secret-super-strong-123", next: "//evil.com" }),
      }),
    );
    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as { next: string };
    assert.equal(loginBody.next, "/");
    const sessionCookie = extractCookiePair(loginRes.headers.get("set-cookie"), "davecal_session");
    assert.ok(sessionCookie);

    // 5. Invalid explicit Authorization header rejects even when valid cookie is attached.
    const badBearerWithGoodCookie = await middleware(
      new NextRequest("http://localhost:3141/api/bootstrap", {
        headers: {
          authorization: "Bearer wrong-token",
          cookie: sessionCookie,
        },
      }),
    );
    assert.equal(badBearerWithGoodCookie.status, 401);

    // 6. Cookie mutation without trusted Origin is 403; Bearer mutation succeeds without Origin.
    const cookieNoOrigin = await logoutPost(
      new Request("http://localhost:3141/api/auth/logout", {
        method: "POST",
        headers: { cookie: sessionCookie },
      }),
    );
    assert.equal(cookieNoOrigin.status, 403);

    const bearerSessionRes = await sessionGet(
      new Request("http://localhost:3141/api/auth/session", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(bearerSessionRes.status, 200);
    assert.equal(((await bearerSessionRes.json()) as { authMethod: string }).authMethod, "bearer");

    // 7. Cron endpoint rejects owner cookie and owner bearer, accepts CRON_SECRET only.
    const cronOwnerRejected = await cronGet(
      new Request("http://localhost:3141/api/sync/cron", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(cronOwnerRejected.status, 401);

    const cronOk = await cronGet(
      new Request("http://localhost:3141/api/sync/cron", {
        headers: { authorization: "Bearer cron-secret-super-strong-456" },
      }),
    );
    assert.equal(cronOk.status, 200);

    // 8. OAuth start/callback requires browser session cookie, binds state to sid, and clears state cookie on reject.
    const startRes = await oauthStartGet(
      new Request("http://localhost:3141/api/accounts/oauth/start", {
        headers: { cookie: sessionCookie },
      }),
    );
    assert.equal(startRes.status, 307);
    const oauthStateCookie = extractCookiePair(
      startRes.headers.get("set-cookie"),
      "davecal_oauth_state",
    );
    assert.ok(oauthStateCookie);

    // Rejected callback due to expired/missing session in middleware must still clear davecal_oauth_state.
    const mwRejectedCallback = await middleware(
      new NextRequest("http://localhost:3141/api/accounts/oauth/callback?code=abc&state=xyz", {
        headers: { cookie: oauthStateCookie },
      }),
    );
    assert.equal(mwRejectedCallback.status, 401);
    assert.match(mwRejectedCallback.headers.get("set-cookie") ?? "", /davecal_oauth_state=;/);

    // Callback with different browser session sid must reject state and clear state cookie.
    const otherSession = await signSessionToken(process.env.DAVECAL_OWNER_SECRET);
    const wrongSessionCallback = await oauthCallbackGet(
      new Request(
        `http://localhost:3141/api/accounts/oauth/callback?code=abc&state=${new URL(startRes.headers.get("location")!).searchParams.get("state")}`,
        {
          headers: {
            cookie: `davecal_session=${otherSession.token}; ${oauthStateCookie}`,
          },
        },
      ),
    );
    assert.equal(wrongSessionCallback.status, 400);
    assert.match(wrongSessionCallback.headers.get("set-cookie") ?? "", /davecal_oauth_state=;/);

    // Expired OAuth state cookie also clears cookie and rejects cleanly.
    const expiredOAuthCookie = await signOAuthStateToken(
      process.env.DAVECAL_OWNER_SECRET,
      { state: "s1", codeVerifier: "v1", sid: otherSession.payload.sid },
      -10,
    );
    const expiredCallbackRes = await oauthCallbackGet(
      new Request("http://localhost:3141/api/accounts/oauth/callback?code=abc&state=s1", {
        headers: {
          cookie: `davecal_session=${otherSession.token}; davecal_oauth_state=${expiredOAuthCookie}`,
        },
      }),
    );
    assert.equal(expiredCallbackRes.status, 400);
    assert.match(expiredCallbackRes.headers.get("set-cookie") ?? "", /davecal_oauth_state=;/);

    // 9. Malformed delta cursor returns 400.
    const badDelta = await deltasGet(
      new Request("http://localhost:3141/api/deltas?since=abc", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(badDelta.status, 400);

    // 10. HTTP API round-trip of 64-bit cursor > Number.MAX_SAFE_INTEGER, PATCH, DELETE, and POST /api/sync.
    const { account: acct } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-http-1",
      email: "http@gmail.com",
      displayName: "HTTP Test",
      refreshToken: "rt-http",
      envelopeKey: process.env.DAVECAL_ENVELOPE_KEY,
    });
    await db.query(`SELECT setval('global_change_seq', '9007199254740993'::bigint, false)`);

    const patchRes = await accountPatch(
      new Request(`http://localhost:3141/api/accounts/${acct.id}`, {
        method: "PATCH",
        headers: {
          authorization: "Bearer owner-secret-super-strong-123",
          "content-type": "application/json",
        },
        body: JSON.stringify({ shortLabel: "HTTP-Label", colorHex: "#059669" }),
      }),
      { params: Promise.resolve({ id: acct.id }) },
    );
    assert.equal(patchRes.status, 200);

    const bsRes = await bootstrapGet(
      new Request("http://localhost:3141/api/bootstrap", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(bsRes.status, 200);
    const bsJson = (await bsRes.json()) as { cursor: string; accounts: Array<{ changeSeq: string }> };
    assert.equal(bsJson.cursor, "9007199254740993");
    assert.equal(bsJson.accounts[0].changeSeq, "9007199254740993");

    const deltaHttpRes = await deltasGet(
      new Request("http://localhost:3141/api/deltas?since=9007199254740992", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(deltaHttpRes.status, 200);
    const deltaJson = (await deltaHttpRes.json()) as { cursor: string; accounts: Array<{ shortLabel: string }> };
    assert.equal(deltaJson.cursor, "9007199254740993");
    assert.equal(deltaJson.accounts[0].shortLabel, "HTTP-Label");

    const accountsRes = await accountsGet(
      new Request("http://localhost:3141/api/accounts", {
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(accountsRes.status, 200);

    const syncMissingRes = await syncPost(
      new Request("http://localhost:3141/api/sync", {
        method: "POST",
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
        body: JSON.stringify({ accountId: "non-existent" }),
      }),
    );
    assert.equal(syncMissingRes.status, 404);

    await accountPatch(
      new Request(`http://localhost:3141/api/accounts/${acct.id}`, {
        method: "PATCH",
        headers: {
          authorization: "Bearer owner-secret-super-strong-123",
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ id: acct.id }) },
    );
    const syncDisabledRes = await syncPost(
      new Request("http://localhost:3141/api/sync", {
        method: "POST",
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
    );
    assert.equal(syncDisabledRes.status, 200);
    const syncDisabledBody = (await syncDisabledRes.json()) as { ok: boolean; results: unknown[] };
    assert.equal(syncDisabledBody.ok, true);
    assert.equal(syncDisabledBody.results.length, 0);

    const delRes = await accountDelete(
      new Request(`http://localhost:3141/api/accounts/${acct.id}`, {
        method: "DELETE",
        headers: { authorization: "Bearer owner-secret-super-strong-123" },
      }),
      { params: Promise.resolve({ id: acct.id }) },
    );
    assert.equal(delRes.status, 200);
  } finally {
    resetLoginRateLimiter();
    globalThis.__davecalDbClientPromise = undefined;
    await db.close();
    process.env = prevEnv;
  }
});

test("owner secret length/placeholder validation returns 503 while keeping cron independent, and login limiter blocks concurrent bursts", async () => {
  const prevEnv = { ...process.env };
  const db = await createDbClient({ ephemeral: true });
  globalThis.__davecalDbClientPromise = Promise.resolve(db);
  resetLoginRateLimiter();

  try {
    process.env.CRON_SECRET = "cron-secret-independent-789";
    process.env.GOOGLE_CLIENT_ID = "google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "google-client-secret";
    process.env.DAVECAL_ENVELOPE_KEY = Buffer.alloc(32, 9).toString("base64");

    // 1. Short (< 20 chars) and placeholder (<...>) owner secrets fail with 503 across middleware, login, and OAuth.
    for (const invalidSecret of ["too-short-secret", "<REPLACE_WITH_LONG_OWNER_SECRET_TOKEN>"]) {
      process.env.DAVECAL_OWNER_SECRET = invalidSecret;

      const mwRes = await middleware(new NextRequest("http://localhost:3141/api/bootstrap"));
      assert.equal(mwRes.status, 503);

      const loginBadCfg = await loginPost(
        new Request("http://localhost:3141/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3141" },
          body: JSON.stringify({ secret: invalidSecret }),
        }),
      );
      assert.equal(loginBadCfg.status, 503);

      const oauthStartBadCfg = await oauthStartGet(
        new Request("http://localhost:3141/api/accounts/oauth/start"),
      );
      assert.equal(oauthStartBadCfg.status, 503);

      const mwOAuthCbBadCfg = await middleware(
        new NextRequest("http://localhost:3141/api/accounts/oauth/callback?code=abc&state=s1", {
          headers: { cookie: "davecal_oauth_state=stale-cookie" },
        }),
      );
      assert.equal(mwOAuthCbBadCfg.status, 503);
      assert.match(mwOAuthCbBadCfg.headers.get("set-cookie") ?? "", /davecal_oauth_state=;/);

      // Cron auth stays completely independent of DAVECAL_OWNER_SECRET.
      const cronStillWorks = await cronGet(
        new Request("http://localhost:3141/api/sync/cron", {
          headers: { authorization: "Bearer cron-secret-independent-789" },
        }),
      );
      assert.equal(cronStillWorks.status, 200);
    }

    // 2. Concurrent login burst: 12 simultaneous bad attempts with rotating X-Forwarded-For outside Vercel
    //    reserves 10 in-flight slots and immediately throttles requests 11 and 12 with 429.
    delete process.env.VERCEL;
    delete process.env.DAVECAL_TRUST_PROXY;
    process.env.DAVECAL_OWNER_SECRET = "valid-owner-secret-at-least-twenty-chars";
    resetLoginRateLimiter();

    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        loginPost(
          new Request("http://localhost:3141/api/auth/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://localhost:3141",
              "x-forwarded-for": `203.0.113.${idx + 1}`,
            },
            body: JSON.stringify({ secret: `wrong-secret-${idx}` }),
          }),
        ),
      ),
    );
    const statuses = burst.map((r) => r.status).sort((a, b) => a - b);
    assert.equal(statuses.filter((s) => s === 401).length, 10);
    assert.equal(statuses.filter((s) => s === 429).length, 2);
    const throttled = burst.find((r) => r.status === 429)!;
    assert.ok(Number(throttled.headers.get("retry-after") ?? "0") >= 1);

    // 3. Trusted proxy / Vercel mode isolates per-IP buckets and resets on valid login.
    process.env.VERCEL = "1";
    process.env.VERCEL_URL = "calendar.example.com";
    resetLoginRateLimiter();
    for (let i = 0; i < 4; i += 1) {
      const failRes = await loginPost(
        new Request("https://calendar.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://calendar.example.com",
            "x-real-ip": "198.51.100.10",
          },
          body: JSON.stringify({ secret: "wrong" }),
        }),
      );
      assert.equal(failRes.status, 401);
    }
    const resetOk = await loginPost(
      new Request("https://calendar.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://calendar.example.com",
          "x-real-ip": "198.51.100.10",
        },
        body: JSON.stringify({ secret: "valid-owner-secret-at-least-twenty-chars" }),
      }),
    );
    assert.equal(resetOk.status, 200);
  } finally {
    resetLoginRateLimiter();
    globalThis.__davecalDbClientPromise = undefined;
    await db.close();
    process.env = prevEnv;
  }
});

test("summarizeCronSyncResponse redacts account/calendar identifiers and handles malformed responses safely", () => {
  const okSummary = summarizeCronSyncResponse(
    200,
    JSON.stringify({
      ok: true,
      syncedAt: "2026-12-18T18:00:00.000Z",
      results: [
        { accountId: "a1", email: "alex.personal@gmail.com", status: "ok" },
        { accountId: "a2", email: "alex@acme.example", status: "skipped_locked" },
      ],
    }),
  );
  assert.equal(okSummary.exitCode, 0);
  assert.equal(okSummary.logLine.includes("alex"), false);
  assert.deepEqual(okSummary.summary, {
    ok: true,
    totalAccounts: 2,
    syncedAccounts: 1,
    partialErrorAccounts: 0,
    skippedLockedAccounts: 1,
    syncedAt: "2026-12-18T18:00:00.000Z",
  });

  const partialFail = summarizeCronSyncResponse(
    200,
    JSON.stringify({
      ok: false,
      syncedAt: "2026-12-18T18:05:00.000Z",
      results: [
        {
          accountId: "a1",
          email: "alex@acme.example",
          status: "partial_error",
          errors: [{ calendarId: "alex@acme.example", error: "quota" }],
        },
      ],
    }),
  );
  assert.equal(partialFail.exitCode, 1);
  assert.equal(partialFail.logLine.includes("alex@acme.example"), false);
  assert.equal(partialFail.summary?.partialErrorAccounts, 1);

  const malformed = summarizeCronSyncResponse(
    200,
    "<html>Gateway timeout for calendar alex.personal@gmail.com</html>",
  );
  assert.equal(malformed.exitCode, 1);
  assert.equal(malformed.logLine.includes("alex.personal@gmail.com"), false);
  assert.equal(malformed.summary, null);
});
