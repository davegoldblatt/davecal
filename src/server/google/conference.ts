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
}

const CONFERENCE_URL_PATTERNS: RegExp[] = [
  /https:\/\/meet\.google\.com\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[^\s<>"')]+)/i,
  /https:\/\/(?:[a-z0-9-]+\.)?zoom\.us\/(?:j|my|w|wc\/join)\/[^\s<>"')]+/i,
  /https:\/\/teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet)\/[^\s<>"')]+/i,
  /https:\/\/(?:[a-z0-9-]+\.)?webex\.com\/(?:meet|join)\/[^\s<>"')]+/i,
];

function cleanCandidateUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[.,;:!?\])>]+$/, "");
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

  const fromLocation = findMatchingUrlInText(input.location);
  if (fromLocation) return fromLocation;

  const fromDescription = findMatchingUrlInText(input.description);
  if (fromDescription) return fromDescription;

  return null;
}
