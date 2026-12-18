import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import {
  KEYCHAIN_APP_ORIGIN_ACCOUNT,
  KEYCHAIN_APP_URL_ACCOUNT,
  KEYCHAIN_DESKTOP_CONFIG_ACCOUNT,
  KEYCHAIN_OWNER_SECRET_ACCOUNT,
  KEYCHAIN_SERVICE,
  readKeychainPassword,
  resolveDesktopCredentials,
  resolveKeychainService,
  type CommandRunner,
} from "../electron/credentials";
import {
  buildLocalEmbeddedServerEnv,
  clearLocalCustomOAuthConfig,
  KEYCHAIN_STANDALONE_CONFIG_ACCOUNT,
  resolveStandaloneDesktopConfig,
  restoreUnconfiguredModeConfig,
  saveCloudModeConfig,
  saveLocalModeConfig,
  STANDALONE_CONFIG_FILENAME,
  type SafeStorageAdapter,
} from "../electron/standalone-config";
import { decryptRefreshToken, encryptRefreshToken } from "../src/server/vault/crypto";

function createFakeKeychainRunner(options?: {
  initial?: Record<string, string>;
  readMode?: "normal" | "denied" | "cancelled" | "empty-all";
  writeMode?: "normal" | "denied";
}) {
  const store = new Map<string, string>(Object.entries(options?.initial ?? {}));
  let readMode = options?.readMode ?? "normal";
  let writeMode = options?.writeMode ?? "normal";
  const calls: Array<{ bin: string; args: string[]; service?: string; account?: string }> = [];
  let writeCount = 0;

  const runner: CommandRunner = async (bin, args, execOpts) => {
    if (args[0] === "find-generic-password") {
      const svc = args[args.indexOf("-s") + 1];
      const acct = args[args.indexOf("-a") + 1];
      calls.push({ bin, args, service: svc, account: acct });

      if (readMode === "denied") {
        return {
          exitCode: 36,
          stdout: "",
          stderr: "User interaction is not allowed (-25308)",
          timedOut: false,
        };
      }
      if (readMode === "cancelled") {
        return {
          exitCode: 128,
          stdout: "",
          stderr: "User canceled (-128)",
          timedOut: false,
        };
      }
      if (readMode === "empty-all") {
        return { exitCode: 0, stdout: "\n", stderr: "", timedOut: false };
      }

      const key = `${svc}\0${acct}`;
      const val = store.has(key) ? store.get(key) : store.get(acct);
      if (val === undefined) {
        return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
      }
      return { exitCode: 0, stdout: `${val}\n`, stderr: "", timedOut: false };
    }

    if (args[0] === "-i" && execOpts?.stdin) {
      writeCount += 1;
      const match = /add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)/i.exec(execOpts.stdin);
      assert.ok(match, "Expected well-formed security -i hex write command");
      const svc = match[1];
      const acct = match[2];
      calls.push({ bin, args, service: svc, account: acct });

      if (writeMode === "denied") {
        return {
          exitCode: 36,
          stdout: "",
          stderr: "User interaction is not allowed (-25308)",
          timedOut: false,
        };
      }
      const decoded = Buffer.from(match[3], "hex").toString("utf8");
      store.set(`${svc}\0${acct}`, decoded);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }

    calls.push({ bin, args });
    return { exitCode: 1, stdout: "", stderr: "unexpected command", timedOut: false };
  };

  return {
    runner,
    store,
    calls,
    getWriteCount: () => writeCount,
    setReadMode: (m: "normal" | "denied" | "cancelled" | "empty-all") => {
      readMode = m;
    },
    setWriteMode: (m: "normal" | "denied") => {
      writeMode = m;
    },
  };
}

function createFakeSafeStorage(initialAvailable = true) {
  let available = initialAvailable;
  const adapter: SafeStorageAdapter = {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => {
      if (!available) throw new Error("safeStorage unavailable");
      const raw = Buffer.from(plainText, "utf8");
      const out = Buffer.alloc(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        out[i] = raw[i] ^ 0x5a;
      }
      return out;
    },
    decryptString: (encrypted: Buffer) => {
      if (!available) throw new Error("safeStorage unavailable");
      const out = Buffer.alloc(encrypted.length);
      for (let i = 0; i < encrypted.length; i += 1) {
        out[i] = encrypted[i] ^ 0x5a;
      }
      return out.toString("utf8");
    },
  };
  return {
    adapter,
    setAvailable: (v: boolean) => {
      available = v;
    },
  };
}

