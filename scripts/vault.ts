import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { getValidOwnerSecret } from "../src/server/auth/config";
import { getDb } from "../src/server/db/client";
import {
  CORE_VAULT_KEYS,
  getDualVaultSecret,
  getRuntimeSecret,
  setDualVaultSecrets,
  verifyDualVaultParity,
} from "../src/server/vault";
import {
  decryptRefreshToken,
  generateEnvelopeKeyBase64,
  generateRandomSecretToken,
} from "../src/server/vault/crypto";

export function isPlaceholderValue(val: string | undefined): boolean {
  if (!val) return false;
  const trimmed = val.trim();
  return (
    (trimmed.startsWith("<") && trimmed.endsWith(">")) ||
    trimmed.includes("YOUR_GOOGLE_CLIENT_")
  );
}

function parseInitFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1]?.trim();
  }
  const prefix = `${flag}=`;
  const eqArg = args.find((a) => a.startsWith(prefix));
  return eqArg ? eqArg.slice(prefix.length).trim() : undefined;
}

export function formatEnvFileValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Environment secret values must not contain newlines or null bytes");
  }
  if (/["\\]/.test(value)) {
    throw new Error('Environment secret values must not contain double quotes (") or backslashes (\\)');
  }
  if (!/[\s#'\$]/.test(value)) {
    return value;
  }
  return `"${value.replace(/\$/g, "\\$")}"`;
}

export function parseEnvFile(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      const inner = rawVal.slice(1, -1);
      map.set(
        key,
        inner.replace(/\\([\\"$])/g, (_m, ch: string) => ch),
      );
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      map.set(key, rawVal.slice(1, -1));
    } else {
      map.set(key, rawVal);
    }
  }
  return map;
}

export function upsertEnvLocal(updates: Record<string, string>, envPath: string): void {
  const existingContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const written = new Set<string>();

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return line;
    const key = trimmed.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      written.add(key);
      return `${key}=${formatEnvFileValue(updates[key])}`;
    }
    return line;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!written.has(key)) {
      nextLines.push(`${key}=${formatEnvFileValue(value)}`);
    }
  }

  const serialized = `${nextLines.filter((l, i, a) => !(i === a.length - 1 && l === "")).join("\n")}\n`;
  const tmpPath = `${envPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, serialized, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, envPath);
    chmodSync(envPath, 0o600);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function validateEnvelopeKeyFormat(keyBase64: string): void {
  const decoded = Buffer.from(keyBase64.trim(), "base64");
  if (decoded.length !== 32) {
    throw new Error(
      `DAVECAL_ENVELOPE_KEY must decode to exactly 32 bytes (got ${decoded.length})`,
    );
  }
}

function validateOwnerSecretFormat(secret: string): void {
  const check = getValidOwnerSecret({ DAVECAL_OWNER_SECRET: secret });
  if (!check.ok) {
    throw new Error(check.error);
  }
}

function resolveEnvOnlyKey(
  key: string,
  envValRaw: string | undefined,
  localEnvValRaw: string | undefined,
): string | null {
  const envVal = envValRaw?.trim() || undefined;
  const localVal = localEnvValRaw?.trim() || undefined;
  if (envVal && isPlaceholderValue(envVal)) {
    throw new Error(`Refusing placeholder value for ${key} in process environment.`);
  }
  if (localVal && isPlaceholderValue(localVal)) {
    throw new Error(`Refusing placeholder value for ${key} in .env.local.`);
  }
  if (envVal && localVal && envVal !== localVal) {
    throw new Error(
      `Conflict for ${key}: process environment differs from .env.local. Refusing to overwrite.`,
    );
  }
  return envVal ?? localVal ?? null;
}

async function readSecretValue(key: string, stdinText?: string): Promise<string> {
  if (stdinText !== undefined) {
    const trimmed = stdinText.trim();
    if (trimmed.length > 0) return trimmed;
    throw new Error(`No value supplied for ${key}`);
  }
  if (process.env[key]) {
    return process.env[key]!;
  }
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    const piped = Buffer.concat(chunks).toString("utf8").trim();
    if (piped.length > 0) return piped;
    throw new Error(`No value supplied for ${key} (pipe via stdin, set env var, or enter interactively)`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`Enter value for ${key}: `);
    return answer.trim();
  } finally {
    rl.close();
  }
}

async function resolveExistingVaultKey(
  key: string,
  envVal: string | undefined,
  localEnvVal: string | undefined,
): Promise<string | null> {
  const cleanEnv = envVal?.trim() || undefined;
  const cleanLocal = localEnvVal?.trim() || undefined;
  const vault = await getDualVaultSecret(key);
  if (vault.errors.length > 0) {
    throw new Error(`Cannot inspect existing vault secret ${key}: ${vault.errors.join("; ")}`);
  }
  if (vault.keychain && vault.onePassword && vault.keychain !== vault.onePassword) {
    throw new Error(
      `Vault disagreement for ${key}: macOS Keychain and 1Password hold different values. Refusing to overwrite.`,
    );
  }
  if (cleanEnv && cleanLocal && cleanEnv !== cleanLocal) {
    throw new Error(
      `Conflict for ${key}: process environment differs from .env.local. Refusing to overwrite.`,
    );
  }
  const vaultVal = vault.keychain ?? vault.onePassword ?? null;
  const candidate = cleanEnv || cleanLocal || vaultVal;
  if (vaultVal && candidate && vaultVal !== candidate) {
    throw new Error(
      `Conflict for ${key}: environment/.env.local differs from existing vault value. Refusing to overwrite.`,
    );
  }
  return candidate;
}

async function loadEnvelopeKeyForCli(envPath: string): Promise<string> {
  const envVal = process.env.DAVECAL_ENVELOPE_KEY?.trim();
  if (envVal) return envVal;

  if (existsSync(envPath)) {
    const fileMap = parseEnvFile(readFileSync(envPath, "utf8"));
    const fromFile = fileMap.get("DAVECAL_ENVELOPE_KEY")?.trim();
    if (fromFile) return fromFile;
  }

  const vault = await getDualVaultSecret("DAVECAL_ENVELOPE_KEY");
  if (vault.keychain && vault.onePassword && vault.keychain !== vault.onePassword) {
    throw new Error(
      "DAVECAL_ENVELOPE_KEY disagrees between macOS Keychain and 1Password; resolve mismatch first",
    );
  }
  const fromRuntime =
    vault.keychain ?? vault.onePassword ?? (await getRuntimeSecret("DAVECAL_ENVELOPE_KEY"));
  if (!fromRuntime) {
    throw new Error(
      "DAVECAL_ENVELOPE_KEY not found in environment, .env.local, Keychain, or 1Password",
    );
  }
  return fromRuntime;
}

export async function runVaultCli(
  argv: string[],
  options?: { stdinText?: string },
): Promise<number> {
  const [command, ...rest] = argv;
  const envPath = path.resolve(process.cwd(), ".env.local");

  if (!command || command === "--help" || command === "-h") {
    console.log(
      "Usage: npm run vault -- <init|set|get|verify|backup-tokens> [args]\n" +
        "Commands:\n" +
        "  init [--env-only]     Generate missing keys into .env.local (--env-only skips Keychain & 1Password)\n" +
        "  set <KEY>             Store secret in both macOS Keychain and 1Password (reads value from stdin/env/prompt, never argv)\n" +
        "  get <KEY>             Verify and read secret presence across Keychain and 1Password\n" +
        "  verify                Check parity across all core secrets and refresh_token:* backups\n" +
        "  backup-tokens         Decrypt Postgres refresh tokens and back them up to Keychain + 1Password",
    );
    return 0;
  }

  if (command === "init") {
    const envOnly = rest.includes("--env-only");
    const existingEnv = existsSync(envPath)
      ? parseEnvFile(readFileSync(envPath, "utf8"))
      : new Map<string, string>();
    const secrets: Record<string, string> = {};

    const flagValues: Record<"GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET", string | undefined> = {
      GOOGLE_CLIENT_ID: parseInitFlag(rest, "--google-client-id"),
      GOOGLE_CLIENT_SECRET: parseInitFlag(rest, "--google-client-secret"),
    };

    if (envOnly) {
      const envelopeKey =
        resolveEnvOnlyKey(
          "DAVECAL_ENVELOPE_KEY",
          process.env.DAVECAL_ENVELOPE_KEY,
          existingEnv.get("DAVECAL_ENVELOPE_KEY"),
        ) ?? generateEnvelopeKeyBase64();
      const ownerSecret =
        resolveEnvOnlyKey(
          "DAVECAL_OWNER_SECRET",
          process.env.DAVECAL_OWNER_SECRET,
          existingEnv.get("DAVECAL_OWNER_SECRET"),
        ) ?? generateRandomSecretToken();
      const cronSecret =
        resolveEnvOnlyKey(
          "CRON_SECRET",
          process.env.CRON_SECRET,
          existingEnv.get("CRON_SECRET"),
        ) ?? generateRandomSecretToken();

      validateEnvelopeKeyFormat(envelopeKey);
      validateOwnerSecretFormat(ownerSecret);

      secrets.DAVECAL_ENVELOPE_KEY = envelopeKey;
      secrets.DAVECAL_OWNER_SECRET = ownerSecret;
      secrets.CRON_SECRET = cronSecret;

      for (const oauthKey of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const) {
        const flagged = flagValues[oauthKey];
        if (flagged && isPlaceholderValue(flagged)) {
          console.warn(
            `Skipping placeholder value for ${oauthKey}. Pass your real Google OAuth value or add it to .env.local later.`,
          );
        }
        const cleanFlag = flagged && !isPlaceholderValue(flagged) ? flagged : undefined;
        const resolved = resolveEnvOnlyKey(
          oauthKey,
          cleanFlag ?? process.env[oauthKey],
          existingEnv.get(oauthKey),
        );
        if (resolved) {
          secrets[oauthKey] = resolved;
        }
      }

      upsertEnvLocal(
        {
          ...secrets,
          DAVECAL_DISABLE_LOCAL_VAULT: "1",
        },
        envPath,
      );
      console.log(
        `Initialized ${Object.keys(secrets).length} secrets in .env.local (mode 0600, DAVECAL_DISABLE_LOCAL_VAULT=1).`,
      );
      return 0;
    }

    const envelopeKey =
      (await resolveExistingVaultKey(
        "DAVECAL_ENVELOPE_KEY",
        process.env.DAVECAL_ENVELOPE_KEY,
        existingEnv.get("DAVECAL_ENVELOPE_KEY"),
      )) ?? generateEnvelopeKeyBase64();
    const ownerSecret =
      (await resolveExistingVaultKey(
        "DAVECAL_OWNER_SECRET",
        process.env.DAVECAL_OWNER_SECRET,
        existingEnv.get("DAVECAL_OWNER_SECRET"),
      )) ?? generateRandomSecretToken();
    const cronSecret =
      (await resolveExistingVaultKey(
        "CRON_SECRET",
        process.env.CRON_SECRET,
        existingEnv.get("CRON_SECRET"),
      )) ?? generateRandomSecretToken();

    validateEnvelopeKeyFormat(envelopeKey);
    validateOwnerSecretFormat(ownerSecret);

    secrets.DAVECAL_ENVELOPE_KEY = envelopeKey;
    secrets.DAVECAL_OWNER_SECRET = ownerSecret;
    secrets.CRON_SECRET = cronSecret;

    for (const oauthKey of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const) {
      const flagged = flagValues[oauthKey];
      if (flagged && isPlaceholderValue(flagged)) {
        console.warn(
          `Skipping placeholder value for ${oauthKey}. Pass your real Google OAuth value or run 'npm run vault -- init' interactively.`,
        );
      }
      const cleanFlag = flagged && !isPlaceholderValue(flagged) ? flagged : undefined;
      const existing = await resolveExistingVaultKey(
        oauthKey,
        cleanFlag ?? process.env[oauthKey],
        existingEnv.get(oauthKey),
      );
      if (existing && !isPlaceholderValue(existing)) {
        secrets[oauthKey] = existing;
      } else if (process.stdin.isTTY && !flagged) {
        const val = await readSecretValue(`${oauthKey} (optional — press Enter to skip for now)`);
        if (val && !isPlaceholderValue(val)) {
          secrets[oauthKey] = val;
        }
      }
    }

    const writeRes = await setDualVaultSecrets(secrets);
    upsertEnvLocal(secrets, envPath);

    if (!writeRes.keychainOk || !writeRes.onePasswordOk) {
      for (const err of writeRes.errors) {
        console.error(err);
      }
      return 1;
    }
    console.log(
      `Initialized and synced ${Object.keys(secrets).length} secrets to macOS Keychain, 1Password, and .env.local`,
    );
    return 0;
  }

  if (command === "set") {
    const [key, positionalValue] = rest;
    if (!key) {
      console.error("Usage: printf '%s' '<SECRET>' | npm run vault -- set <KEY>");
      return 1;
    }
    if (positionalValue && !positionalValue.startsWith("-")) {
      console.error(
        "Refusing positional secret value in argv (leaks in process list). Pipe value via stdin or enter interactively.",
      );
      return 1;
    }
    const value = await readSecretValue(key, options?.stdinText);
    if (isPlaceholderValue(value)) {
      console.error(`Refusing placeholder value for ${key}.`);
      return 1;
    }
    if (key === "DAVECAL_ENVELOPE_KEY") {
      validateEnvelopeKeyFormat(value);
    } else if (key === "DAVECAL_OWNER_SECRET") {
      validateOwnerSecretFormat(value);
    }
    const res = await setDualVaultSecrets({ [key]: value });
    if (!res.keychainOk || !res.onePasswordOk) {
      for (const err of res.errors) {
        console.error(err);
      }
      return 1;
    }
    upsertEnvLocal({ [key]: value }, envPath);
    console.log(`Synced ${key} to macOS Keychain, 1Password, and .env.local.`);
    return 0;
  }

  if (command === "get") {
    const [key] = rest;
    if (!key) {
      console.error("Usage: npm run vault -- get <KEY>");
      return 1;
    }
    const reveal = rest.includes("--reveal");
    const res = await getDualVaultSecret(key);
    if (res.errors.length > 0) {
      for (const err of res.errors) {
        console.error(err);
      }
    }
    if (!res.keychain && !res.onePassword) {
      console.error(`Secret ${key} not found in Keychain or 1Password.`);
      return 1;
    }
    const matches = res.keychain !== null && res.keychain === res.onePassword;
    console.log(
      JSON.stringify({
        key,
        keychainPresent: res.keychain !== null,
        onePasswordPresent: res.onePassword !== null,
        matches,
        ...(reveal ? { value: res.keychain ?? res.onePassword } : {}),
      }),
    );
    return matches && res.errors.length === 0 ? 0 : 1;
  }

  if (command === "verify") {
    const keys: string[] = [...CORE_VAULT_KEYS];
    const db = await getDb();
    const accounts = await db.query<{ email: string }>(`SELECT email FROM accounts`);
    for (const row of accounts.rows) {
      keys.push(`refresh_token:${row.email}`);
    }
    const report = await verifyDualVaultParity(keys);
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (command === "backup-tokens") {
    const envelopeKey = await loadEnvelopeKeyForCli(envPath);
    const db = await getDb();
    const rows = await db.query<{
      email: string;
      google_sub: string;
      encrypted_refresh_token: string;
    }>(
      `SELECT a.email, a.google_sub, c.encrypted_refresh_token
       FROM accounts a
       JOIN account_credentials c ON c.account_id = a.id`,
    );

    if (rows.rows.length === 0) {
      console.log("No connected account credentials found in Postgres.");
      return 0;
    }

    const entries: Record<string, string> = {};
    for (const row of rows.rows) {
      entries[`refresh_token:${row.email}`] = decryptRefreshToken(
        row.encrypted_refresh_token,
        envelopeKey,
        row.google_sub,
      );
    }

    const res = await setDualVaultSecrets(entries);
    if (!res.keychainOk || !res.onePasswordOk) {
      for (const err of res.errors) {
        console.error(err);
      }
      return 1;
    }
    console.log(`Backed up ${rows.rows.length} refresh token(s) to macOS Keychain and 1Password.`);
    return 0;
  }

  console.error(`Unknown command: ${command}`);
  return 1;
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runVaultCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
