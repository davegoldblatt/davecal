import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  KEYCHAIN_APP_ORIGIN_ACCOUNT,
  KEYCHAIN_APP_URL_ACCOUNT,
  KEYCHAIN_DESKTOP_CONFIG_ACCOUNT,
  readKeychainPassword,
  validateAppUrl,
  type CommandRunner,
} from "../electron/credentials";
import { setDualVaultSecrets, type DualVaultOptions } from "../src/server/vault";
import { isPlaceholderValue, parseEnvFile, upsertEnvLocal } from "./vault";

const VALID_VERCEL_ENVS = new Set(["production", "preview", "development"]);

export function parseProvisionOAuthArgs(argv: readonly string[]) {
  const opts = {
    appUrl: undefined as string | undefined,
    syncVault: undefined as boolean | undefined,
    syncVercel: false,
    vercelEnv: "production",
    deployProd: false,
    force: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--app-url") opts.appUrl = argv[++i]?.trim();
    else if (arg.startsWith("--app-url=")) opts.appUrl = arg.slice(10).trim();
    else if (arg === "--skip-vault" || arg === "--env-only") opts.syncVault = false;
    else if (arg === "--sync-vault") opts.syncVault = true;
    else if (arg === "--vercel") opts.syncVercel = true;
    else if (arg === "--vercel-env") opts.vercelEnv = argv[++i]?.trim() ?? "";
    else if (arg.startsWith("--vercel-env=")) opts.vercelEnv = arg.slice(13).trim();
    else if (arg === "--deploy") {
      opts.syncVercel = true;
      opts.deployProd = true;
    } else if (arg === "--force") opts.force = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (argv.includes("--app-url") && !opts.appUrl) throw new Error("--app-url requires a URL value.");
  const envParts = opts.vercelEnv.split(",").map((p) => p.trim()).filter(Boolean);
  if (envParts.length === 0 || envParts.some((p) => !VALID_VERCEL_ENVS.has(p))) {
    throw new Error(`Invalid --vercel-env "${opts.vercelEnv}". Allowed: production, preview, development.`);
  }
  opts.vercelEnv = Array.from(new Set(envParts)).join(",");
  if (opts.deployProd && !envParts.includes("production")) {
    throw new Error(`Refusing --deploy when --vercel-env (${opts.vercelEnv}) does not include "production".`);
  }
  const writeLocalEnv = !opts.syncVercel;
  const effectiveSyncVault = opts.syncVault ?? !opts.syncVercel;
  return { ...opts, writeLocalEnv, syncVault: effectiveSyncVault };
}

async function promptIfMissing(label: string, current?: string): Promise<string> {
  if (current && current.trim().length > 0) return current.trim();
  if (!process.stdin.isTTY) throw new Error(`Missing required configuration: ${label}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const val = (await rl.question(`Enter ${label}: `)).trim();
    if (!val) throw new Error(`${label} cannot be empty`);
    return val;
  } finally {
    rl.close();
  }
}

function defaultVercelSync(key: string, value: string, vercelEnv: string): void {
  const res = spawnSync(
    "npx",
    ["vercel", "env", "add", key, "--environment", vercelEnv, "--force", "--yes"],
    { input: value, encoding: "utf8", stdio: ["pipe", "inherit", "inherit"] },
  );
  if (res.status !== 0) throw new Error(`Failed syncing ${key} to Vercel (exit ${res.status})`);
}

function extractOriginStrict(raw: string, label: string): string {
  try {
    return validateAppUrl(raw).origin;
  } catch {
    throw new Error(`Existing ${label} contains an invalid URL ("${raw}").`);
  }
}

export async function provisionGoogleOAuth(options: {
  argv: readonly string[];
  env?: Record<string, string | undefined>;
  envPath?: string;
  vaultOptions?: DualVaultOptions;
  keychainRunner?: CommandRunner;
  vercelEnvAddFn?: (key: string, value: string, vercelEnv: string) => void;
  vercelDeployFn?: () => void;
}): Promise<number> {
  const parsed = parseProvisionOAuthArgs(options.argv);
  if (parsed.help) {
    console.log(
      "Usage: npm run oauth:wire -- [--app-url <url>] [--env-only|--skip-vault|--sync-vault] [--vercel [--vercel-env production]] [--deploy] [--force]",
    );
    return 0;
  }

  const env = options.env ?? process.env;
  const envPath = options.envPath ?? path.resolve(process.cwd(), ".env.local");
  const existingEnv = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, "utf8")) : new Map<string, string>();

  const defaultUrlSource = parsed.syncVercel
    ? (parsed.appUrl ?? env.DAVECAL_APP_URL)
    : (parsed.appUrl ?? env.DAVECAL_APP_URL ?? existingEnv.get("DAVECAL_APP_URL"));
  const target = validateAppUrl(await promptIfMissing("DAVECAL_APP_URL", defaultUrlSource));
  const clientId = await promptIfMissing("GOOGLE_CLIENT_ID", env.GOOGLE_CLIENT_ID ?? existingEnv.get("GOOGLE_CLIENT_ID"));
  const clientSecret = await promptIfMissing(
    "GOOGLE_CLIENT_SECRET",
    env.GOOGLE_CLIENT_SECRET ?? existingEnv.get("GOOGLE_CLIENT_SECRET"),
  );
  if (isPlaceholderValue(clientId) || isPlaceholderValue(clientSecret)) {
    throw new Error("Refusing placeholder Google OAuth credentials.");
  }

  const kcReadOpts = {
    service: options.vaultOptions?.keychain?.service,
    securityBin: options.vaultOptions?.keychain?.bin,
    timeoutMs: options.vaultOptions?.keychain?.timeoutMs,
    runner: options.keychainRunner,
  };

  if (!parsed.force) {
    const checkOrigins: Array<[string, string | null]> = [];

    if (parsed.writeLocalEnv) {
      for (const [k, v] of [["GOOGLE_CLIENT_ID", clientId], ["GOOGLE_CLIENT_SECRET", clientSecret]] as const) {
        const prev = existingEnv.get(k)?.trim();
        if (prev && !isPlaceholderValue(prev) && prev !== v) {
          throw new Error(`Conflict for ${k} in .env.local. Pass --force to overwrite.`);
        }
      }
      const rawLocalOrigin = existingEnv.get("DAVECAL_APP_ORIGIN")?.trim() || existingEnv.get("DAVECAL_APP_URL")?.trim();
      if (rawLocalOrigin) {
        checkOrigins.push([".env.local", extractOriginStrict(rawLocalOrigin, ".env.local")]);
      }
    }

    if (parsed.syncVault && process.platform === "darwin") {
      const [kcOrigin, kcUrl, kcAtomic] = await Promise.all([
        readKeychainPassword(KEYCHAIN_APP_ORIGIN_ACCOUNT, kcReadOpts),
        readKeychainPassword(KEYCHAIN_APP_URL_ACCOUNT, kcReadOpts),
        readKeychainPassword(KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, kcReadOpts),
      ]);
      for (const [name, res] of [
        [KEYCHAIN_APP_ORIGIN_ACCOUNT, kcOrigin],
        [KEYCHAIN_APP_URL_ACCOUNT, kcUrl],
        [KEYCHAIN_DESKTOP_CONFIG_ACCOUNT, kcAtomic],
      ] as const) {
        if (res.status !== "found" && res.status !== "missing") {
          throw new Error(
            `Cannot verify existing Keychain ${name} (${res.status}): ${res.detail ?? "lookup failed"}`,
          );
        }
      }
      if (kcOrigin.status === "found" && kcOrigin.value) {
        checkOrigins.push(["Keychain DAVECAL_APP_ORIGIN", extractOriginStrict(kcOrigin.value, "Keychain DAVECAL_APP_ORIGIN")]);
      } else if (kcUrl.status === "found" && kcUrl.value) {
        checkOrigins.push(["Keychain DAVECAL_APP_URL", extractOriginStrict(kcUrl.value, "Keychain DAVECAL_APP_URL")]);
      }
      if (kcAtomic.status === "found" && kcAtomic.value) {
        let obj: { origin?: unknown; appUrl?: unknown };
        try {
          obj = JSON.parse(kcAtomic.value) as { origin?: unknown; appUrl?: unknown };
        } catch {
          throw new Error("Keychain DAVECAL_DESKTOP_CONFIG contains malformed JSON; refusing destination update.");
        }
        const rawAtomic =
          (typeof obj.origin === "string" && obj.origin.trim()) ||
          (typeof obj.appUrl === "string" && obj.appUrl.trim()) ||
          "";
        if (!rawAtomic) {
          throw new Error("Keychain DAVECAL_DESKTOP_CONFIG is missing a bound origin.");
        }
        checkOrigins.push(["Keychain DAVECAL_DESKTOP_CONFIG", extractOriginStrict(rawAtomic, "Keychain DAVECAL_DESKTOP_CONFIG")]);
      }
    }

    for (const [label, existingOrigin] of checkOrigins) {
      if (existingOrigin && existingOrigin !== target.origin) {
        throw new Error(
          `Destination origin mismatch: "${target.origin}" differs from existing ${label} "${existingOrigin}". Rotate DAVECAL_OWNER_SECRET or pass --force.`,
        );
      }
    }
  }

  const payload = {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    DAVECAL_APP_URL: target.url,
    DAVECAL_APP_ORIGIN: target.origin,
  };

  // Write Keychain/1Password before .env.local so a failed Keychain write never leaves .env.local half-retargeted.
  if (parsed.syncVault) {
    const vaultRes = await setDualVaultSecrets(payload, options.vaultOptions);
    if (!vaultRes.keychainOk) throw new Error(`Keychain sync failed: ${vaultRes.errors.join("; ")}`);
    if (!vaultRes.onePasswordOk) console.warn(`1Password sync skipped (${vaultRes.errors.join("; ")}).`);
  }

  if (parsed.writeLocalEnv) {
    upsertEnvLocal(payload, envPath);
    console.log(`Saved Google OAuth credentials and DAVECAL_APP_URL (${target.url}) to .env.local.`);
  }

  if (parsed.syncVercel) {
    const vercelSync = options.vercelEnvAddFn ?? defaultVercelSync;
    vercelSync("GOOGLE_CLIENT_ID", clientId, parsed.vercelEnv);
    vercelSync("GOOGLE_CLIENT_SECRET", clientSecret, parsed.vercelEnv);
    vercelSync("DAVECAL_APP_ORIGIN", target.origin, parsed.vercelEnv);
    console.log(`Synced GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and DAVECAL_APP_ORIGIN to Vercel (${parsed.vercelEnv}).`);
  }
  if (parsed.deployProd) {
    if (options.vercelDeployFn) {
      options.vercelDeployFn();
    } else {
      const deploy = spawnSync("npx", ["vercel", "deploy", "--prod", "--yes"], { stdio: "inherit" });
      if (deploy.status !== 0) throw new Error(`Vercel production redeploy failed (exit ${deploy.status})`);
    }
  }
  console.log(`Done! Register Google OAuth redirect URI: ${target.origin}/api/accounts/oauth/callback`);
  return 0;
}

if (typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  provisionGoogleOAuth({ argv: process.argv.slice(2) })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
