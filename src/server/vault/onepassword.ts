import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runSubprocess } from "./subprocess";

export interface OnePasswordConfig {
  bin?: string;
  account?: string;
  vault?: string;
  item?: string;
  timeoutMs?: number;
}

interface OpField {
  id?: string;
  label?: string;
  type?: string;
  value?: string;
}

interface OpItem {
  id?: string;
  title?: string;
  category?: string;
  fields?: OpField[];
}

const DEFAULT_OP_ACCOUNT = "my.1password.com";
const DEFAULT_OP_VAULT = "Personal";
const DEFAULT_OP_ITEM = "davecal";

interface OpVaultSummary {
  id?: string;
  name?: string;
}

function isVaultNotFoundError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return lower.includes("isn't a vault") || lower.includes("vault not found");
}

async function discoverFallbackVault(
  bin: string,
  account: string,
  timeoutMs: number,
): Promise<string | null> {
  const res = await runSubprocess(
    bin,
    ["vault", "list", "--account", account, "--format", "json"],
    { timeoutMs },
  );
  if (res.timedOut || res.exitCode !== 0) {
    return null;
  }
  try {
    const vaults = JSON.parse(res.stdout) as OpVaultSummary[];
    if (!Array.isArray(vaults) || vaults.length === 0) {
      return null;
    }
    const preferred =
      vaults.find((v) => v.name === "Personal") ??
      vaults.find((v) => v.name === "Private") ??
      vaults[0];
    return preferred?.name ?? preferred?.id ?? null;
  } catch {
    return null;
  }
}

function hasExplicitVaultOverride(config?: OnePasswordConfig): boolean {
  return Boolean(config?.vault || process.env.DAVECAL_OP_VAULT);
}

function resolveOpConfig(config?: OnePasswordConfig) {
  return {
    bin: config?.bin ?? process.env.DAVECAL_OP_BIN ?? "op",
    account: config?.account ?? process.env.DAVECAL_OP_ACCOUNT ?? DEFAULT_OP_ACCOUNT,
    vault: config?.vault ?? process.env.DAVECAL_OP_VAULT ?? DEFAULT_OP_VAULT,
    item: config?.item ?? process.env.DAVECAL_OP_ITEM ?? DEFAULT_OP_ITEM,
    timeoutMs: config?.timeoutMs ?? 10_000,
  };
}

function formatOpFailure(account: string, detail: string, timedOut: boolean): Error {
  const lower = detail.toLowerCase();
  if (
    timedOut ||
    lower.includes("not currently signed in") ||
    lower.includes("sign in") ||
    lower.includes("biometric") ||
    lower.includes("session expired") ||
    lower.includes("locked")
  ) {
    return new Error(
      `1Password CLI is locked or timed out for ${account}. Run: eval $(op signin --account ${account})`,
    );
  }
  return new Error(`1Password CLI error (${account}): ${detail.trim() || "unknown error"}`);
}

function isItemNotFoundError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("isn't an item") ||
    lower.includes("not found") ||
    lower.includes("could not find item")
  );
}

async function resolveEffectiveVault(config?: OnePasswordConfig): Promise<string> {
  const cfg = resolveOpConfig(config);
  if (hasExplicitVaultOverride(config)) {
    return cfg.vault;
  }
  const probe = await runSubprocess(
    cfg.bin,
    ["item", "get", cfg.item, "--account", cfg.account, "--vault", cfg.vault, "--format", "json"],
    { timeoutMs: cfg.timeoutMs },
  );
  if (!probe.timedOut && isVaultNotFoundError(probe.stderr)) {
    const discovered = await discoverFallbackVault(cfg.bin, cfg.account, cfg.timeoutMs);
    if (discovered) {
      return discovered;
    }
  }
  return cfg.vault;
}

