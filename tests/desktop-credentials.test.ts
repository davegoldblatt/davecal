import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { scanFileContentForHygiene } from "../scripts/check-oss-hygiene";
import {
  buildKeychainWriteCommand,
  classifyOpResult,
  classifySecurityResult,
  exchangeOwnerSession,
  fetchProtectedReadEndpoint,
  KEYCHAIN_APP_ORIGIN_ACCOUNT,
  KEYCHAIN_APP_URL_ACCOUNT,
  KEYCHAIN_DESKTOP_CONFIG_ACCOUNT,
  KEYCHAIN_OWNER_SECRET_ACCOUNT,
  KEYCHAIN_SERVICE,
  parseOnePasswordItemJson,
  redactSecrets,
  resolveDesktopCredentials,
  resolveEffectiveDesktopEnv,
  syncKeychainFromOnePassword,
  syncOnePasswordFromKeychain,
  validateAppUrl,
  writeOnePasswordCredentials,
  type CommandExecutionOptions,
  type CommandResult,
  type CommandRunner,
} from "../electron/credentials";

test("validateAppUrl enforces https remotely, permits loopback http, and strips trailing slash/credentials", () => {
  const remote = validateAppUrl("https://cal.example.com/");
  assert.equal(remote.url, "https://cal.example.com");
  assert.equal(remote.origin, "https://cal.example.com");
  assert.equal(remote.isLoopback, false);

  const local = validateAppUrl("http://localhost:3141/");
  assert.equal(local.url, "http://localhost:3141");
  assert.equal(local.origin, "http://localhost:3141");
  assert.equal(local.isLoopback, true);

  assert.equal(validateAppUrl("http://127.0.0.1:3141").origin, "http://127.0.0.1:3141");
  assert.equal(validateAppUrl("http://[::1]:3141").origin, "http://[::1]:3141");

  assert.throws(() => validateAppUrl("http://cal.example.com"));
  assert.throws(() => validateAppUrl("https://user:pass@cal.example.com"));
  assert.throws(() => validateAppUrl("javascript:alert(1)"));
  assert.throws(() => validateAppUrl("   "));
});

test("redactSecrets replaces all configured secrets longest-first", () => {
  const out = redactSecrets(
    "Failed connecting with secret super-secret-token-123 and prefix super-secret",
    ["super-secret", "super-secret-token-123", null, undefined, "ab"],
  );
  assert.equal(
    out,
    "Failed connecting with secret [REDACTED] and prefix [REDACTED]",
  );
});

