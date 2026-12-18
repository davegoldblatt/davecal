import test from "node:test";
import assert from "node:assert/strict";
import {
  decryptRefreshToken,
  encryptRefreshToken,
  generateEnvelopeKeyBase64,
} from "../src/server/vault/crypto";
import { extractConferenceUrl } from "../src/server/google/conference";
import {
  normalizeGoogleEventTiming,
  zonedDateMidnightToUtcIso,
} from "../src/server/google/timezone";
import {
  signOAuthStateToken,
  signSessionToken,
  verifyOAuthStateToken,
  verifySecretConstantTime,
  verifySessionToken,
} from "../src/server/auth/token";
import { isTrustedBrowserOrigin } from "../src/server/auth/origin";

test("AES-256-GCM envelope encryption binds AAD to googleSub and rejects tampering", () => {
  const key = generateEnvelopeKeyBase64();
  const plaintext = "synthetic-refresh-token-value-xyz";

  const env1 = encryptRefreshToken(plaintext, key, "sub-account-1");
  const env2 = encryptRefreshToken(plaintext, key, "sub-account-1");

  assert.match(env1, /^v1:[^:]+:[^:]+:[^:]+$/);
  assert.notEqual(env1, env2);
  assert.equal(decryptRefreshToken(env1, key, "sub-account-1"), plaintext);

  // Swapping ciphertext onto another googleSub must fail authentication tag check.
  assert.throws(() => decryptRefreshToken(env1, key, "sub-account-2"));

  // Tampering ciphertext must fail (flip an actual decoded byte rather than trailing base64url padding bits).
  const parts = env1.split(":");
  const ctBuf = Buffer.from(parts[3], "base64url");
  ctBuf[0] ^= 0xff;
  parts[3] = ctBuf.toString("base64url");
  assert.throws(() => decryptRefreshToken(parts.join(":"), key, "sub-account-1"));

  // Wrong key length fails.
  assert.throws(() => encryptRefreshToken(plaintext, Buffer.from("short").toString("base64"), "sub-1"));
});

test("extractConferenceUrl prefers video entryPoints, falls back to hangoutLink, location, and description", () => {
  assert.equal(
    extractConferenceUrl({
      conferenceData: {
        entryPoints: [
          { entryPointType: "phone", uri: "tel:+15551234567" },
          { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
        ],
      },
      hangoutLink: "https://meet.google.com/old-link-zzz",
    }),
    "https://meet.google.com/abc-defg-hij",
  );

  assert.equal(
    extractConferenceUrl({
      location: "Join via (https://us02web.zoom.us/j/987654321?pwd=abc).",
      description: "Backup: https://meet.google.com/aaa-bbbb-ccc",
    }),
    "https://us02web.zoom.us/j/987654321?pwd=abc",
  );

  assert.equal(
    extractConferenceUrl({
      description: "Teams link: https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz/0",
    }),
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz/0",
  );

  assert.equal(
    extractConferenceUrl({
      description: "Webex room https://acme.webex.com/meet/davecal!",
    }),
    "https://acme.webex.com/meet/davecal",
  );
});

test("normalizeGoogleEventTiming preserves YYYY-MM-DD for all-day events and resolves DST boundaries", () => {
  const springDst = normalizeGoogleEventTiming(
    { date: "2026-03-08" },
    { date: "2026-03-09" },
    "America/Los_Angeles",
  );
  assert.equal(springDst.isAllDay, true);
  assert.equal(springDst.startIso, "2026-03-08");
  assert.equal(springDst.endIso, "2026-03-09");
  // Mar 8 is PST (UTC-8) at midnight; Mar 9 is PDT (UTC-7) at midnight -> 23h span.
  assert.equal(springDst.windowStartAt, "2026-03-08T08:00:00.000Z");
  assert.equal(springDst.windowEndAt, "2026-03-09T07:00:00.000Z");

  const fallDstStart = zonedDateMidnightToUtcIso("2026-11-01", "America/Los_Angeles");
  const fallDstEnd = zonedDateMidnightToUtcIso("2026-11-02", "America/Los_Angeles");
  // Nov 1 is PDT (UTC-7) at midnight; Nov 2 is PST (UTC-8) at midnight -> 25h span.
  assert.equal(fallDstStart, "2026-11-01T07:00:00.000Z");
  assert.equal(fallDstEnd, "2026-11-02T08:00:00.000Z");
});

test("Web Crypto tokens generate distinct session IDs and enforce OAuth state session binding", async () => {
  const secret = "test-owner-secret-value-123456";
  const now = 1_800_000_000;

  const s1 = await signSessionToken(secret, 3600, now);
  const s2 = await signSessionToken(secret, 3600, now);
  assert.notEqual(s1.payload.sid, s2.payload.sid);

  const verified1 = await verifySessionToken(s1.token, secret, now + 10);
  assert.equal(verified1?.sid, s1.payload.sid);
  assert.equal(await verifySessionToken(s1.token, secret, now + 3601), null);
  assert.equal(await verifySessionToken(s1.token, "wrong-secret", now + 10), null);

  const oauthCookie = await signOAuthStateToken(
    secret,
    { state: "nonce-123", codeVerifier: "verifier-abc", sid: s1.payload.sid },
    600,
    now,
  );
  assert.ok(await verifyOAuthStateToken(oauthCookie, secret, "nonce-123", s1.payload.sid, now + 5));
  assert.equal(await verifyOAuthStateToken(oauthCookie, secret, "nonce-123", s2.payload.sid, now + 5), null);
  assert.equal(await verifyOAuthStateToken(oauthCookie, secret, "wrong-nonce", s1.payload.sid, now + 5), null);
  assert.equal(await verifyOAuthStateToken(oauthCookie, secret, "nonce-123", s1.payload.sid, now + 601), null);

  assert.equal(await verifySecretConstantTime(secret, secret), true);
  assert.equal(await verifySecretConstantTime(`${secret}x`, secret), false);
  assert.equal(await verifySecretConstantTime("", secret), false);
  assert.equal(await verifySecretConstantTime(secret, ""), false);
});

test("isTrustedBrowserOrigin enforces explicit/local origins and blocks spoofing", () => {
  const headers = new Headers();
  assert.equal(isTrustedBrowserOrigin("http://localhost:3141", "http://localhost:3141/api/sync", headers), true);
  assert.equal(isTrustedBrowserOrigin("null", "http://localhost:3141/api/sync", headers), false);
  assert.equal(isTrustedBrowserOrigin(null, "http://localhost:3141/api/sync", headers), false);
  assert.equal(isTrustedBrowserOrigin("https://evil.example", "http://localhost:3141/api/sync", headers), false);

  const spoofedHeaders = new Headers({ "x-forwarded-host": "evil.example" });
  assert.equal(
    isTrustedBrowserOrigin("http://localhost:3141", "http://localhost:3141/api/sync", spoofedHeaders),
    false,
  );
});
