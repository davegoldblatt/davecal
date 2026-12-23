export interface GoogleConferenceEntryPoint {
  entryPointType?: string;
  uri?: string;
  label?: string;
}

export interface ConferenceInput {
  conferenceData?: {
    entryPoints?: GoogleConferenceEntryPoint[];
  } | null;
  hangoutLink?: string | null;
  location?: string | null;
  description?: string | null;
  extendedProperties?: {
    private?: Record<string, string>;
    shared?: Record<string, string>;
  };
}

export const DAVECAL_CONFERENCE_URL_PROP = "davecalConferenceUrl";

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

const CONFERENCE_URL_PATTERNS: RegExp[] = [
  /https:\/\/meet\.google\.com\/(?:lookup\/[^\s<>"')]+|_meet\/[^\s<>"')]+|[a-z0-9]{2,}-[a-z0-9]{2,}-[a-z0-9]{2,}[^\s<>"')]*|[a-z0-9-]{6,}[^\s<>"')]*)/i,
  /https:\/\/(?:[a-z0-9-]+\.)?(?:zoom\.us|zoom\.com|zoomgov\.com)\/(?:j|my|w|wc(?:\/join)?|s)\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet)\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?webex\.com\/(?:meet|join|m|wbxmjs)\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?whereby\.com\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?around\.co\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?chime\.aws\/[^\s<>"')]+/i,
  /https:\/\/meet\.jit\.si\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?bluejeans\.com\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?(?:gotomeeting|goto)\.com\/join\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?cal\.com\/video\/[^\s<>"')]+/i,
  /https:\/\/[a-z0-9-]+\.daily\.co\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?riverside\.fm\/studio\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?tuple\.app\/[^\s<>"')]+/i,
  /https:\/\/app\.slack\.com\/huddle\/[^\s<>"')]+/i,
];

function cleanCandidateUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.replace(CONTROL_CHARS_RE, "").trim().replace(/[.,;:!?\])>]+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes a user-configured custom video call URL.
 * Enforces `https://`, no embedded credentials, no control characters, and a valid domain hostname.
 */
export function normalizeCustomConferenceUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned || cleaned.length > 2048) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes(".") || host.startsWith(".") || host.endsWith(".")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function findMatchingUrlInText(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const pattern of CONFERENCE_URL_PATTERNS) {
    const match = text.match(pattern);
    if (match?.[0]) {
      const cleaned = cleanCandidateUrl(match[0]);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

export function extractConferenceUrl(input: ConferenceInput): string | null {
  const entryPoints = input.conferenceData?.entryPoints ?? [];

  for (const ep of entryPoints) {
    if (ep.entryPointType === "video") {
      const cleaned = cleanCandidateUrl(ep.uri);
      if (cleaned) return cleaned;
    }
  }

  for (const ep of entryPoints) {
    if (ep.entryPointType === "more") {
      const matched = findMatchingUrlInText(ep.uri);
      if (matched) return matched;
    }
  }

  const hangout = cleanCandidateUrl(input.hangoutLink);
  if (hangout) return hangout;

  const explicitShared = normalizeCustomConferenceUrl(
    input.extendedProperties?.shared?.[DAVECAL_CONFERENCE_URL_PROP],
  );
  if (explicitShared) return explicitShared;

  const explicitPrivate = normalizeCustomConferenceUrl(
    input.extendedProperties?.private?.[DAVECAL_CONFERENCE_URL_PROP],
  );
  if (explicitPrivate) return explicitPrivate;

  const fromLocation = findMatchingUrlInText(input.location);
  if (fromLocation) return fromLocation;

  const fromDescription = findMatchingUrlInText(input.description);
  if (fromDescription) return fromDescription;

  return null;
}
