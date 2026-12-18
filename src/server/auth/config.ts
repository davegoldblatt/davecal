export const MIN_OWNER_SECRET_LENGTH = 20;

export function isPlaceholderOwnerSecret(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">");
}

export type OwnerSecretConfigResult =
  | { ok: true; secret: string }
  | { ok: false; reason: "missing" | "invalid"; error: string };

export function getValidOwnerSecret(
  env: Record<string, string | undefined> = process.env,
): OwnerSecretConfigResult {
  const raw = env.DAVECAL_OWNER_SECRET?.trim();
  if (!raw) {
    return {
      ok: false,
      reason: "missing",
      error: "Server owner secret is not configured",
    };
  }
  if (raw.length < MIN_OWNER_SECRET_LENGTH || isPlaceholderOwnerSecret(raw)) {
    return {
      ok: false,
      reason: "invalid",
      error: `Server owner secret must be at least ${MIN_OWNER_SECRET_LENGTH} characters and not a placeholder`,
    };
  }
  return { ok: true, secret: raw };
}
