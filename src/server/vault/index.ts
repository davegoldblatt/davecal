import { getKeychainSecret, setKeychainSecret, type KeychainConfig } from "./keychain";
import {
  getOnePasswordSecret,
  setOnePasswordSecrets,
  type OnePasswordConfig,
} from "./onepassword";

export const CORE_VAULT_KEYS = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "DAVECAL_ENVELOPE_KEY",
  "DAVECAL_OWNER_SECRET",
  "CRON_SECRET",
] as const;

export type CoreVaultKey = (typeof CORE_VAULT_KEYS)[number];

export interface DualVaultOptions {
  onePassword?: OnePasswordConfig;
  keychain?: KeychainConfig;
}

export interface DualVaultParityEntry {
  key: string;
  keychainPresent: boolean;
  onePasswordPresent: boolean;
  matches: boolean;
}

export function isCloudRuntime(): boolean {
  return process.env.VERCEL === "1" || process.env.DAVECAL_DISABLE_LOCAL_VAULT === "1";
}

export async function getRuntimeSecret(
  name: string,
  options?: DualVaultOptions,
): Promise<string | null> {
  const envVal = process.env[name];
  if (envVal && envVal.length > 0) {
    return envVal;
  }
  if (isCloudRuntime() || process.platform !== "darwin") {
    return null;
  }
  try {
    const kc = await getKeychainSecret(name, options?.keychain);
    if (kc) return kc;
  } catch {
    // Fall through to 1Password if Keychain unavailable.
  }
  try {
    return await getOnePasswordSecret(name, options?.onePassword);
  } catch {
    return null;
  }
}

export async function setDualVaultSecrets(
  entries: Record<string, string>,
  options?: DualVaultOptions,
): Promise<{ keychainOk: boolean; onePasswordOk: boolean; errors: string[] }> {
  const errors: string[] = [];
  let keychainOk = true;
  let onePasswordOk = true;

  for (const [key, value] of Object.entries(entries)) {
    try {
      await setKeychainSecret(key, value, options?.keychain);
    } catch (err) {
      keychainOk = false;
      errors.push(
        `Keychain write failed for ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
      break;
    }
  }

  try {
    await setOnePasswordSecrets(entries, options?.onePassword);
  } catch (err) {
    onePasswordOk = false;
    errors.push(
      `1Password write failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { keychainOk, onePasswordOk, errors };
}

export async function getDualVaultSecret(
  key: string,
  options?: DualVaultOptions,
): Promise<{
  keychain: string | null;
  onePassword: string | null;
  errors: string[];
}> {
  const errors: string[] = [];
  let keychain: string | null = null;
  let onePassword: string | null = null;

  try {
    keychain = await getKeychainSecret(key, options?.keychain);
  } catch (err) {
    errors.push(`Keychain read failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    onePassword = await getOnePasswordSecret(key, options?.onePassword);
  } catch (err) {
    errors.push(`1Password read failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { keychain, onePassword, errors };
}

export async function verifyDualVaultParity(
  keys: string[],
  options?: DualVaultOptions,
): Promise<{
  ok: boolean;
  entries: DualVaultParityEntry[];
  errors: string[];
}> {
  const entries: DualVaultParityEntry[] = [];
  const errors: string[] = [];
  let ok = true;

  for (const key of keys) {
    const res = await getDualVaultSecret(key, options);
    errors.push(...res.errors);
    const keychainPresent = Boolean(res.keychain);
    const onePasswordPresent = Boolean(res.onePassword);
    const matches = keychainPresent && onePasswordPresent && res.keychain === res.onePassword;
    if (!matches || res.errors.length > 0) {
      ok = false;
    }
    entries.push({ key, keychainPresent, onePasswordPresent, matches });
  }

  return { ok, entries, errors };
}

export async function bestEffortBackupRefreshToken(
  email: string,
  refreshToken: string,
  options?: DualVaultOptions,
): Promise<{ backedUp: boolean; warnings: string[] }> {
  if (isCloudRuntime() || process.platform !== "darwin") {
    return { backedUp: false, warnings: [] };
  }
  const key = `refresh_token:${email}`;
  const res = await setDualVaultSecrets({ [key]: refreshToken }, options);
  return {
    backedUp: res.keychainOk && res.onePasswordOk,
    warnings: res.errors,
  };
}