test("classifySecurityResult and classifyOpResult distinguish missing, cancelled, denied, and timeout", () => {
  assert.equal(
    classifySecurityResult({ exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false }),
    "missing",
  );
  assert.equal(
    classifySecurityResult({ exitCode: 128, stdout: "", stderr: "returned -128", timedOut: false }),
    "cancelled",
  );
  assert.equal(
    classifySecurityResult({ exitCode: 36, stdout: "", stderr: "User interaction is not allowed", timedOut: false }),
    "denied",
  );
  assert.equal(
    classifySecurityResult({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
    "timeout",
  );

  assert.equal(
    classifyOpResult({ exitCode: 1, stdout: "", stderr: "\"davecal\" isn't an item", timedOut: false }),
    "missing",
  );
  assert.equal(
    classifyOpResult({ exitCode: 1, stdout: "", stderr: "You are not currently signed in", timedOut: false }),
    "denied",
  );
  assert.equal(
    classifyOpResult({ exitCode: 1, stdout: "", stderr: "User cancelled biometric prompt", timedOut: false }),
    "cancelled",
  );
  assert.equal(
    classifyOpResult({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
    "timeout",
  );
});

test("buildKeychainWriteCommand hex-encodes secret for stdin and rejects oversized or unsafe tokens", () => {
  const cmd = buildKeychainWriteCommand(
    KEYCHAIN_SERVICE,
    KEYCHAIN_OWNER_SECRET_ACCOUNT,
    "s3cr3t!value",
  );
  assert.equal(
    cmd,
    `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_OWNER_SECRET_ACCOUNT} -X ${Buffer.from("s3cr3t!value", "utf8").toString("hex")}\n`,
  );
  assert.ok(!cmd.includes("s3cr3t!value"));

  assert.throws(() =>
    buildKeychainWriteCommand(KEYCHAIN_SERVICE, "bad account", "secret"),
  );
  assert.throws(() =>
    buildKeychainWriteCommand(KEYCHAIN_SERVICE, KEYCHAIN_OWNER_SECRET_ACCOUNT, "x".repeat(2500)),
  );
});

test("resolveDesktopCredentials rejects URL-only env override when stored secret origin differs", async () => {
  const runner: CommandRunner = async (_bin, args) => {
    const acct = args[args.indexOf("-a") + 1];
    if (acct === KEYCHAIN_OWNER_SECRET_ACCOUNT) {
      return { exitCode: 0, stdout: "local-secret\n", stderr: "", timedOut: false };
    }
    if (acct === KEYCHAIN_APP_URL_ACCOUNT) {
      return { exitCode: 0, stdout: "http://localhost:3141\n", stderr: "", timedOut: false };
    }
    if (acct === KEYCHAIN_APP_ORIGIN_ACCOUNT) {
      return { exitCode: 0, stdout: "http://localhost:3141\n", stderr: "", timedOut: false };
    }
    return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
  };

  const res = await resolveDesktopCredentials({
    env: { DAVECAL_APP_URL: "https://davecal.example.com" },
    runner,
  });

  assert.equal(res.ok, false);
  assert.equal(res.recoveryRequired, true);
  assert.equal(res.ownerSecret, null);
  assert.match(res.reason ?? "", /does not match/);
});

test("resolveDesktopCredentials rejects partial or mismatched Keychain records while supporting loopback-only owner secret", async () => {
  // Partial Keychain record (URL without origin) must fail.
  const partialRunner: CommandRunner = async (_bin, args) => {
    const acct = args[args.indexOf("-a") + 1];
    if (acct === KEYCHAIN_OWNER_SECRET_ACCOUNT) {
      return { exitCode: 0, stdout: "orphan-secret\n", stderr: "", timedOut: false };
    }
    if (acct === KEYCHAIN_APP_URL_ACCOUNT) {
      return { exitCode: 0, stdout: "https://cal.example.com\n", stderr: "", timedOut: false };
    }
    return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
  };
  const partialRes = await resolveDesktopCredentials({ env: {}, runner: partialRunner });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.recoveryRequired, true);
  assert.equal(partialRes.ownerSecret, null);
  assert.equal(partialRes.reason, "partial_or_unbound_credential");

  // Secret-only Keychain record is allowed strictly for default loopback localhost:3141, never for URL override.
  const localOnlyRunner: CommandRunner = async (_bin, args) => {
    const acct = args[args.indexOf("-a") + 1];
    if (acct === KEYCHAIN_OWNER_SECRET_ACCOUNT) {
      return { exitCode: 0, stdout: "loopback-local-secret\n", stderr: "", timedOut: false };
    }
    return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
  };
  const localOk = await resolveDesktopCredentials({ env: {}, runner: localOnlyRunner });
  assert.equal(localOk.ok, true);
  assert.equal(localOk.appUrl, "http://localhost:3141");
  assert.equal(localOk.ownerSecret, "loopback-local-secret");

  const remoteRejected = await resolveDesktopCredentials({
    env: { DAVECAL_APP_URL: "https://remote.example.com" },
    runner: localOnlyRunner,
  });
  assert.equal(remoteRejected.ok, false);
  assert.equal(remoteRejected.recoveryRequired, true);
});

test("resolveDesktopCredentials stops cleanly on cancelled Keychain without touching 1Password", async () => {
  const calls: Array<{ bin: string; args: string[] }> = [];
  const runner: CommandRunner = async (bin, args) => {
    calls.push({ bin, args });
    return { exitCode: 128, stdout: "", stderr: "User canceled (-128)", timedOut: false };
  };

  const res = await resolveDesktopCredentials({ env: {}, runner });
  assert.equal(res.ok, false);
  assert.equal(res.vaultStatus, "cancelled");
  assert.equal(res.recoveryRequired, true);
  assert.equal(calls.some((c) => c.bin.includes("op")), false);
});

test("resolveDesktopCredentials falls back to 1Password on missing Keychain and backfills via stdin without secrets in argv", async () => {
  const store = new Map<string, string>();
  const invocations: Array<{ bin: string; args: string[]; opts?: CommandExecutionOptions }> = [];

  const runner: CommandRunner = async (bin, args, opts) => {
    invocations.push({ bin, args, opts });
    if (bin.endsWith("security")) {
      if (args[0] === "find-generic-password") {
        const acct = args[args.indexOf("-a") + 1];
        const val = store.get(acct);
        if (!val) return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
        return { exitCode: 0, stdout: `${val}\n`, stderr: "", timedOut: false };
      }
      if (args[0] === "-i" && opts?.stdin) {
        const match = /add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)/i.exec(opts.stdin);
        assert.ok(match);
        store.set(match[2], Buffer.from(match[3], "hex").toString("utf8"));
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
    }
    if (bin.endsWith("op")) {
      assert.ok(args.includes("--account"));
      assert.equal(args[args.indexOf("--account") + 1], "my.1password.com");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "item-123",
          title: "davecal",
          fields: [
            { id: "url", label: "DAVECAL_APP_URL", type: "URL", value: "https://calendar.example.com/" },
            { id: "sec", label: "DAVECAL_OWNER_SECRET", type: "CONCEALED", value: "op-secret-999" },
          ],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
  };

  const first = await resolveDesktopCredentials({ env: {}, runner });
  assert.equal(first.ok, true);
  assert.equal(first.source, "onepassword");
  assert.equal(first.backfilledKeychain, true);
  assert.equal(first.appUrl, "https://calendar.example.com");
  assert.equal(first.origin, "https://calendar.example.com");
  assert.equal(first.ownerSecret, "op-secret-999");

  for (const inv of invocations) {
    assert.equal(inv.args.join(" ").includes("op-secret-999"), false);
  }

  // Subsequent launch now resolves directly from macOS Keychain.
  const second = await resolveDesktopCredentials({ env: {}, runner });
  assert.equal(second.ok, true);
  assert.equal(second.source, "keychain");
  assert.equal(second.ownerSecret, "op-secret-999");
});

test("resolveDesktopCredentials supports explicit atomic Keychain item with matching origin", async () => {
  const runner: CommandRunner = async (_bin, args) => {
    const acct = args[args.indexOf("-a") + 1];
    if (acct === KEYCHAIN_DESKTOP_CONFIG_ACCOUNT) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          appUrl: "https://cal.example.com",
          origin: "https://cal.example.com",
          ownerSecret: "legacy-secret",
        }),
        stderr: "",
        timedOut: false,
      };
    }
    return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
  };

  const okRes = await resolveDesktopCredentials({ env: {}, runner });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.source, "keychain");
  assert.equal(okRes.ownerSecret, "legacy-secret");

  const mismatchRes = await resolveDesktopCredentials({
    env: { DAVECAL_APP_URL: "https://other.example.com" },
    runner,
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.recoveryRequired, true);
});

