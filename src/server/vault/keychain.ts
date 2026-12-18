import { runSubprocess } from "./subprocess";

export interface KeychainConfig {
  bin?: string;
  service?: string;
  timeoutMs?: number;
}

const DEFAULT_KEYCHAIN_SERVICE = "com.davegoldblatt.davecal";

function resolveKeychainConfig(config?: KeychainConfig) {
  return {
    bin: config?.bin ?? process.env.DAVECAL_SECURITY_BIN ?? "/usr/bin/security",
    service: config?.service ?? process.env.DAVECAL_KEYCHAIN_SERVICE ?? DEFAULT_KEYCHAIN_SERVICE,
    timeoutMs: config?.timeoutMs ?? 5_000,
  };
}

function escapeSecurityArg(value: string): string {
  // Quote arguments for `security -i` interactive parser while disallowing control chars/newlines.
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Keychain secret values cannot contain newlines or null bytes");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function getKeychainSecret(
  accountKey: string,
  config?: KeychainConfig,
): Promise<string | null> {
  const cfg = resolveKeychainConfig(config);
  const res = await runSubprocess(
    cfg.bin,
    ["find-generic-password", "-s", cfg.service, "-a", accountKey, "-w"],
    { timeoutMs: cfg.timeoutMs },
  );

  if (res.timedOut) {
    throw new Error(`macOS Keychain lookup timed out for ${accountKey}`);
  }
  if (res.exitCode === 0) {
    return res.stdout.replace(/\r?\n$/, "");
  }
  const lower = res.stderr.toLowerCase();
  if (res.exitCode === 44 || lower.includes("could not be found")) {
    return null;
  }
  throw new Error(`macOS Keychain error: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
}

export async function setKeychainSecret(
  accountKey: string,
  value: string,
  config?: KeychainConfig,
): Promise<void> {
  const cfg = resolveKeychainConfig(config);
  const commandLine = `add-generic-password -U -s ${escapeSecurityArg(cfg.service)} -a ${escapeSecurityArg(accountKey)} -w ${escapeSecurityArg(value)}\n`;
  const res = await runSubprocess(cfg.bin, ["-i"], {
    stdinText: commandLine,
    timeoutMs: cfg.timeoutMs,
  });

  if (res.timedOut) {
    throw new Error(`macOS Keychain write timed out for ${accountKey}`);
  }
  if (res.exitCode !== 0) {
    throw new Error(`macOS Keychain write failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
  }
}
