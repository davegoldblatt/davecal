import fs from "node:fs";
import path from "node:path";

export const BUNDLED_OAUTH_FILENAME = "bundled-oauth.json";
export const BUNDLED_OAUTH_CLIENT_ID_ENV = "DAVECAL_BUNDLED_GOOGLE_CLIENT_ID";
export const BUNDLED_OAUTH_CLIENT_SECRET_ENV = "DAVECAL_BUNDLED_GOOGLE_CLIENT_SECRET";
export const DISABLE_BUNDLED_OAUTH_ENV = "DAVECAL_DISABLE_BUNDLED_OAUTH";

export const MIN_GOOGLE_CLIENT_ID_LENGTH = 10;
export const MIN_GOOGLE_CLIENT_SECRET_LENGTH = 8;

export interface BundledOAuthValidationResult {
  ok: boolean;
  googleClientId?: string;
  googleClientSecret?: string;
  error?: string;
}

export interface ResolvedBundledGoogleOAuth {
  available: boolean;
  source: "env" | "resource" | "none";
  googleClientId: string | null;
  googleClientSecret: string | null;
}

export interface LocalCustomOAuthShape {
  googleClientId: string | null;
  googleClientSecret: string | null;
  skipOAuth: boolean;
}

export interface EffectiveLocalOAuthResult {
  available: boolean;
  source: "custom" | "bundled" | "none";
  googleClientId: string | null;
  googleClientSecret: string | null;
}

export interface ResolveBundledGoogleOAuthOptions {
  isPackaged: boolean;
  resourcesPath?: string | null;
  env?: Record<string, string | undefined>;
  bundledFilePath?: string | null;
}

function hasDisallowedControlOrWhitespace(value: string): boolean {
  return /[\s\x00-\x1F\x7F]/.test(value);
}

function looksLikePlaceholderToken(value: string): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  return (
    (trimmed.startsWith("<") && trimmed.endsWith(">")) ||
    lower.startsWith("your-") ||
    lower.startsWith("your_") ||
    /your_google_client_/i.test(trimmed) ||
    lower.includes("placeholder") ||
    lower.includes("changeme") ||
    lower.includes("replace-me") ||
    lower.includes("replace_me") ||
    lower === "todo" ||
    /^x{6,}$/.test(lower)
  );
}

export function validateBundledGoogleOAuthPair(input: {
  googleClientId?: unknown;
  googleClientSecret?: unknown;
}): BundledOAuthValidationResult {
  const clientId = typeof input.googleClientId === "string" ? input.googleClientId.trim() : "";
  const clientSecret =
    typeof input.googleClientSecret === "string" ? input.googleClientSecret.trim() : "";

  if (!clientId) {
    return { ok: false, error: "Bundled Google OAuth Client ID is missing." };
  }
  if (
    clientId.length < MIN_GOOGLE_CLIENT_ID_LENGTH ||
    hasDisallowedControlOrWhitespace(clientId) ||
    looksLikePlaceholderToken(clientId)
  ) {
    return { ok: false, error: "Bundled Google OAuth Client ID is invalid or a placeholder." };
  }

  if (!clientSecret) {
    return { ok: false, error: "Bundled Google OAuth Client Secret is missing." };
  }
  if (
    clientSecret.length < MIN_GOOGLE_CLIENT_SECRET_LENGTH ||
    hasDisallowedControlOrWhitespace(clientSecret) ||
    looksLikePlaceholderToken(clientSecret)
  ) {
    return { ok: false, error: "Bundled Google OAuth Client Secret is invalid or a placeholder." };
  }

  return {
    ok: true,
    googleClientId: clientId,
    googleClientSecret: clientSecret,
  };
}

function unavailableResult(): ResolvedBundledGoogleOAuth {
  return {
    available: false,
    source: "none",
    googleClientId: null,
    googleClientSecret: null,
  };
}

function readBundledOAuthResourceFile(filePath: string): ResolvedBundledGoogleOAuth {
  let rawText: string;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return unavailableResult();
    }
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return unavailableResult();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return unavailableResult();
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return unavailableResult();
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    return unavailableResult();
  }

  const validated = validateBundledGoogleOAuthPair({
    googleClientId: record.googleClientId,
    googleClientSecret: record.googleClientSecret,
  });
  if (!validated.ok || !validated.googleClientId || !validated.googleClientSecret) {
    return unavailableResult();
  }

  return {
    available: true,
    source: "resource",
    googleClientId: validated.googleClientId,
    googleClientSecret: validated.googleClientSecret,
  };
}

export function resolveBundledGoogleOAuth(
  options: ResolveBundledGoogleOAuthOptions,
): ResolvedBundledGoogleOAuth {
  const env = options.env ?? {};
  if (env[DISABLE_BUNDLED_OAUTH_ENV]?.trim() === "1") {
    return unavailableResult();
  }

  const envClientId = env[BUNDLED_OAUTH_CLIENT_ID_ENV]?.trim() ?? "";
  const envClientSecret = env[BUNDLED_OAUTH_CLIENT_SECRET_ENV]?.trim() ?? "";
  if (envClientId || envClientSecret) {
    const envValidated = validateBundledGoogleOAuthPair({
      googleClientId: envClientId,
      googleClientSecret: envClientSecret,
    });
    if (envValidated.ok && envValidated.googleClientId && envValidated.googleClientSecret) {
      return {
        available: true,
        source: "env",
        googleClientId: envValidated.googleClientId,
        googleClientSecret: envValidated.googleClientSecret,
      };
    }
  }

  const candidatePath =
    typeof options.bundledFilePath === "string" && options.bundledFilePath.trim().length > 0
      ? options.bundledFilePath.trim()
      : options.isPackaged &&
          typeof options.resourcesPath === "string" &&
          options.resourcesPath.trim().length > 0
        ? path.join(options.resourcesPath.trim(), BUNDLED_OAUTH_FILENAME)
        : null;

  if (!candidatePath) {
    return unavailableResult();
  }

  return readBundledOAuthResourceFile(candidatePath);
}

export function resolveEffectiveLocalOAuth(input: {
  customLocal?: LocalCustomOAuthShape | null;
  bundledOAuth?: ResolvedBundledGoogleOAuth | null;
}): EffectiveLocalOAuthResult {
  const custom = input.customLocal ?? null;
  if (
    custom &&
    !custom.skipOAuth &&
    typeof custom.googleClientId === "string" &&
    custom.googleClientId.trim().length > 0 &&
    typeof custom.googleClientSecret === "string" &&
    custom.googleClientSecret.trim().length > 0
  ) {
    return {
      available: true,
      source: "custom",
      googleClientId: custom.googleClientId.trim(),
      googleClientSecret: custom.googleClientSecret.trim(),
    };
  }

  const bundled = input.bundledOAuth ?? null;
  if (
    bundled &&
    bundled.available &&
    typeof bundled.googleClientId === "string" &&
    bundled.googleClientId.trim().length > 0 &&
    typeof bundled.googleClientSecret === "string" &&
    bundled.googleClientSecret.trim().length > 0
  ) {
    return {
      available: true,
      source: "bundled",
      googleClientId: bundled.googleClientId.trim(),
      googleClientSecret: bundled.googleClientSecret.trim(),
    };
  }

  return {
    available: false,
    source: "none",
    googleClientId: null,
    googleClientSecret: null,
  };
}
