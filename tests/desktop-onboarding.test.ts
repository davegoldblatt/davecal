import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import {
  buildLocalRedirectUri,
  formatDisplayDataDir,
  probeCloudServer,
  resolveExternalOnboardingUrl,
  resolveGoogleOAuthLaunchUrl,
  strictExchangeOwnerSession,
  validateCloudConnectInput,
  validateLocalOAuthInput,
} from "../electron/onboarding";
import { resolveUserDataDirOverride } from "../electron/user-data-path.mjs";

function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        origin,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function createCookieJarFetch() {
  let cookieHeader = "";
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers ?? {});
    if (init?.credentials === "include" && cookieHeader) {
      headers.set("cookie", cookieHeader);
    }
    const res = await fetch(input, { ...init, headers });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie && init?.credentials === "include") {
      cookieHeader = setCookie.split(";")[0] ?? "";
    }
    return res;
  };
}

test("resolveUserDataDirOverride prioritizes CLI flags over env and ignores empty values", () => {
  const fromSpaceFlag = resolveUserDataDirOverride(
    ["--foo", "--user-data-dir", "/tmp/isolated-profile"],
    { DAVECAL_USER_DATA_DIR: "/tmp/env-profile" },
  );
  assert.equal(fromSpaceFlag, path.resolve("/tmp/isolated-profile"));

  const fromEqualsFlag = resolveUserDataDirOverride(
    ["--user-data-dir=/tmp/eq-profile"],
    { DAVECAL_USER_DATA_DIR: "/tmp/env-profile" },
  );
  assert.equal(fromEqualsFlag, path.resolve("/tmp/eq-profile"));

  const fromEnv = resolveUserDataDirOverride(["--other"], {
    DAVECAL_USER_DATA_DIR: "  /tmp/env-profile  ",
  });
  assert.equal(fromEnv, path.resolve("/tmp/env-profile"));

  assert.equal(
    resolveUserDataDirOverride(["--user-data-dir", "--next-flag"], { DAVECAL_USER_DATA_DIR: "   " }),
    null,
  );
});

