import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUNDLED_OAUTH_CLIENT_ID_ENV,
  BUNDLED_OAUTH_CLIENT_SECRET_ENV,
  BUNDLED_OAUTH_FILENAME,
  DISABLE_BUNDLED_OAUTH_ENV,
  resolveBundledGoogleOAuth,
  resolveEffectiveLocalOAuth,
  validateBundledGoogleOAuthPair,
} from "../electron/bundled-oauth";
import {
  buildGoogleOAuthUrl,
  OAuthExchangeError,
  upsertConnectedGoogleAccount,
  verifyRetainedRefreshTokenForAccount,
} from "../src/server/google/oauth";
import { createDbClient } from "../src/server/db/client";

test("validateBundledGoogleOAuthPair enforces strict token bounds and never echoes secret values", () => {
  const valid = validateBundledGoogleOAuthPair({
    googleClientId: "  synthetic-desktop-client-id-alpha  ",
    googleClientSecret: "  synthetic-desktop-secret-beta  ",
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.googleClientId, "synthetic-desktop-client-id-alpha");
  assert.equal(valid.googleClientSecret, "synthetic-desktop-secret-beta");

  const controlChar = validateBundledGoogleOAuthPair({
    googleClientId: "synthetic-desktop-client-id-alpha",
    googleClientSecret: "secret-with-bell\x07char",
  });
  assert.equal(controlChar.ok, false);
  assert.ok(!controlChar.error?.includes("secret-with-bell"));

  const whitespace = validateBundledGoogleOAuthPair({
    googleClientId: "synthetic client id with spaces",
    googleClientSecret: "synthetic-desktop-secret-beta",
  });
  assert.equal(whitespace.ok, false);

  const placeholder = validateBundledGoogleOAuthPair({
    googleClientId: "your-client-id-placeholder",
    googleClientSecret: "synthetic-desktop-secret-beta",
  });
  assert.equal(placeholder.ok, false);

  const angleBracket = validateBundledGoogleOAuthPair({
    googleClientId: "synthetic-desktop-client-id-alpha",
    googleClientSecret: "<replace-me-secret>",
  });
  assert.equal(angleBracket.ok, false);
  assert.ok(!angleBracket.error?.includes("replace-me"));
});

test("resolveBundledGoogleOAuth handles env override, disable flag, packaged resource, and rejects symlinks/malformed JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "davecal-bundled-oauth-"));
  try {
    const resourcesDir = path.join(tmpDir, "Resources");
    fs.mkdirSync(resourcesDir, { recursive: true });
    const resourceFile = path.join(resourcesDir, BUNDLED_OAUTH_FILENAME);
    fs.writeFileSync(
      resourceFile,
      JSON.stringify({
        version: 1,
        googleClientId: "resource-bundled-client-id-123",
        googleClientSecret: "resource-bundled-secret-456",
      }),
      "utf8",
    );

    // 1. Packaged app reads Contents/Resources/bundled-oauth.json cleanly.
    const fromResource = resolveBundledGoogleOAuth({
      isPackaged: true,
      resourcesPath: resourcesDir,
      env: {},
    });
    assert.deepEqual(fromResource, {
      available: true,
      source: "resource",
      googleClientId: "resource-bundled-client-id-123",
      googleClientSecret: "resource-bundled-secret-456",
    });

    // 2. Unpackaged dev mode does not auto-load resource without explicit bundledFilePath or env.
    const unpackaged = resolveBundledGoogleOAuth({
      isPackaged: false,
      resourcesPath: resourcesDir,
      env: {},
    });
    assert.equal(unpackaged.available, false);
    assert.equal(unpackaged.source, "none");

    // 3. Env override takes precedence over packaged resource.
    const fromEnv = resolveBundledGoogleOAuth({
      isPackaged: true,
      resourcesPath: resourcesDir,
      env: {
        [BUNDLED_OAUTH_CLIENT_ID_ENV]: "env-bundled-client-id-999",
        [BUNDLED_OAUTH_CLIENT_SECRET_ENV]: "env-bundled-secret-888",
      },
    });
    assert.deepEqual(fromEnv, {
      available: true,
      source: "env",
      googleClientId: "env-bundled-client-id-999",
      googleClientSecret: "env-bundled-secret-888",
    });

    // 4. DAVECAL_DISABLE_BUNDLED_OAUTH=1 force-disables both env and packaged resource.
    const disabled = resolveBundledGoogleOAuth({
      isPackaged: true,
      resourcesPath: resourcesDir,
      env: {
        [DISABLE_BUNDLED_OAUTH_ENV]: "1",
        [BUNDLED_OAUTH_CLIENT_ID_ENV]: "env-bundled-client-id-999",
        [BUNDLED_OAUTH_CLIENT_SECRET_ENV]: "env-bundled-secret-888",
      },
    });
    assert.equal(disabled.available, false);
    assert.equal(disabled.source, "none");
    assert.equal(disabled.googleClientId, null);
    assert.equal(disabled.googleClientSecret, null);

    // 5. Wrong schema version or malformed JSON rejects safely.
    fs.writeFileSync(
      resourceFile,
      JSON.stringify({
        version: 2,
        googleClientId: "resource-bundled-client-id-123",
        googleClientSecret: "resource-bundled-secret-456",
      }),
      "utf8",
    );
    assert.equal(
      resolveBundledGoogleOAuth({ isPackaged: true, resourcesPath: resourcesDir, env: {} }).available,
      false,
    );

    // 6. Symlinked resource file is rejected.
    const targetOutside = path.join(tmpDir, "outside.json");
    fs.writeFileSync(
      targetOutside,
      JSON.stringify({
        version: 1,
        googleClientId: "outside-bundled-client-id-123",
        googleClientSecret: "outside-bundled-secret-456",
      }),
      "utf8",
    );
    fs.unlinkSync(resourceFile);
    fs.symlinkSync(targetOutside, resourceFile);
    assert.equal(
      resolveBundledGoogleOAuth({ isPackaged: true, resourcesPath: resourcesDir, env: {} }).available,
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveEffectiveLocalOAuth enforces custom > bundled > none and keeps bundled available when skipOAuth=true", () => {
  const bundled = {
    available: true,
    source: "resource" as const,
    googleClientId: "bundled-desktop-client-id-123",
    googleClientSecret: "bundled-desktop-secret-456",
  };
  const unavailable = {
    available: false,
    source: "none" as const,
    googleClientId: null,
    googleClientSecret: null,
  };

  // Custom BYO credentials override bundled OAuth.
  const customWins = resolveEffectiveLocalOAuth({
    customLocal: {
      googleClientId: "custom-byo-client-id-12345",
      googleClientSecret: "custom-byo-secret-67890",
      skipOAuth: false,
    },
    bundledOAuth: bundled,
  });
  assert.deepEqual(customWins, {
    available: true,
    source: "custom",
    googleClientId: "custom-byo-client-id-12345",
    googleClientSecret: "custom-byo-secret-67890",
  });

  // Even when user clicked "Open Empty Local Calendar" (skipOAuth=true), bundled OAuth stays wired.
  const skipUsesBundled = resolveEffectiveLocalOAuth({
    customLocal: {
      googleClientId: null,
      googleClientSecret: null,
      skipOAuth: true,
    },
    bundledOAuth: bundled,
  });
  assert.deepEqual(skipUsesBundled, {
    available: true,
    source: "bundled",
    googleClientId: "bundled-desktop-client-id-123",
    googleClientSecret: "bundled-desktop-secret-456",
  });

  // Without bundled OAuth, skipOAuth=true leaves OAuth unconfigured.
  const noneAvailable = resolveEffectiveLocalOAuth({
    customLocal: {
      googleClientId: null,
      googleClientSecret: null,
      skipOAuth: true,
    },
    bundledOAuth: unavailable,
  });
  assert.deepEqual(noneAvailable, {
    available: false,
    source: "none",
    googleClientId: null,
    googleClientSecret: null,
  });
});

test("buildGoogleOAuthUrl omits include_granted_scopes for Desktop OAuth clients while preserving PKCE S256", () => {
  const desktopUrl = new URL(
    buildGoogleOAuthUrl({
      clientId: "synthetic-desktop-client-id-alpha",
      redirectUri: "http://localhost:3141/api/accounts/oauth/callback",
      state: "state-token-123",
      codeVerifier: "verifier-token-1234567890",
      includeGrantedScopes: false,
    }),
  );
  assert.equal(desktopUrl.searchParams.get("client_id"), "synthetic-desktop-client-id-alpha");
  assert.equal(desktopUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok((desktopUrl.searchParams.get("code_challenge") ?? "").length >= 32);
  assert.equal(desktopUrl.searchParams.has("include_granted_scopes"), false);

  const webUrl = new URL(
    buildGoogleOAuthUrl({
      clientId: "synthetic-web-client-id-alpha",
      redirectUri: "https://calendar.example.com/api/accounts/oauth/callback",
      state: "state-token-456",
      codeVerifier: "verifier-token-1234567890",
    }),
  );
  assert.equal(webUrl.searchParams.get("include_granted_scopes"), "true");
});

test("verifyRetainedRefreshTokenForAccount distinguishes invalid_grant from transient 503 without mutating DB", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = Buffer.alloc(32, 7).toString("base64");
  try {
    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-reconnect-1",
      email: "reconnect@example.com",
      displayName: "Reconnect User",
      refreshToken: "initial-refresh-token-from-old-client",
      envelopeKey,
    });
    await db.query(`UPDATE accounts SET sync_error = 'prior sync failure' WHERE id = $1`, [
      account.id,
    ]);

    // 1. Confirmed credential rejection (invalid_grant) -> advises revoking access, DB stays untouched.
    await assert.rejects(
      () =>
        verifyRetainedRefreshTokenForAccount(db, {
          googleSub: "sub-reconnect-1",
          email: "reconnect@example.com",
          clientId: "new-bundled-client-id-123",
          clientSecret: "new-bundled-secret-456",
          envelopeKey,
          fetchFn: async () =>
            new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
        }),
      (err: unknown) =>
        err instanceof OAuthExchangeError && /Revoke prior davecal access/i.test(err.message),
    );

    // 2. Transient 503 outage -> advises retry (not revoking access), DB stays untouched.
    await assert.rejects(
      () =>
        verifyRetainedRefreshTokenForAccount(db, {
          googleSub: "sub-reconnect-1",
          email: "reconnect@example.com",
          clientId: "new-bundled-client-id-123",
          clientSecret: "new-bundled-secret-456",
          envelopeKey,
          fetchFn: async () =>
            new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            }),
        }),
      (err: unknown) =>
        err instanceof OAuthExchangeError &&
        /retry/i.test(err.message) &&
        !/revoke/i.test(err.message),
    );

    // Verify account sync_error and token_version were not mutated by failed validation.
    const accRow = await db.query<{ sync_error: string | null }>(
      `SELECT sync_error FROM accounts WHERE id = $1`,
      [account.id],
    );
    const credRow = await db.query<{ token_version: string }>(
      `SELECT token_version::text AS token_version FROM account_credentials WHERE account_id = $1`,
      [account.id],
    );
    assert.equal(accRow.rows[0]?.sync_error, "prior sync failure");
    assert.equal(credRow.rows[0]?.token_version, "1");

    // 3. Valid token under same client succeeds and returns optional rotated refresh token.
    const okRes = await verifyRetainedRefreshTokenForAccount(db, {
      googleSub: "sub-reconnect-1",
      email: "reconnect@example.com",
      clientId: "same-client-id-123",
      clientSecret: "same-client-secret-456",
      envelopeKey,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            access_token: "fresh-access-token",
            refresh_token: "rotated-refresh-token",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    assert.equal(okRes.rotatedRefreshToken, "rotated-refresh-token");
  } finally {
    await db.close();
  }
});
