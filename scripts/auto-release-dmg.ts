import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_OAUTH_CLIENT_ID_ENV,
  BUNDLED_OAUTH_CLIENT_SECRET_ENV,
  validateBundledGoogleOAuthPair,
} from "../electron/bundled-oauth";

export const RETIRED_AUTO_RELEASE_REASON =
  "Local auto-release-dmg.ts is retired; GitHub Actions (.github/workflows/release-dmg.yml) is the single owner of unified macOS + iOS draft-to-publish releases.";

export function resolveLocalBundledOAuthCredentials(
  env: NodeJS.ProcessEnv = process.env,
): { googleClientId: string; googleClientSecret: string } | null {
  const clientId = env[BUNDLED_OAUTH_CLIENT_ID_ENV]?.trim() || "";
  const clientSecret = env[BUNDLED_OAUTH_CLIENT_SECRET_ENV]?.trim() || "";
  if (!clientId || !clientSecret) {
    return null;
  }
  const validated = validateBundledGoogleOAuthPair({
    googleClientId: clientId,
    googleClientSecret: clientSecret,
  });
  if (!validated.ok || !validated.googleClientId || !validated.googleClientSecret) {
    return null;
  }
  return {
    googleClientId: validated.googleClientId,
    googleClientSecret: validated.googleClientSecret,
  };
}

export interface RetiredAutoReleaseOptions {
  repoRoot: string;
  ossRemote?: string;
  ossBranch?: string;
  ossSha?: string;
  updateLocalApp?: boolean;
  skipIosCheck?: boolean;
}

export async function runAutoReleaseDmg(
  _options: RetiredAutoReleaseOptions,
): Promise<{
  status: "released" | "up-to-date" | "skipped";
  tag: string | null;
  reason: string;
}> {
  return {
    status: "skipped",
    tag: null,
    reason: RETIRED_AUTO_RELEASE_REASON,
  };
}

const isMainEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntrypoint) {
  console.log(`[auto-release-dmg] ${RETIRED_AUTO_RELEASE_REASON}`);
}
