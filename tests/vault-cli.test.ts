import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { GET as oauthStartGet } from "../src/app/api/accounts/oauth/start/route";
import { signSessionToken } from "../src/server/auth/token";
import {
  parseProvisionOAuthArgs,
  provisionGoogleOAuth,
} from "../scripts/provision-google-oauth";
import { parseEnvFile, runVaultCli, upsertEnvLocal } from "../scripts/vault";
import { createDbClient } from "../src/server/db/client";
import { upsertConnectedGoogleAccount } from "../src/server/google/oauth";
import { generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";
import { getKeychainSecret, setKeychainSecret } from "../src/server/vault/keychain";
import { getOnePasswordSecret, setOnePasswordSecrets } from "../src/server/vault/onepassword";
import { getRuntimeSecret, setDualVaultSecrets, verifyDualVaultParity } from "../src/server/vault";

function createFakeVaultTools(dir: string) {
  const opLog = path.join(dir, "op-invocations.jsonl");
  const secLog = path.join(dir, "sec-invocations.jsonl");
  const opState = path.join(dir, "op-state.json");
  const secState = path.join(dir, "sec-state.json");

  writeFileSync(opState, JSON.stringify({ fields: [] }));
  writeFileSync(secState, JSON.stringify({}));

  const opBin = path.join(dir, "op");
  const secBin = path.join(dir, "security");

  writeFileSync(
    opBin,
    `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opLog)}, JSON.stringify({ args, mode: process.env.FAKE_OP_MODE || "ok" }) + "\\n");

if (process.env.FAKE_OP_MODE === "hang") {
  setTimeout(() => {}, 60000);
  return;
}
if (process.env.FAKE_OP_MODE === "locked") {
  process.stderr.write("[ERROR] account is not currently signed in\\n");
  process.exit(1);
}

const accountIdx = args.indexOf("--account");
if (accountIdx === -1 || args[accountIdx + 1] !== "my.1password.com") {
  process.stderr.write("missing personal --account my.1password.com\\n");
  process.exit(2);
}

const statePath = ${JSON.stringify(opState)};
if (args[0] === "item" && args[1] === "get") {
  const item = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (!item.id) {
    process.stderr.write("isn't an item\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(item));
  process.exit(0);
}
if (args[0] === "item" && (args[1] === "create" || args[1] === "edit")) {
  const tplIdx = args.indexOf("--template");
  const payload = JSON.parse(fs.readFileSync(args[tplIdx + 1], "utf8"));
  payload.id = payload.id || "item-1";
  fs.writeFileSync(statePath, JSON.stringify(payload));
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(opBin, 0o755);

  writeFileSync(
    secBin,
    `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(secLog)}, JSON.stringify({ args, stdin }) + "\\n");
const statePath = ${JSON.stringify(secState)};
const store = JSON.parse(fs.readFileSync(statePath, "utf8"));

if (args[0] === "-i") {
  const match = stdin.match(/add-generic-password -U -s "([^"]+)" -a "([^"]+)" -w "([^"]+)"/);
  if (!match) process.exit(1);
  store[match[1] + ":" + match[2]] = match[3];
  fs.writeFileSync(statePath, JSON.stringify(store));
  process.exit(0);
}
if (args[0] === "find-generic-password") {
  const s = args[args.indexOf("-s") + 1];
  const a = args[args.indexOf("-a") + 1];
  const val = store[s + ":" + a];
  if (val === undefined) {
    process.stderr.write("The specified item could not be found in the keychain.\\n");
    process.exit(44);
  }
  process.stdout.write(val + "\\n");
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(secBin, 0o755);

  return { opBin, secBin, opLog, secLog };
}