test("writeOnePasswordCredentials refuses passkey/LOGIN items, preserves API Credential fields, and guards bidirectional sync", async () => {
  // 1. Refuse overwriting any item that carries a passkey or non-credential category.
  let passkeyEditAttempted = false;
  const passkeyRefused = await writeOnePasswordCredentials(
    {
      appUrl: "https://cal.example.com",
      origin: "https://cal.example.com",
      ownerSecret: "new-secret-abc",
    },
    {
      runner: async (bin, args) => {
        if (bin.endsWith("op") && args[1] === "get") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "op-passkey-id",
              title: "davecal",
              category: "LOGIN",
              fields: [{ id: "passkey", label: "passkey", type: "PASSKEY", value: "pk-data" }],
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (bin.endsWith("op") && args[1] === "edit") {
          passkeyEditAttempted = true;
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    },
  );
  assert.equal(passkeyRefused.ok, false);
  assert.equal(passkeyEditAttempted, false);
  assert.match(passkeyRefused.detail ?? "", /passkey/i);

  // 2. Allow editing dedicated API_CREDENTIAL item while preserving unrelated fields like DAVECAL_ENVELOPE_KEY.
  const captured: { editedPayload: Record<string, unknown> | null } = { editedPayload: null };
  const runner: CommandRunner = async (bin, args, opts): Promise<CommandResult> => {
    if (bin.endsWith("op") && args[1] === "get") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "op-item-id-1",
          title: "davecal",
          category: "API_CREDENTIAL",
          fields: [
            { id: "DAVECAL_ENVELOPE_KEY", label: "DAVECAL_ENVELOPE_KEY", type: "CONCEALED", value: "env-key-1" },
          ],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (bin.endsWith("op") && args[1] === "edit") {
      assert.equal(args[2], "op-item-id-1");
      assert.equal(opts?.stdin?.includes("new-secret-abc"), true);
      assert.equal(args.join(" ").includes("new-secret-abc"), false);
      captured.editedPayload = JSON.parse(opts!.stdin!) as Record<string, unknown>;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }
    return { exitCode: 1, stdout: "", stderr: "error", timedOut: false };
  };

  const writeRes = await writeOnePasswordCredentials(
    {
      appUrl: "https://cal.example.com",
      origin: "https://cal.example.com",
      ownerSecret: "new-secret-abc",
    },
    { runner },
  );
  assert.equal(writeRes.ok, true);
  assert.ok(captured.editedPayload);
  const fields = captured.editedPayload.fields as Array<{ label: string; value: string }>;
  assert.equal(fields.find((f) => f.label === "DAVECAL_ENVELOPE_KEY")?.value, "env-key-1");
  assert.equal(fields.find((f) => f.label === KEYCHAIN_OWNER_SECRET_ACCOUNT)?.value, "new-secret-abc");

  // Denied Keychain read must refuse overwriting 1Password.
  let opWriteAttempted = false;
  const syncBlocked = await syncOnePasswordFromKeychain({
    runner: async (bin) => {
      if (bin.endsWith("op")) opWriteAttempted = true;
      return { exitCode: 36, stdout: "", stderr: "interaction is not allowed", timedOut: false };
    },
  });
  assert.equal(syncBlocked.ok, false);
  assert.equal(syncBlocked.status, "denied");
  assert.equal(opWriteAttempted, false);

  // Denied 1Password read must refuse overwriting Keychain.
  let kcWriteAttempted = false;
  const kcBlocked = await syncKeychainFromOnePassword({
    runner: async (bin) => {
      if (bin.endsWith("security")) kcWriteAttempted = true;
      return { exitCode: 1, stdout: "", stderr: "not currently signed in", timedOut: false };
    },
  });
  assert.equal(kcBlocked.ok, false);
  assert.equal(kcBlocked.status, "denied");
  assert.equal(kcWriteAttempted, false);
});

test("parseOnePasswordItemJson ignores malformed JSON", () => {
  assert.equal(parseOnePasswordItemJson("not-json"), null);
  assert.equal(parseOnePasswordItemJson("{}"), null);
});

test("interrupted Keychain replacement preserves existing credential pair atomically and retry updates cleanly", async () => {
  const store = new Map<string, string>([
    [
      KEYCHAIN_DESKTOP_CONFIG_ACCOUNT,
      JSON.stringify({
        version: 1,
        appUrl: "https://old.example.com",
        origin: "https://old.example.com",
        ownerSecret: "old-secret",
      }),
    ],
  ]);
  let failKeychainWrite = true;
  let opAppUrl = "https://new.example.com";
  let opSecret = "new-secret";

  const runner: CommandRunner = async (bin, args, opts) => {
    if (bin.endsWith("security")) {
      if (args[0] === "find-generic-password") {
        const acct = args[args.indexOf("-a") + 1];
        const val = store.get(acct);
        if (!val) return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
        return { exitCode: 0, stdout: `${val}\n`, stderr: "", timedOut: false };
      }
      if (args[0] === "-i" && opts?.stdin) {
        if (failKeychainWrite) {
          return { exitCode: 1, stdout: "", stderr: "simulated crash mid-write", timedOut: false };
        }
        const match = /add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)/i.exec(opts.stdin);
        assert.ok(match);
        store.set(match[2], Buffer.from(match[3], "hex").toString("utf8"));
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
    }
    if (bin.endsWith("op")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "item-1",
          title: "davecal",
          category: "API_CREDENTIAL",
          fields: [
            { id: "url", label: "DAVECAL_APP_URL", type: "URL", value: opAppUrl },
            { id: "sec", label: "DAVECAL_OWNER_SECRET", type: "CONCEALED", value: opSecret },
          ],
        }),
        stderr: "",
        timedOut: false,
      };
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
  };

  // Failed replacement sync must leave the old bound pair intact, never mixed with new URL!
  const failedSync = await syncKeychainFromOnePassword({ runner });
  assert.equal(failedSync.ok, false);
  const afterFailOld = await resolveDesktopCredentials({ env: {}, runner });
  assert.equal(afterFailOld.ok, true);
  assert.equal(afterFailOld.appUrl, "https://old.example.com");
  assert.equal(afterFailOld.ownerSecret, "old-secret");

  // Retry succeeds atomically, binding new URL and new secret together.
  failKeychainWrite = false;
  const succeededSync = await syncKeychainFromOnePassword({ runner });
  assert.equal(succeededSync.ok, true);
  const afterSuccessNew = await resolveDesktopCredentials({
    env: { DAVECAL_APP_URL: "https://new.example.com" },
    runner,
  });
  assert.equal(afterSuccessNew.ok, true);
  assert.equal(afterSuccessNew.appUrl, "https://new.example.com");
  assert.equal(afterSuccessNew.ownerSecret, "new-secret");
});