test("validateLocalOAuthInput and validateCloudConnectInput enforce bounds and never echo secrets", () => {
  const skipped = validateLocalOAuthInput({
    googleClientId: "",
    googleClientSecret: "",
    allowEmpty: true,
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.googleClientId, "");

  const badPlaceholder = validateLocalOAuthInput({
    googleClientId: "your-client-id.apps.googleusercontent.com",
    googleClientSecret: "secret-with-bad-value",
  });
  assert.equal(badPlaceholder.ok, false);
  assert.ok(!badPlaceholder.error?.includes("secret-with-bad-value"));

  const badSecretWhitespace = validateLocalOAuthInput({
    googleClientId: "valid-client-id-12345.apps.googleusercontent.com",
    googleClientSecret: "bad secret\nvalue",
  });
  assert.equal(badSecretWhitespace.ok, false);
  assert.ok(!badSecretWhitespace.error?.includes("bad secret"));

  const goodLocal = validateLocalOAuthInput({
    googleClientId: "  valid-client-id-12345.apps.googleusercontent.com  ",
    googleClientSecret: "  local-oauth-secret-98765  ",
  });
  assert.equal(goodLocal.ok, true);
  assert.equal(goodLocal.googleClientId, "valid-client-id-12345.apps.googleusercontent.com");
  assert.equal(goodLocal.googleClientSecret, "local-oauth-secret-98765");

  const insecureRemote = validateCloudConnectInput({
    appUrl: "http://calendar.example.com",
    ownerSecret: "very-long-owner-secret-value-123456",
  });
  assert.equal(insecureRemote.ok, false);
  assert.ok(!insecureRemote.error?.includes("very-long-owner-secret"));

  const shortSecret = validateCloudConnectInput({
    appUrl: "https://calendar.example.com/",
    ownerSecret: "short-secret",
  });
  assert.equal(shortSecret.ok, false);
  assert.ok(!shortSecret.error?.includes("short-secret"));

  const goodCloud = validateCloudConnectInput({
    appUrl: "https://calendar.example.com/",
    ownerSecret: "super-secure-owner-secret-value-999",
  });
  assert.equal(goodCloud.ok, true);
  assert.equal(goodCloud.origin, "https://calendar.example.com");
  assert.equal(goodCloud.appUrl, "https://calendar.example.com");
});

test("buildLocalRedirectUri, formatDisplayDataDir, and resolveExternalOnboardingUrl behave deterministically", () => {
  assert.equal(
    buildLocalRedirectUri("http://localhost:3141/"),
    "http://localhost:3141/api/accounts/oauth/callback",
  );
  assert.equal(
    formatDisplayDataDir("/tmp/demo-home/Library/Application Support/davecal/pglite", "/tmp/demo-home"),
    "~/Library/Application Support/davecal/pglite",
  );
  assert.equal(
    resolveExternalOnboardingUrl("google-cloud-console"),
    "https://console.cloud.google.com/apis/credentials",
  );
  assert.equal(resolveExternalOnboardingUrl("https://evil.example.com"), null);
});

test("probeCloudServer and strictExchangeOwnerSession reject unrelated 200 HTML/empty JSON sites and accept real auth", async () => {
  const ownerSecret = "test-owner-secret-abcdef-1234567890";

  // 1. Unrelated site returning 200 HTML everywhere must be rejected.
  const htmlSite = await startTestServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>Hello world</body></html>");
  });
  try {
    const res = await probeCloudServer({
      appUrl: htmlSite.origin,
      ownerSecret,
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(res.ok, false);

    const directRes = await strictExchangeOwnerSession({
      appUrl: htmlSite.origin,
      ownerSecret,
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.authenticated, false);
  } finally {
    await htmlSite.close();
  }

  // 2. Unrelated site returning 200 {} must be rejected.
  const emptyJsonSite = await startTestServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    const res = await strictExchangeOwnerSession({
      appUrl: emptyJsonSite.origin,
      ownerSecret,
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(res.ok, false);
    assert.equal(res.authenticated, false);
  } finally {
    await emptyJsonSite.close();
  }

  // 3. Valid davecal cookie auth flow succeeds and rejects wrong secret.
  const validServer = await startTestServer((req, res) => {
    if (req.url === "/api/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, db: "ok", driver: "pglite" }));
      return;
    }
    if (req.url === "/api/auth/login" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { secret?: string };
        if (parsed.secret !== ownerSecret) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid owner secret" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "davecal_session=valid-cookie; HttpOnly; Path=/",
        });
        res.end(JSON.stringify({ authenticated: true, next: "/" }));
      });
      return;
    }
    if (req.url === "/api/auth/session" && req.method === "GET") {
      const hasCookie = (req.headers.cookie ?? "").includes("davecal_session=valid-cookie");
      res.writeHead(hasCookie ? 200 : 401, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          hasCookie ? { authenticated: true, authMethod: "cookie" } : { authenticated: false },
        ),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const badRes = await probeCloudServer({
      appUrl: validServer.origin,
      ownerSecret: "wrong-owner-secret-abcdef-1234567890",
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error ?? "", /rejected/i);

    const okRes = await probeCloudServer({
      appUrl: validServer.origin,
      ownerSecret,
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.mode, "cookie");
  } finally {
    await validServer.close();
  }

  // 4. Legacy 404 /api/auth/login accepts valid Bearer /api/bootstrap and rejects non-davecal 404.
  const legacyServer = await startTestServer((req, res) => {
    if (req.url === "/api/bootstrap" && req.headers.authorization === `Bearer ${ownerSecret}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accounts: [], calendars: [], events: [], cursor: "0" }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found");
  });
  try {
    const okLegacy = await probeCloudServer({
      appUrl: legacyServer.origin,
      ownerSecret,
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(okLegacy.ok, true);
    assert.equal(okLegacy.mode, "bearer-fallback");

    const badLegacy = await probeCloudServer({
      appUrl: legacyServer.origin,
      ownerSecret: "wrong-legacy-secret-12345678901234",
      fetchImpl: createCookieJarFetch(),
    });
    assert.equal(badLegacy.ok, false);
  } finally {
    await legacyServer.close();
  }
});

test("resolveGoogleOAuthLaunchUrl mints handoff URL, falls back on 404/405, and rejects invalid responses", async () => {
  const ownerSecret = "handoff-owner-secret-abcdef-1234567890";

  const handoffServer = await startTestServer((req, res) => {
    if (req.url !== "/api/auth/desktop-handoff" || req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    const mode = req.headers.authorization;
    if (mode === `Bearer ${ownerSecret}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ handoffPath: "/api/auth/desktop-handoff?ticket=abc.sig123" }));
      return;
    }
    if (mode === "Bearer return-404-secret-1234567890") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (mode === "Bearer return-405-secret-1234567890") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (mode === "Bearer return-302-secret-1234567890") {
      res.writeHead(302, { location: "https://evil.example.com" });
      res.end();
      return;
    }
    if (mode === "Bearer return-bad-path-1234567890") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ handoffPath: "https://evil.example.com/steal?ticket=1" }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
  });

  try {
    // 1. Valid handoff ticket
    const minted = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      startPath: "/api/accounts/oauth/start?login_hint=user%40example.com",
      ownerSecret,
      fetchImpl: fetch,
    });
    assert.equal(minted.ok, true);
    assert.equal(minted.usedHandoff, true);
    assert.equal(minted.url, `${handoffServer.origin}/api/auth/desktop-handoff?ticket=abc.sig123`);

    // 2. Fallback on 404 and 405
    for (const secret of ["return-404-secret-1234567890", "return-405-secret-1234567890"]) {
      const fb = await resolveGoogleOAuthLaunchUrl({
        origin: handoffServer.origin,
        startPath: "/api/accounts/oauth/start",
        ownerSecret: secret,
        fetchImpl: fetch,
      });
      assert.equal(fb.ok, true);
      assert.equal(fb.usedHandoff, false);
      assert.equal(
        fb.url,
        `${handoffServer.origin}/login?next=%2Fapi%2Faccounts%2Foauth%2Fstart`,
      );
    }

    // 3. Fallback when ownerSecret is absent
    const noSecret = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      ownerSecret: null,
      fetchImpl: fetch,
    });
    assert.equal(noSecret.ok, true);
    assert.equal(noSecret.usedHandoff, false);

    // 4. Rejects 401, 302 redirect, off-origin handoffPath, and invalid startPath
    const unauth = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      ownerSecret: "wrong-secret-00000000000000000000",
      fetchImpl: fetch,
    });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.status, 401);

    const redir = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      ownerSecret: "return-302-secret-1234567890",
      fetchImpl: fetch,
    });
    assert.equal(redir.ok, false);

    const badPath = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      ownerSecret: "return-bad-path-1234567890",
      fetchImpl: fetch,
    });
    assert.equal(badPath.ok, false);

    const badStart = await resolveGoogleOAuthLaunchUrl({
      origin: handoffServer.origin,
      startPath: "//evil.example.com/api/accounts/oauth/start",
      ownerSecret,
      fetchImpl: fetch,
    });
    assert.equal(badStart.ok, false);
  } finally {
    await handoffServer.close();
  }
});