test("dual vault adapters target personal my.1password.com, keep secrets out of argv, handle timeouts/locks, and surface partial failures", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "davecal-vault-test-"));
  const prevEnv = { ...process.env };

  try {
    const { opBin, secBin, opLog, secLog } = createFakeVaultTools(dir);
    const secretVal = "super-secret-value-xyz";

    // Write & read through both adapters via subprocess fixtures.
    const writeRes = await setDualVaultSecrets(
      { DAVECAL_OWNER_SECRET: secretVal, CRON_SECRET: "cron-xyz" },
      {
        onePassword: { bin: opBin, account: "my.1password.com", timeoutMs: 2000 },
        keychain: { bin: secBin, service: "com.davegoldblatt.davecal", timeoutMs: 2000 },
      },
    );
    assert.equal(writeRes.keychainOk, true);
    assert.equal(writeRes.onePasswordOk, true);
    assert.deepEqual(writeRes.errors, []);

    const parity = await verifyDualVaultParity(["DAVECAL_OWNER_SECRET", "CRON_SECRET"], {
      onePassword: { bin: opBin, account: "my.1password.com" },
      keychain: { bin: secBin, service: "com.davegoldblatt.davecal" },
    });
    assert.equal(parity.ok, true);

    assert.equal(
      await getKeychainSecret("DAVECAL_OWNER_SECRET", { bin: secBin }),
      secretVal,
    );
    assert.equal(
      await getOnePasswordSecret("DAVECAL_OWNER_SECRET", { bin: opBin }),
      secretVal,
    );

    // Ensure secret values never appeared in argv logs of either subprocess.
    const opInvocations = readFileSync(opLog, "utf8");
    const secInvocations = readFileSync(secLog, "utf8");
    assert.ok(!opInvocations.includes(secretVal));
    for (const line of secInvocations.trim().split("\n")) {
      const parsed = JSON.parse(line) as { args: string[] };
      assert.ok(!parsed.args.includes(secretVal));
    }

    // Locked op surfaces actionable signin command and fails partial dual-write cleanly.
    process.env.FAKE_OP_MODE = "locked";
    const partialFail = await setDualVaultSecrets(
      { GOOGLE_CLIENT_SECRET: "g-sec" },
      {
        onePassword: { bin: opBin, account: "my.1password.com", timeoutMs: 2000 },
        keychain: { bin: secBin, service: "com.davegoldblatt.davecal", timeoutMs: 2000 },
      },
    );
    assert.equal(partialFail.keychainOk, true);
    assert.equal(partialFail.onePasswordOk, false);
    assert.match(partialFail.errors[0], /eval \$\(op signin --account my\.1password\.com\)/);

    // Hung op process is killed at timeout instead of blocking forever.
    process.env.FAKE_OP_MODE = "hang";
    await assert.rejects(
      () =>
        setOnePasswordSecrets(
          { DAVECAL_OWNER_SECRET: "new" },
          { bin: opBin, account: "my.1password.com", timeoutMs: 150 },
        ),
      /eval \$\(op signin --account my\.1password\.com\)/,
    );

    // Cloud runtime (VERCEL=1) reads process.env only and never spawns local CLI.
    process.env.VERCEL = "1";
    delete process.env.CLOUD_TEST_KEY;
    assert.equal(
      await getRuntimeSecret("CLOUD_TEST_KEY", {
        onePassword: { bin: opBin },
        keychain: { bin: secBin },
      }),
      null,
    );
    await setKeychainSecret("CLOUD_TEST_KEY", "should-not-read-on-vercel", { bin: secBin });
    assert.equal(
      await getRuntimeSecret("CLOUD_TEST_KEY", {
        onePassword: { bin: opBin },
        keychain: { bin: secBin },
      }),
      null,
    );
  } finally {
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/vault.ts CLI init reuses stored vault keys, backup-tokens works without exported env, and set rejects positional secrets", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "davecal-vault-cli-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const db = await createDbClient({ ephemeral: true });
  globalThis.__davecalDbClientPromise = Promise.resolve(db);

  try {
    const { opBin, secBin } = createFakeVaultTools(dir);
    process.chdir(dir);
    process.env.DAVECAL_OP_BIN = opBin;
    process.env.DAVECAL_SECURITY_BIN = secBin;
    process.env.GOOGLE_CLIENT_ID = "cli-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "cli-google-client-secret";
    delete process.env.DAVECAL_ENVELOPE_KEY;
    delete process.env.DAVECAL_OWNER_SECRET;
    delete process.env.CRON_SECRET;

    assert.equal(await runVaultCli(["init"]), 0);
    const envLocal = readFileSync(path.join(dir, ".env.local"), "utf8");
    const envKeyMatch = envLocal.match(/^DAVECAL_ENVELOPE_KEY=(.+)$/m);
    const originalEnvelopeKey = envKeyMatch?.[1];
    assert.ok(originalEnvelopeKey);

    // Seed account in real PGlite, then verify fresh shell (no env, no .env.local) preserves vault key on re-init
    // and backup-tokens loads the stored key automatically without manual env export.
    await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-cli-backup",
      email: "backup@gmail.com",
      displayName: "Backup User",
      refreshToken: "rt-cli-backup-secret",
      envelopeKey: originalEnvelopeKey,
    });

    rmSync(path.join(dir, ".env.local"));
    delete process.env.DAVECAL_ENVELOPE_KEY;
    delete process.env.DAVECAL_OWNER_SECRET;
    delete process.env.CRON_SECRET;

    // backup-tokens works directly from Keychain/1Password without env or .env.local.
    assert.equal(await runVaultCli(["backup-tokens"]), 0);

    // init in fresh checkout reuses existing vault keys instead of overwriting DAVECAL_ENVELOPE_KEY.
    assert.equal(await runVaultCli(["init"]), 0);
    const envAfterReinit = readFileSync(path.join(dir, ".env.local"), "utf8");
    assert.equal(
      envAfterReinit.match(/^DAVECAL_ENVELOPE_KEY=(.+)$/m)?.[1],
      originalEnvelopeKey,
    );

    assert.equal(await runVaultCli(["verify"]), 0);
    assert.equal(
      await getKeychainSecret("refresh_token:backup@gmail.com", { bin: secBin }),
      "rt-cli-backup-secret",
    );
    assert.equal(
      await getOnePasswordSecret("refresh_token:backup@gmail.com", { bin: opBin }),
      "rt-cli-backup-secret",
    );

    // Vault disagreement stops init cleanly instead of overwriting.
    await setKeychainSecret("DAVECAL_ENVELOPE_KEY", generateEnvelopeKeyBase64(), { bin: secBin });
    rmSync(path.join(dir, ".env.local"));
    await assert.rejects(() => runVaultCli(["init"]), /Vault disagreement/);

    // Positional secret argument on `set` is rejected; stdin works.
    assert.equal(await runVaultCli(["set", "CRON_SECRET", "leaked-in-argv"]), 1);
    assert.equal(await runVaultCli(["set", "CRON_SECRET"], { stdinText: "stdin-cron-secret" }), 0);

    // Partial failure when op is locked must exit non-zero.
    process.env.FAKE_OP_MODE = "locked";
    assert.equal(
      await runVaultCli(["set", "CRON_SECRET"], { stdinText: "rotated-cron" }),
      1,
    );
  } finally {
    process.chdir(prevCwd);
    globalThis.__davecalDbClientPromise = undefined;
    await db.close();
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vault init --env-only works from 0644 .env.example without vault CLIs, enforces 0600, preserves $ literals, and wires local OAuth", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "davecal-env-only-"));
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const envPath = path.join(dir, ".env.local");

  try {
    // Copy actual .env.example with broad 0644 permissions and point vault binaries to non-existent paths.
    copyFileSync(path.join(repoRoot, ".env.example"), envPath);
    chmodSync(envPath, 0o644);
    assert.equal(statSync(envPath).mode & 0o777, 0o644);

    process.chdir(dir);
    process.env.DAVECAL_OP_BIN = path.join(dir, "missing-op-binary");
    process.env.DAVECAL_SECURITY_BIN = path.join(dir, "missing-security-binary");
    delete process.env.DAVECAL_ENVELOPE_KEY;
    delete process.env.DAVECAL_OWNER_SECRET;
    delete process.env.CRON_SECRET;
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.DAVECAL_DISABLE_LOCAL_VAULT;

    assert.equal(await runVaultCli(["init", "--env-only"]), 0);
    assert.equal(statSync(envPath).mode & 0o777, 0o600);

    const firstMap = parseEnvFile(readFileSync(envPath, "utf8"));
    const generatedOwner = firstMap.get("DAVECAL_OWNER_SECRET")!;
    const generatedEnvelope = firstMap.get("DAVECAL_ENVELOPE_KEY")!;
    const generatedCron = firstMap.get("CRON_SECRET")!;
    assert.ok(generatedOwner && generatedOwner.length >= 20);
    assert.equal(Buffer.from(generatedEnvelope, "base64").length, 32);
    assert.ok(generatedCron && generatedCron.length >= 20);
    assert.equal(firstMap.get("DAVECAL_DISABLE_LOCAL_VAULT"), "1");
    assert.equal(firstMap.has("DAVECAL_PGLITE_DIR"), false);

    // Re-running init --env-only is idempotent, preserves existing keys, and forces DAVECAL_DISABLE_LOCAL_VAULT=1 even if 0.
    upsertEnvLocal({ DAVECAL_DISABLE_LOCAL_VAULT: "0" }, envPath);
    process.env.DAVECAL_DISABLE_LOCAL_VAULT = "0";
    assert.equal(await runVaultCli(["init", "--env-only"]), 0);
    delete process.env.DAVECAL_DISABLE_LOCAL_VAULT;
    const secondMap = parseEnvFile(readFileSync(envPath, "utf8"));
    assert.equal(secondMap.get("DAVECAL_OWNER_SECRET"), generatedOwner);
    assert.equal(secondMap.get("DAVECAL_ENVELOPE_KEY"), generatedEnvelope);
    assert.equal(secondMap.get("DAVECAL_DISABLE_LOCAL_VAULT"), "1");

    // Reject double quotes and backslashes that Next.js and vault parsers unescape differently.
    assert.throws(() => upsertEnvLocal({ DAVECAL_OWNER_SECRET: 'bad"quote-secret-value-1234' }, envPath), /double quotes/);
    assert.throws(() => upsertEnvLocal({ DAVECAL_OWNER_SECRET: "bad\\slash-secret-value-1234" }, envPath), /backslashes/);

    // Externally supplied secret with $ references survives write -> @next/env load -> read unchanged.
    const dollarSecret = "owner$OTHER_VAR$literal-secret-2026";
    process.env.OTHER_VAR = "SHOULD_NOT_EXPAND";
    upsertEnvLocal({ DAVECAL_OWNER_SECRET: dollarSecret }, envPath);
    assert.equal(parseEnvFile(readFileSync(envPath, "utf8")).get("DAVECAL_OWNER_SECRET"), dollarSecret);

    const require = createRequire(import.meta.url);
    const { loadEnvConfig } = require("@next/env") as {
      loadEnvConfig: (
        dir: string,
        dev?: boolean,
        log?: { info: () => void; error: () => void },
      ) => { combinedEnv: Record<string, string | undefined> };
    };
    const loadedByNext = loadEnvConfig(dir, true, { info: () => {}, error: () => {} });
    assert.equal(loadedByNext.combinedEnv.DAVECAL_OWNER_SECRET, dollarSecret);

    // Reject conflicting process.env vs .env.local in --env-only mode.
    process.env.DAVECAL_OWNER_SECRET = "different-owner-secret-value-999";
    await assert.rejects(() => runVaultCli(["init", "--env-only"]), /Conflict for DAVECAL_OWNER_SECRET/);
    process.env.DAVECAL_OWNER_SECRET = dollarSecret;

    // Provision local Google OAuth into .env.local (--env-only) and verify OAuth start constructs exact redirect URI.
    assert.throws(
      () => parseProvisionOAuthArgs(["--deploy", "--vercel-env", "preview"]),
      /does not include "production"/,
    );

    assert.equal(
      await provisionGoogleOAuth({
        argv: ["--app-url", "http://localhost:3141/", "--env-only"],
        env: {
          GOOGLE_CLIENT_ID: "local-client-id.example",
          GOOGLE_CLIENT_SECRET: "local-client-secret-xyz",
        },
        envPath,
      }),
      0,
    );

    const wiredMap = parseEnvFile(readFileSync(envPath, "utf8"));
    assert.equal(wiredMap.get("DAVECAL_APP_URL"), "http://localhost:3141");
    assert.equal(wiredMap.get("DAVECAL_APP_ORIGIN"), "http://localhost:3141");
    assert.equal(wiredMap.get("GOOGLE_CLIENT_ID"), "local-client-id.example");

    // Attempting to rebind destination origin without rotating/forcing is rejected.
    await assert.rejects(
      () =>
        provisionGoogleOAuth({
          argv: ["--app-url", "https://calendar.example.com", "--env-only"],
          env: {
            GOOGLE_CLIENT_ID: "local-client-id.example",
            GOOGLE_CLIENT_SECRET: "local-client-secret-xyz",
          },
          envPath,
        }),
      /Destination origin mismatch/,
    );

    // Cloud --vercel provisioning succeeds even after local localhost:3141 setup, preserving .env.local and skipping Keychain.
    const vercelWrites: Array<{ key: string; value: string; env: string }> = [];
    let deployed = false;
    assert.equal(
      await provisionGoogleOAuth({
        argv: ["--app-url", "https://calendar.example.com/", "--vercel", "--deploy"],
        envPath,
        keychainRunner: async () => {
          throw new Error("cloud --vercel provisioning must not invoke local Keychain");
        },
        vercelEnvAddFn: (key, value, vercelEnv) => {
          vercelWrites.push({ key, value, env: vercelEnv });
        },
        vercelDeployFn: () => {
          deployed = true;
        },
      }),
      0,
    );
    assert.equal(deployed, true);
    assert.equal(vercelWrites.length, 3);
    assert.equal(
      vercelWrites.find((w) => w.key === "DAVECAL_APP_ORIGIN")?.value,
      "https://calendar.example.com",
    );
    // Local .env.local retains http://localhost:3141 untouched.
    assert.equal(parseEnvFile(readFileSync(envPath, "utf8")).get("DAVECAL_APP_URL"), "http://localhost:3141");

    // Denied/timed-out Keychain lookup during local vault provisioning aborts immediately without mutating .env.local.
    if (process.platform === "darwin") {
      await assert.rejects(
        () =>
          provisionGoogleOAuth({
            argv: ["--app-url", "https://denied.example.com", "--force"],
            env: {
              GOOGLE_CLIENT_ID: "local-client-id.example",
              GOOGLE_CLIENT_SECRET: "local-client-secret-xyz",
            },
            envPath,
            vaultOptions: {
              keychain: { bin: path.join(dir, "missing-security-binary") },
              onePassword: { bin: path.join(dir, "missing-op-binary") },
            },
          }),
        /Keychain sync failed/,
      );
      assert.equal(parseEnvFile(readFileSync(envPath, "utf8")).get("DAVECAL_APP_URL"), "http://localhost:3141");

      await assert.rejects(
        () =>
          provisionGoogleOAuth({
            argv: ["--app-url", "http://localhost:3141"],
            env: {
              GOOGLE_CLIENT_ID: "local-client-id.example",
              GOOGLE_CLIENT_SECRET: "local-client-secret-xyz",
            },
            envPath,
            keychainRunner: async () => ({
              exitCode: 36,
              stdout: "",
              stderr: "User interaction is not allowed",
              timedOut: false,
            }),
          }),
        /Cannot verify existing Keychain/,
      );
    }
    if (process.platform === "darwin") {
      await assert.rejects(
        () =>
          provisionGoogleOAuth({
            argv: ["--app-url", "http://localhost:3141"],
            env: {
              GOOGLE_CLIENT_ID: "local-client-id.example",
              GOOGLE_CLIENT_SECRET: "local-client-secret-xyz",
            },
            envPath,
            keychainRunner: async (_bin, args) => {
              const acct = args[args.indexOf("-a") + 1];
              if (acct !== "DAVECAL_DESKTOP_CONFIG") {
                return { exitCode: 44, stdout: "", stderr: "could not be found", timedOut: false };
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  version: 1,
                  appUrl: "https://other.example.com",
                  origin: "https://other.example.com",
                  ownerSecret: "bound-secret",
                }),
                stderr: "",
                timedOut: false,
              };
            },
          }),
        /Destination origin mismatch/,
      );
    }

    process.env.GOOGLE_CLIENT_ID = wiredMap.get("GOOGLE_CLIENT_ID");
    process.env.GOOGLE_CLIENT_SECRET = wiredMap.get("GOOGLE_CLIENT_SECRET");
    process.env.DAVECAL_APP_ORIGIN = wiredMap.get("DAVECAL_APP_ORIGIN");
    const session = await signSessionToken(dollarSecret);
    const startRes = await oauthStartGet(
      new Request("http://localhost:3141/api/accounts/oauth/start", {
        headers: { cookie: `davecal_session=${session.token}` },
      }),
    );
    assert.equal(startRes.status, 307);
    const googleRedirect = new URL(startRes.headers.get("location")!);
    assert.equal(
      googleRedirect.searchParams.get("redirect_uri"),
      "http://localhost:3141/api/accounts/oauth/callback",
    );
    assert.equal(googleRedirect.searchParams.get("client_id"), "local-client-id.example");
  } finally {
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