test("exchangeOwnerSession verifies cookie via /api/auth/session, fails on 404/500/503 verification, and isolates bearer fallback", async () => {
  const cookieJar = new Map<string, string>();
  let serverMode: "cookie" | "redirect" | "unauthorized" | "notfound" = "cookie";
  let sessionVerifyStatus: 200 | 404 | 500 | 503 = 200;
  let lastBootstrapAuthHeader: string | undefined;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/auth/login" && req.method === "POST") {
      if (serverMode === "redirect") {
        res.writeHead(302, { Location: "https://evil.example.com/steal" });
        res.end();
        return;
      }
      if (serverMode === "unauthorized") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (serverMode === "notfound") {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const body = JSON.parse(raw) as { secret?: string };
        if (body.secret !== "valid-secret") {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, {
          "set-cookie": "davecal_session=sess-ok; HttpOnly; Path=/; SameSite=Lax",
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    if (reqUrl.pathname === "/api/auth/session") {
      if (sessionVerifyStatus !== 200) {
        res.writeHead(sessionVerifyStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "verify failed" }));
        return;
      }
      if ((req.headers.cookie ?? "").includes("davecal_session=sess-ok")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authenticated: true, authMethod: "cookie" }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }

    if (reqUrl.pathname === "/api/bootstrap" || reqUrl.pathname === "/api/deltas") {
      lastBootstrapAuthHeader = req.headers.authorization;
      const cookieHeader = req.headers.cookie ?? "";
      if (serverMode === "cookie" && cookieHeader.includes("davecal_session=sess-ok")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accounts: [], calendars: [], events: [], cursor: "1", serverTimeIso: new Date().toISOString() }));
        return;
      }
      if (serverMode === "notfound" && req.headers.authorization === "Bearer valid-secret") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const sessionFetch = async (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (init?.credentials === "include" && cookieJar.size > 0) {
      headers.set(
        "cookie",
        Array.from(cookieJar.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
      );
    }
    const resp = await fetch(input, { ...init, headers });
    const setCookie = resp.headers.get("set-cookie");
    if (setCookie) {
      const pair = setCookie.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) {
        cookieJar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    }
    return resp;
  };

  try {
    // 1. Cookie login & /api/auth/session verification without Bearer.
    serverMode = "cookie";
    sessionVerifyStatus = 200;
    const okRes = await exchangeOwnerSession({
      appUrl: baseUrl,
      ownerSecret: "valid-secret",
      fetchImpl: sessionFetch,
    });
    assert.equal(okRes.authenticated, true);
    assert.equal(okRes.mode, "cookie");
    assert.equal(okRes.status, 200);

    // 2. Non-2xx verification responses (404, 500, 503) MUST fail preserving status.
    for (const badStatus of [404, 500, 503] as const) {
      sessionVerifyStatus = badStatus;
      const badRes = await exchangeOwnerSession({
        appUrl: baseUrl,
        ownerSecret: "valid-secret",
        fetchImpl: sessionFetch,
      });
      assert.equal(badRes.authenticated, false);
      assert.equal(badRes.mode, "failed");
      assert.equal(badRes.status, badStatus);
    }
    sessionVerifyStatus = 200;

    // 3. Redirect on /api/auth/login must fail.
    cookieJar.clear();
    serverMode = "redirect";
    const redirRes = await exchangeOwnerSession({
      appUrl: baseUrl,
      ownerSecret: "valid-secret",
      fetchImpl: sessionFetch,
    });
    assert.equal(redirRes.authenticated, false);
    assert.equal(redirRes.mode, "failed");

    // 4. Unauthorized secret must fail.
    serverMode = "unauthorized";
    const unauthRes = await exchangeOwnerSession({
      appUrl: baseUrl,
      ownerSecret: "wrong",
      fetchImpl: sessionFetch,
    });
    assert.equal(unauthRes.authenticated, false);
    assert.equal(unauthRes.status, 401);

    // 5. 404 on /api/auth/login falls back to scoped bearer strictly on allowed read endpoints.
    serverMode = "notfound";
    const fallbackRes = await exchangeOwnerSession({
      appUrl: baseUrl,
      ownerSecret: "valid-secret",
      fetchImpl: sessionFetch,
    });
    assert.equal(fallbackRes.mode, "bearer-fallback");

    const bootstrapResp = await fetchProtectedReadEndpoint({
      appUrl: baseUrl,
      endpointPath: "/api/bootstrap",
      ownerSecret: "valid-secret",
      authMode: "bearer-fallback",
      fetchImpl: sessionFetch,
    });
    assert.equal(bootstrapResp.status, 200);
    assert.equal(lastBootstrapAuthHeader, "Bearer valid-secret");

    await assert.rejects(() =>
      fetchProtectedReadEndpoint({
        appUrl: baseUrl,
        endpointPath: "/api/events",
        ownerSecret: "valid-secret",
        authMode: "bearer-fallback",
        fetchImpl: sessionFetch,
      }),
    );
  } finally {
    server.close();
  }
});