test("credentials.ts honors DAVECAL_KEYCHAIN_SERVICE override and enforces origin-only env constraints", async () => {
  assert.equal(resolveKeychainService({ env: {} }), KEYCHAIN_SERVICE);
  assert.equal(
    resolveKeychainService({ env: { DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.isolated" } }),
    "com.example.davecal.isolated",
  );
  assert.equal(
    resolveKeychainService({
      service: "com.example.davecal.explicit",
      env: { DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.isolated" },
    }),
    "com.example.davecal.explicit",
  );

  const kc = createFakeKeychainRunner({
    initial: {
      [`com.example.davecal.isolated\0${KEYCHAIN_DESKTOP_CONFIG_ACCOUNT}`]: JSON.stringify({
        version: 1,
        appUrl: "https://calendar.example.com",
        origin: "https://calendar.example.com",
        ownerSecret: "cloud-owner-secret-value-1234567890",
      }),
    },
  });

  const readRes = await readKeychainPassword(KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, {
    env: { DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.isolated" },
    runner: kc.runner,
  });
  assert.equal(readRes.status, "found");
  assert.equal(kc.calls[0]?.service, "com.example.davecal.isolated");

  // Origin-only env override must reject stored credentials bound to a different origin.
  const mismatch = await resolveDesktopCredentials({
    env: {
      DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.isolated",
      DAVECAL_APP_ORIGIN: "https://other.example.com",
    },
    runner: kc.runner,
    allowOnePasswordFallback: false,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.recoveryRequired, true);
  assert.equal(mismatch.ownerSecret, null);

  // Matching origin-only env override succeeds.
  const matched = await resolveDesktopCredentials({
    env: {
      DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.isolated",
      DAVECAL_APP_ORIGIN: "https://calendar.example.com",
    },
    runner: kc.runner,
    allowOnePasswordFallback: false,
  });
  assert.equal(matched.ok, true);
  assert.equal(matched.origin, "https://calendar.example.com");

  // Secret-only legacy Keychain entry succeeds when DAVECAL_APP_ORIGIN matches default localhost:3141,
  // and still rejects non-default origins.
  const localhostOnlyKc = createFakeKeychainRunner({
    initial: {
      [`com.example.davecal.localonly\0${KEYCHAIN_OWNER_SECRET_ACCOUNT}`]:
        "local-only-owner-secret-value-1234567890",
    },
  });
  const localOriginMatch = await resolveDesktopCredentials({
    env: {
      DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.localonly",
      DAVECAL_APP_ORIGIN: "http://localhost:3141",
    },
    runner: localhostOnlyKc.runner,
    allowOnePasswordFallback: false,
  });
  assert.equal(localOriginMatch.ok, true);
  assert.equal(localOriginMatch.origin, "http://localhost:3141");

  const localOriginMismatch = await resolveDesktopCredentials({
    env: {
      DAVECAL_KEYCHAIN_SERVICE: "com.example.davecal.localonly",
      DAVECAL_APP_ORIGIN: "https://other.example.com",
    },
    runner: localhostOnlyKc.runner,
    allowOnePasswordFallback: false,
  });
  assert.equal(localOriginMismatch.ok, false);
  assert.equal(localOriginMismatch.recoveryRequired, true);
});

test("first boot auto-generates and persists stable local secrets whose envelope key works with vault crypto", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-first-"));
  try {
    const kc = createFakeKeychainRunner();
    const service = "com.example.davecal.firstboot";

    const first = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
    });
    assert.equal(first.ok, true);
    assert.equal(first.mode, "unconfigured");
    assert.equal(first.source, "generated");
    assert.equal(first.storageBackend, "keychain");
    assert.ok(first.localSecrets);
    assert.ok(first.localSecrets.ownerSecret.length >= 43);
    assert.ok(first.localSecrets.cronSecret.length >= 43);
    assert.equal(Buffer.from(first.localSecrets.envelopeKey, "base64").length, 32);

    // Prove the generated envelopeKey works directly with production AES-256-GCM crypto.
    const encrypted = encryptRefreshToken(
      "refresh-token-fixture-value",
      first.localSecrets.envelopeKey,
      "google-sub-12345",
    );
    const decrypted = decryptRefreshToken(
      encrypted,
      first.localSecrets.envelopeKey,
      "google-sub-12345",
    );
    assert.equal(decrypted, "refresh-token-fixture-value");

    // Subsequent boot reads the exact same secrets without rotating localEnvelopeKey.
    const second = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
    });
    assert.equal(second.ok, true);
    assert.equal(second.mode, "unconfigured");
    assert.equal(second.source, "standalone-keychain");
    assert.deepEqual(second.localSecrets, first.localSecrets);
    assert.equal(kc.getWriteCount(), 1);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("concurrent initial resolveStandaloneDesktopConfig calls serialize and never generate divergent keys", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-concurrent-"));
  try {
    const kc = createFakeKeychainRunner();
    const service = "com.example.davecal.concurrent";

    const [a, b, c] = await Promise.all([
      resolveStandaloneDesktopConfig({ env: {}, userDataDir, service, runner: kc.runner }),
      resolveStandaloneDesktopConfig({ env: {}, userDataDir, service, runner: kc.runner }),
      resolveStandaloneDesktopConfig({ env: {}, userDataDir, service, runner: kc.runner }),
    ]);

    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(c.ok, true);
    assert.deepEqual(b.localSecrets, a.localSecrets);
    assert.deepEqual(c.localSecrets, a.localSecrets);
    assert.equal(kc.getWriteCount(), 1);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("denied, cancelled, empty, or incomplete Keychain records require recovery and perform zero writes", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-recovery-"));
  try {
    const service = "com.example.davecal.recovery";

    // 1. Denied Keychain read.
    const deniedKc = createFakeKeychainRunner({ readMode: "denied" });
    const denied = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: deniedKc.runner,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.recoveryRequired, true);
    assert.equal(denied.vaultStatus, "denied");
    assert.equal(denied.localSecrets, null);
    assert.equal(deniedKc.getWriteCount(), 0);
    assert.equal(existsSync(path.join(userDataDir, STANDALONE_CONFIG_FILENAME)), false);

    // 2. Cancelled Keychain read.
    const cancelledKc = createFakeKeychainRunner({ readMode: "cancelled" });
    const cancelled = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: cancelledKc.runner,
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.recoveryRequired, true);
    assert.equal(cancelled.vaultStatus, "cancelled");
    assert.equal(cancelledKc.getWriteCount(), 0);

    // 3. Empty Keychain item (exitCode 0 with empty stdout).
    const emptyKc = createFakeKeychainRunner({ readMode: "empty-all" });
    const emptyRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: emptyKc.runner,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.recoveryRequired, true);
    assert.equal(emptyRes.vaultStatus, "error");
    assert.equal(emptyKc.getWriteCount(), 0);

    // 4. Incomplete legacy Keychain record (URL present without secret).
    const partialUrlKc = createFakeKeychainRunner({
      initial: {
        [`${service}\0${KEYCHAIN_APP_URL_ACCOUNT}`]: "https://calendar.example.com",
      },
    });
    const partialRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: partialUrlKc.runner,
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.recoveryRequired, true);
    assert.equal(partialRes.vaultStatus, "error");
    assert.equal(partialUrlKc.getWriteCount(), 0);

    // 5. Incomplete legacy Keychain record (origin present without secret).
    const partialOriginKc = createFakeKeychainRunner({
      initial: {
        [`${service}\0${KEYCHAIN_APP_ORIGIN_ACCOUNT}`]: "https://calendar.example.com",
      },
    });
    const partialOriginRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: partialOriginKc.runner,
    });
    assert.equal(partialOriginRes.ok, false);
    assert.equal(partialOriginRes.recoveryRequired, true);
    assert.equal(partialOriginKc.getWriteCount(), 0);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("legacy Keychain entries map automatically to cloud mode without onboarding", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-legacy-"));
  try {
    const service = "com.example.davecal.legacy";

    // Atomic DAVECAL_DESKTOP_CONFIG -> cloud mode.
    const atomicKc = createFakeKeychainRunner({
      initial: {
        [`${service}\0${KEYCHAIN_DESKTOP_CONFIG_ACCOUNT}`]: JSON.stringify({
          version: 1,
          appUrl: "https://calendar.example.com/",
          origin: "https://calendar.example.com",
          ownerSecret: "legacy-cloud-owner-secret-1234567890",
        }),
      },
    });
    const atomicRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: atomicKc.runner,
    });
    assert.equal(atomicRes.ok, true);
    assert.equal(atomicRes.mode, "cloud");
    assert.equal(atomicRes.source, "keychain");
    assert.equal(atomicRes.appUrl, "https://calendar.example.com");
    assert.equal(atomicRes.ownerSecret, "legacy-cloud-owner-secret-1234567890");
    assert.equal(atomicKc.getWriteCount(), 0);

    // Individual legacy Keychain items (URL + origin + secret) -> cloud mode.
    const splitKc = createFakeKeychainRunner({
      initial: {
        [`${service}\0${KEYCHAIN_APP_URL_ACCOUNT}`]: "https://cal2.example.com",
        [`${service}\0${KEYCHAIN_APP_ORIGIN_ACCOUNT}`]: "https://cal2.example.com",
        [`${service}\0${KEYCHAIN_OWNER_SECRET_ACCOUNT}`]: "legacy-split-owner-secret-1234567890",
      },
    });
    const splitRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: splitKc.runner,
    });
    assert.equal(splitRes.ok, true);
    assert.equal(splitRes.mode, "cloud");
    assert.equal(splitRes.source, "keychain-legacy");
    assert.equal(splitRes.appUrl, "https://cal2.example.com");

    // Secret-only legacy Keychain item -> loopback localhost:3141 cloud/external mode.
    const loopbackKc = createFakeKeychainRunner({
      initial: {
        [`${service}\0${KEYCHAIN_OWNER_SECRET_ACCOUNT}`]: "legacy-loopback-owner-secret-1234567890",
      },
    });
    const loopbackRes = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: loopbackKc.runner,
    });
    assert.equal(loopbackRes.ok, true);
    assert.equal(loopbackRes.mode, "cloud");
    assert.equal(loopbackRes.appUrl, "http://localhost:3141");
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("saveLocalModeConfig and saveCloudModeConfig validate inputs and preserve all local secrets across local -> cloud -> local switches", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-switch-"));
  try {
    const kc = createFakeKeychainRunner();
    const service = "com.example.davecal.switch";

    const init = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
    });
    assert.equal(init.ok, true);
    const originalSecrets = init.localSecrets!;

    // Reject placeholder and partial OAuth inputs.
    const placeholderFail = await saveLocalModeConfig(
      {
        googleClientId: "<YOUR_GOOGLE_CLIENT_ID>",
        googleClientSecret: "local-google-oauth-secret-fixture",
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(placeholderFail.ok, false);

    const partialFail = await saveLocalModeConfig(
      { googleClientId: "local-client-id.apps.googleusercontent.com" },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(partialFail.ok, false);

    // Save skipOAuth local mode first.
    const skipped = await saveLocalModeConfig(
      { skipOAuth: true, preferredPort: 3145 },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(skipped.ok, true);
    assert.equal(skipped.config?.mode, "local");
    assert.equal(skipped.config?.local?.skipOAuth, true);
    assert.equal(skipped.config?.local?.preferredPort, 3145);
    assert.deepEqual(skipped.config?.localSecrets, originalSecrets);

    const skipEnv = buildLocalEmbeddedServerEnv({
      localSecrets: skipped.config!.localSecrets!,
      local: skipped.config!.local!,
      port: 3145,
      userDataDir,
    });
    assert.equal(skipEnv.DAVECAL_PGLITE_DIR, path.join(userDataDir, "pglite"));
    assert.equal(skipEnv.DAVECAL_DISABLE_LOCAL_VAULT, "1");
    assert.equal(skipEnv.DATABASE_URL, "");
    assert.equal(skipEnv.GOOGLE_REDIRECT_URI, "");
    assert.equal(skipEnv.DAVECAL_APP_ORIGIN, "http://localhost:3145");
    assert.equal(skipEnv.GOOGLE_CLIENT_ID, "");
    assert.equal(skipEnv.GOOGLE_CLIENT_SECRET, "");

    // Save BYO Google OAuth local mode.
    const byoLocal = await saveLocalModeConfig(
      {
        googleClientId: "local-client-id.apps.googleusercontent.com",
        googleClientSecret: "local-google-oauth-secret-fixture",
        preferredPort: 3141,
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(byoLocal.ok, true);
    assert.equal(byoLocal.config?.local?.skipOAuth, false);
    assert.equal(
      byoLocal.config?.local?.googleClientId,
      "local-client-id.apps.googleusercontent.com",
    );
    assert.deepEqual(byoLocal.config?.localSecrets, originalSecrets);

    const oauthEnv = buildLocalEmbeddedServerEnv({
      localSecrets: byoLocal.config!.localSecrets!,
      local: byoLocal.config!.local!,
      port: 3141,
      userDataDir,
    });
    assert.equal(oauthEnv.GOOGLE_CLIENT_ID, "local-client-id.apps.googleusercontent.com");
    assert.equal(oauthEnv.GOOGLE_CLIENT_SECRET, "local-google-oauth-secret-fixture");

    // Reject invalid cloud URL or short/placeholder owner secret.
    assert.equal(
      (
        await saveCloudModeConfig(
          { appUrl: "http://remote.example.com", ownerSecret: "valid-cloud-owner-secret-123456" },
          { env: {}, userDataDir, service, runner: kc.runner },
        )
      ).ok,
      false,
    );
    assert.equal(
      (
        await saveCloudModeConfig(
          { appUrl: "https://remote.example.com", ownerSecret: "too-short" },
          { env: {}, userDataDir, service, runner: kc.runner },
        )
      ).ok,
      false,
    );

    // Switch local -> cloud and confirm localSecrets remain intact.
    const cloudSaved = await saveCloudModeConfig(
      {
        appUrl: "https://remote.example.com/",
        ownerSecret: "valid-cloud-owner-secret-1234567890",
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(cloudSaved.ok, true);
    assert.equal(cloudSaved.config?.mode, "cloud");
    assert.equal(cloudSaved.config?.appUrl, "https://remote.example.com");
    assert.deepEqual(cloudSaved.config?.localSecrets, originalSecrets);

    // Switch cloud -> local and confirm original localSecrets & envelopeKey survive across restarts.
    const backToLocal = await saveLocalModeConfig(
      {
        googleClientId: "local-client-id.apps.googleusercontent.com",
        googleClientSecret: "local-google-oauth-secret-fixture",
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(backToLocal.ok, true);
    assert.deepEqual(backToLocal.config?.localSecrets, originalSecrets);

    const reloaded = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
    });
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.mode, "local");
    assert.deepEqual(reloaded.localSecrets, originalSecrets);
    assert.equal(reloaded.cloud?.appUrl, "https://remote.example.com");
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("0600 fallback file with optional safeStorage sealing stays authoritative after Keychain recovery and never overwrites unreadable files", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-fallback-"));
  try {
    const service = "com.example.davecal.fallback";
    const kc = createFakeKeychainRunner({ writeMode: "denied" });
    const safe = createFakeSafeStorage(true);

    // Initial Keychain write fails -> atomically creates 0600 sealed fallback file.
    const first = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
      safeStorage: safe.adapter,
    });
    assert.equal(first.ok, true);
    assert.equal(first.storageBackend, "file");
    assert.ok(first.localSecrets);

    const filePath = path.join(userDataDir, STANDALONE_CONFIG_FILENAME);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const rawOnDisk = JSON.parse(readFileSync(filePath, "utf8")) as { sealed?: boolean };
    assert.equal(rawOnDisk.sealed, true);

    // Save local mode while Keychain is unavailable -> updates fallback file.
    const saved = await saveLocalModeConfig(
      { skipOAuth: true, preferredPort: 3150 },
      { env: {}, userDataDir, service, runner: kc.runner, safeStorage: safe.adapter },
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.storageBackend, "file");

    // Simulate Keychain later becoming writable AND holding a stale record:
    // the fallback file remains authoritative and never reverts to stale values.
    kc.setWriteMode("normal");
    kc.store.set(
      `${service}\0${KEYCHAIN_STANDALONE_CONFIG_ACCOUNT}`,
      JSON.stringify({
        version: 1,
        mode: "unconfigured",
        localSecrets: {
          ownerSecret: "stale-owner-secret-value-1234567890",
          envelopeKey: Buffer.alloc(32, 9).toString("base64"),
          cronSecret: "stale-cron-secret-value-1234567890",
        },
        local: {
          googleClientId: null,
          googleClientSecret: null,
          skipOAuth: false,
          preferredPort: 3141,
        },
        cloud: null,
      }),
    );

    const afterKeychainRecovery = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
      safeStorage: safe.adapter,
    });
    assert.equal(afterKeychainRecovery.ok, true);
    assert.equal(afterKeychainRecovery.storageBackend, "file");
    assert.equal(afterKeychainRecovery.mode, "local");
    assert.equal(afterKeychainRecovery.local?.preferredPort, 3150);
    assert.deepEqual(afterKeychainRecovery.localSecrets, first.localSecrets);

    // If safeStorage becomes temporarily unavailable, refuse to overwrite and require recovery.
    safe.setAvailable(false);
    const locked = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
      safeStorage: safe.adapter,
    });
    assert.equal(locked.ok, false);
    assert.equal(locked.recoveryRequired, true);
    assert.equal(locked.vaultStatus, "denied");

    // Restoring safeStorage recovers the original secrets untouched.
    safe.setAvailable(true);
    const restored = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
      safeStorage: safe.adapter,
    });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.localSecrets, first.localSecrets);

    // If encryptString fails while updating an ALREADY-sealed file, refuse to downgrade to plaintext.
    const sealedSnapshotBeforeFail = readFileSync(filePath, "utf8");
    const failingEncryptAdapter: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: () => {
        throw new Error("simulated encryption fault");
      },
      decryptString: (buf) => safe.adapter.decryptString(buf),
    };
    const downgradeAttempt = await saveLocalModeConfig(
      { skipOAuth: true, preferredPort: 3155 },
      {
        env: {},
        userDataDir,
        service,
        runner: kc.runner,
        safeStorage: failingEncryptAdapter,
      },
    );
    assert.equal(downgradeAttempt.ok, false);
    assert.equal(downgradeAttempt.recoveryRequired, true);
    assert.equal(readFileSync(filePath, "utf8"), sealedSnapshotBeforeFail);

    // Corrupt file on disk must also require recovery and never silently regenerate.
    chmodSync(filePath, 0o600);
    writeFileSync(filePath, "{corrupt-json", { encoding: "utf8", mode: 0o600 });
    const corrupt = await resolveStandaloneDesktopConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
      safeStorage: safe.adapter,
    });
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.recoveryRequired, true);
    assert.equal(readFileSync(filePath, "utf8"), "{corrupt-json");
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("ts.transpileModule emits plain Node ESM standalone-config.mjs that dynamically loads credentials.mjs", () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-esm-"));
  const userDataDir = path.join(workDir, "user-data");
  try {
    for (const fileName of ["credentials.ts", "standalone-config.ts"]) {
      const srcPath = path.resolve(process.cwd(), "electron", fileName);
      const sourceText = readFileSync(srcPath, "utf8");
      const result = ts.transpileModule(sourceText, {
        fileName: srcPath,
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          esModuleInterop: true,
          isolatedModules: true,
          strict: true,
          sourceMap: false,
          inlineSourceMap: false,
        },
      });
      const errors = (result.diagnostics ?? []).filter(
        (d) => d.category === ts.DiagnosticCategory.Error,
      );
      assert.equal(errors.length, 0, `Unexpected TS transpile errors in ${fileName}`);
      writeFileSync(
        path.join(workDir, fileName.replace(/\.ts$/, ".mjs")),
        result.outputText,
        "utf8",
      );
    }

    const script = `
      import { resolveStandaloneDesktopConfig, saveLocalModeConfig } from ${JSON.stringify(
        path.join(workDir, "standalone-config.mjs"),
      )};
      const store = new Map();
      const runner = async (_bin, args, opts) => {
        if (args[0] === "find-generic-password") {
          const acct = args[args.indexOf("-a") + 1];
          const val = store.get(acct);
          if (!val) return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
          return { exitCode: 0, stdout: val + "\\n", stderr: "", timedOut: false };
        }
        if (args[0] === "-i" && opts?.stdin) {
          const m = /add-generic-password -U -s (\\S+) -a (\\S+) -X ([0-9a-f]+)/i.exec(opts.stdin);
          store.set(m[2], Buffer.from(m[3], "hex").toString("utf8"));
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      };
      const init = await resolveStandaloneDesktopConfig({
        env: {},
        userDataDir: ${JSON.stringify(userDataDir)},
        service: "com.example.davecal.esm",
        runner,
      });
      const saved = await saveLocalModeConfig(
        { skipOAuth: true },
        { env: {}, userDataDir: ${JSON.stringify(userDataDir)}, service: "com.example.davecal.esm", runner },
      );
      console.log(JSON.stringify({
        initOk: init.ok,
        initMode: init.mode,
        savedOk: saved.ok,
        savedMode: saved.config?.mode,
        keyPreserved: init.localSecrets?.envelopeKey === saved.config?.localSecrets?.envelopeKey,
      }));
    `;

    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout.trim()) as {
      initOk: boolean;
      initMode: string;
      savedOk: boolean;
      savedMode: string;
      keyPreserved: boolean;
    };
    assert.deepEqual(parsed, {
      initOk: true,
      initMode: "unconfigured",
      savedOk: true,
      savedMode: "local",
      keyPreserved: true,
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("saveLocalModeConfig(useBundledOAuth) and clearLocalCustomOAuthConfig preserve active Cloud/Local mode and localSecrets", async () => {
  const userDataDir = mkdtempSync(path.join(tmpdir(), "davecal-sc-bundled-"));
  try {
    const kc = createFakeKeychainRunner();
    const service = "com.example.davecal.bundled";

    const init = await resolveStandaloneDesktopConfig({ env: {}, userDataDir, service, runner: kc.runner });
    assert.equal(init.ok, true);
    assert.ok(init.localSecrets);

    // 1. Save local mode with bundled OAuth (no custom credentials, skipOAuth=false).
    const bundledLocal = await saveLocalModeConfig(
      { useBundledOAuth: true, preferredPort: 3145 },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(bundledLocal.ok, true);
    assert.equal(bundledLocal.config?.mode, "local");
    assert.equal(bundledLocal.config?.local?.googleClientId, null);
    assert.equal(bundledLocal.config?.local?.googleClientSecret, null);
    assert.equal(bundledLocal.config?.local?.skipOAuth, false);
    assert.equal(bundledLocal.config?.local?.preferredPort, 3145);
    assert.deepEqual(bundledLocal.config?.localSecrets, init.localSecrets);

    // 2. Save custom local OAuth, then switch to Cloud mode (which preserves custom local OAuth).
    const customLocal = await saveLocalModeConfig(
      {
        googleClientId: "custom-local-client-id-abc",
        googleClientSecret: "custom-local-secret-def",
        preferredPort: 3145,
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(customLocal.ok, true);
    assert.equal(customLocal.config?.local?.googleClientId, "custom-local-client-id-abc");

    const cloudSaved = await saveCloudModeConfig(
      {
        appUrl: "https://calendar.example.com",
        ownerSecret: "cloud-owner-secret-value-1234567890",
      },
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(cloudSaved.ok, true);
    assert.equal(cloudSaved.config?.mode, "cloud");
    assert.equal(cloudSaved.config?.local?.googleClientId, "custom-local-client-id-abc");

    // 3. Clearing custom OAuth while in Cloud mode must preserve mode === "cloud".
    const clearedInCloud = await clearLocalCustomOAuthConfig(
      {},
      { env: {}, userDataDir, service, runner: kc.runner },
    );
    assert.equal(clearedInCloud.ok, true);
    assert.equal(clearedInCloud.config?.mode, "cloud");
    assert.equal(clearedInCloud.config?.cloud?.origin, "https://calendar.example.com");
    assert.equal(clearedInCloud.config?.local?.googleClientId, null);
    assert.equal(clearedInCloud.config?.local?.googleClientSecret, null);
    assert.equal(clearedInCloud.config?.local?.skipOAuth, false);
    assert.deepEqual(clearedInCloud.config?.localSecrets, init.localSecrets);

    // 4. Restoring unconfigured mode on first-run failure preserves localSecrets cleanly.
    const revertedUnconfigured = await restoreUnconfiguredModeConfig({
      env: {},
      userDataDir,
      service,
      runner: kc.runner,
    });
    assert.equal(revertedUnconfigured.ok, true);
    assert.equal(revertedUnconfigured.config?.mode, "unconfigured");
    assert.deepEqual(revertedUnconfigured.config?.localSecrets, init.localSecrets);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