async function fetchOpItem(
  config?: OnePasswordConfig,
): Promise<{ item: OpItem | null; vault: string }> {
  const cfg = resolveOpConfig(config);
  let targetVault = cfg.vault;
  let res = await runSubprocess(
    cfg.bin,
    ["item", "get", cfg.item, "--account", cfg.account, "--vault", targetVault, "--format", "json"],
    { timeoutMs: cfg.timeoutMs },
  );

  if (!res.timedOut && res.exitCode !== 0 && !hasExplicitVaultOverride(config) && isVaultNotFoundError(res.stderr)) {
    const discovered = await discoverFallbackVault(cfg.bin, cfg.account, cfg.timeoutMs);
    if (discovered && discovered !== targetVault) {
      targetVault = discovered;
      res = await runSubprocess(
        cfg.bin,
        ["item", "get", cfg.item, "--account", cfg.account, "--vault", targetVault, "--format", "json"],
        { timeoutMs: cfg.timeoutMs },
      );
    }
  }

  if (res.timedOut) {
    throw formatOpFailure(cfg.account, "timed out", true);
  }
  if (res.exitCode === 0) {
    return { item: JSON.parse(res.stdout) as OpItem, vault: targetVault };
  }
  if (isItemNotFoundError(res.stderr)) {
    return { item: null, vault: targetVault };
  }
  throw formatOpFailure(cfg.account, res.stderr, false);
}

export async function getOnePasswordSecret(
  key: string,
  config?: OnePasswordConfig,
): Promise<string | null> {
  const { item } = await fetchOpItem(config);
  if (!item?.fields) {
    return null;
  }
  const match = item.fields.find((f) => f.label === key || f.id === key);
  return match?.value ?? null;
}

export async function listOnePasswordSecrets(
  config?: OnePasswordConfig,
): Promise<Record<string, string>> {
  const { item } = await fetchOpItem(config);
  const out: Record<string, string> = {};
  for (const field of item?.fields ?? []) {
    const name = field.label ?? field.id;
    if (name && typeof field.value === "string" && field.value.length > 0) {
      out[name] = field.value;
    }
  }
  return out;
}

export async function setOnePasswordSecrets(
  entries: Record<string, string>,
  config?: OnePasswordConfig,
): Promise<void> {
  const cfg = resolveOpConfig(config);
  const { item: existing, vault: effectiveVault } = await fetchOpItem(config);
  const targetVault = existing ? effectiveVault : await resolveEffectiveVault({ ...config, vault: effectiveVault });

  const mergedFields: OpField[] = [];
  const seen = new Set<string>();
  for (const field of existing?.fields ?? []) {
    const name = field.label ?? field.id;
    if (!name) continue;
    if (Object.prototype.hasOwnProperty.call(entries, name)) {
      mergedFields.push({
        id: field.id ?? name,
        label: name,
        type: field.type ?? "CONCEALED",
        value: entries[name],
      });
      seen.add(name);
    } else {
      mergedFields.push(field);
    }
  }

  for (const [name, value] of Object.entries(entries)) {
    if (!seen.has(name)) {
      mergedFields.push({
        id: name,
        label: name,
        type: "CONCEALED",
        value,
      });
    }
  }

  const templatePayload = JSON.stringify({
    title: cfg.item,
    category: existing?.category ?? "API_CREDENTIAL",
    fields: mergedFields,
  });

  const dir = mkdtempSync(path.join(tmpdir(), "davecal-op-"));
  const templatePath = path.join(dir, "template.json");
  try {
    writeFileSync(templatePath, templatePayload, { mode: 0o600 });
    chmodSync(templatePath, 0o600);

    const args = existing
      ? [
          "item",
          "edit",
          existing.id ?? cfg.item,
          "--account",
          cfg.account,
          "--vault",
          targetVault,
          "--template",
          templatePath,
          "--format",
          "json",
        ]
      : [
          "item",
          "create",
          "--account",
          cfg.account,
          "--vault",
          targetVault,
          "--title",
          cfg.item,
          "--template",
          templatePath,
          "--format",
          "json",
        ];

    const res = await runSubprocess(cfg.bin, args, { timeoutMs: cfg.timeoutMs });
    if (res.timedOut || res.exitCode !== 0) {
      throw formatOpFailure(cfg.account, res.stderr, res.timedOut);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