test("resolveEffectiveDesktopEnv loads .env.local atomically in unpackaged dev without mixing partial process.env overrides", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "davecal-desktop-env-"));
  const dotEnvPath = path.join(dir, ".env.local");

  try {
    writeFileSync(
      dotEnvPath,
      'DAVECAL_OWNER_SECRET="dev$secret$from$file"\nDAVECAL_APP_URL=http://localhost:3141\nDAVECAL_APP_ORIGIN=http://localhost:3141\n',
      { mode: 0o600 },
    );

    // 1. When process.env has no desktop vars, .env.local supplies the bound desktop config without touching Keychain.
    const overlaid = resolveEffectiveDesktopEnv({ baseEnv: {}, dotEnvPath });
    const fromFile = await resolveDesktopCredentials({
      env: overlaid,
      runner: async () => {
        throw new Error("should not spawn Keychain when .env.local provides owner secret");
      },
    });
    assert.equal(fromFile.ok, true);
    assert.equal(fromFile.source, "env");
    assert.equal(fromFile.appUrl, "http://localhost:3141");
    assert.equal(fromFile.ownerSecret, "dev$secret$from$file");

    // 2. Partial process.env (URL without secret) takes atomic precedence and MUST NOT silently adopt .env.local's loopback secret!
    const partialBase = { DAVECAL_APP_URL: "https://remote.example.com" };
    const notMixed = resolveEffectiveDesktopEnv({ baseEnv: partialBase, dotEnvPath });
    assert.equal(notMixed.DAVECAL_OWNER_SECRET, undefined);
    const rejectedMix = await resolveDesktopCredentials({
      env: notMixed,
      allowOnePasswordFallback: false,
      runner: async () => ({ exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false }),
    });
    assert.equal(rejectedMix.ok, false);
    assert.equal(rejectedMix.ownerSecret, null);

    // 3. Packaged mode (dotEnvPath: null) ignores .env.local completely.
    const packagedEnv = resolveEffectiveDesktopEnv({ baseEnv: {}, dotEnvPath: null });
    assert.equal(packagedEnv.DAVECAL_OWNER_SECRET, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scanFileContentForHygiene catches private paths, unapproved domains, live URLs, and credentials while allowing legitimate fixtures", () => {
  const cleanSample = [
    'const icon = "icon_128x128@2x.png";',
    'const badCredUrl = "https://user:pass@cal.example.com";',
    'const guest = "alex@acme.example";',
    'const personal = "alex.personal@gmail.com";',
    'const meet = "https://meet.google.com/abc-defg-hij";',
  ].join("\n");
  assert.deepEqual(scanFileContentForHygiene("tests/sample.test.ts", cleanSample), []);

  const homePath = "/" + "Users/alice/project";
  const vercelHost = "https://my-calendar." + "vercel.app";
  const oauthSecret = "GOCSPX-" + "syntheticClientSecret123";
  const badMeet = "https://meet.google.com/" + "qrs-tuvw-xyz";
  const badEmail = "real.person" + "@" + "unapproved-corp.io";
  const dirtySample = [
    homePath,
    vercelHost,
    oauthSecret,
    badMeet,
    badEmail,
  ].join("\n");

  const hits = scanFileContentForHygiene("tests/dirty.test.ts", dirtySample);
  const categories = new Set(hits.map((h) => h.category));
  assert.equal(categories.has("local-home-path"), true);
  assert.equal(categories.has("live-deployment-url"), true);
  assert.equal(categories.has("credential-pattern"), true);
  assert.equal(categories.has("unapproved-meet-code"), true);
  assert.equal(categories.has("unapproved-email-domain"), true);
});
