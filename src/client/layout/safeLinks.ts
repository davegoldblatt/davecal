import type { MergedCalendarEvent } from "../../types/calendar";
import { ACCOUNT_COLOR_PALETTE } from "../../types/calendar";
import { extractLeadingDateKey, parseDateKey } from "./dateGrid";

export type DescriptionSegment =
  | { type: "text"; text: string }
  | { type: "link"; text: string; href: string };

export type ConferenceProvider =
  | "Google Meet"
  | "Zoom"
  | "Microsoft Teams"
  | "Webex"
  | "Whereby"
  | "Around"
  | "Amazon Chime"
  | "Jitsi Meet"
  | "BlueJeans"
  | "GoTo"
  | "Cal.com Video"
  | "Daily"
  | "Riverside"
  | "Tuple"
  | "Slack Huddle"
  | "Video Call";

const SAFE_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ANCHOR_TAG_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const HREF_ATTR_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const PLAIN_URL_RE = /(?:https?:\/\/|mailto:)[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const BLOCK_BREAK_RE = /<\s*(?:br\s*\/?|\/\s*(?:p|div|li|h[1-6]|tr))\s*>/gi;
const ANY_TAG_RE = /<[^>]*>/g;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Validates and normalizes an external URL, allowing only http:, https:, and mailto: schemes.
 * Returns null for javascript:, data:, vbscript:, malformed strings, or relative paths.
 */
export function sanitizeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return null;

  try {
    const parsed = new URL(cleaned);
    const protocol = parsed.protocol.toLowerCase();
    if (!SAFE_URL_PROTOCOLS.has(protocol)) {
      return null;
    }
    if ((protocol === "http:" || protocol === "https:") && !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes an external HTTPS conference/video call URL.
 * Requires `https://`, no embedded credentials, and a domain hostname containing a dot.
 */
export function normalizeHttpsConferenceUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned || cleaned.length > 2048) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol.toLowerCase() !== "https:") return null;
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

/**
 * Detects a readable video conferencing provider name from a validated conference URL.
 */
export function detectConferenceProvider(url: string | null | undefined): ConferenceProvider {
  const safe = sanitizeExternalUrl(url);
  if (!safe) return "Video Call";
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (host === "meet.google.com" || host.endsWith(".meet.google.com")) {
      return "Google Meet";
    }
    if (
      host === "zoom.us" ||
      host.endsWith(".zoom.us") ||
      host === "zoom.com" ||
      host.endsWith(".zoom.com") ||
      host.endsWith(".zoomgov.com")
    ) {
      return "Zoom";
    }
    if (
      host === "teams.microsoft.com" ||
      host === "teams.live.com" ||
      host.endsWith(".teams.microsoft.com")
    ) {
      return "Microsoft Teams";
    }
    if (host === "webex.com" || host.endsWith(".webex.com")) {
      return "Webex";
    }
    if (host === "whereby.com" || host.endsWith(".whereby.com")) {
      return "Whereby";
    }
    if (host === "around.co" || host.endsWith(".around.co")) {
      return "Around";
    }
    if (host === "chime.aws" || host.endsWith(".chime.aws")) {
      return "Amazon Chime";
    }
    if (host === "meet.jit.si") {
      return "Jitsi Meet";
    }
    if (host === "bluejeans.com" || host.endsWith(".bluejeans.com")) {
      return "BlueJeans";
    }
    if (
      host === "gotomeeting.com" ||
      host.endsWith(".gotomeeting.com") ||
      host === "goto.com" ||
      host.endsWith(".goto.com")
    ) {
      return "GoTo";
    }
    if ((host === "cal.com" || host.endsWith(".cal.com")) && path.includes("/video")) {
      return "Cal.com Video";
    }
    if (host.endsWith(".daily.co")) {
      return "Daily";
    }
    if (host === "riverside.fm" || host.endsWith(".riverside.fm")) {
      return "Riverside";
    }
    if (host === "tuple.app" || host.endsWith(".tuple.app")) {
      return "Tuple";
    }
    if (host === "app.slack.com" && path.startsWith("/huddle")) {
      return "Slack Huddle";
    }
    return "Video Call";
  } catch {
    return "Video Call";
  }
}

/**
 * Decodes common named and numeric HTML character references safely without touching codepoint limits.
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower in NAMED_ENTITIES) {
      return NAMED_ENTITIES[lower];
    }
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    return full;
  });
}

function stripTagsAndDecode(raw: string): string {
  return decodeHtmlEntities(raw.replace(BLOCK_BREAK_RE, "\n").replace(ANY_TAG_RE, ""));
}

function tokenizePlainTextWithUrls(text: string): DescriptionSegment[] {
  const segments: DescriptionSegment[] = [];
  let lastIndex = 0;

  PLAIN_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_URL_RE.exec(text)) !== null) {
    const matchStart = match.index;
    let rawUrl = match[0];

    if (matchStart > lastIndex) {
      segments.push({ type: "text", text: text.slice(lastIndex, matchStart) });
    }

    // Preserve balanced closing parenthesis in URLs (e.g. Wikipedia links) while stripping trailing sentence punctuation.
    let trailing = "";
    const punctMatch = TRAILING_PUNCT_RE.exec(rawUrl);
    if (punctMatch) {
      trailing = punctMatch[0];
      rawUrl = rawUrl.slice(0, -trailing.length);
    }
    while (rawUrl.endsWith(")")) {
      const opens = (rawUrl.match(/\(/g) ?? []).length;
      const closes = (rawUrl.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trailing = `)${trailing}`;
        rawUrl = rawUrl.slice(0, -1);
      } else {
        break;
      }
    }

    const safeUrl = sanitizeExternalUrl(rawUrl);
    if (safeUrl) {
      segments.push({ type: "link", text: rawUrl, href: safeUrl });
    } else {
      segments.push({ type: "text", text: rawUrl });
    }
    if (trailing) {
      segments.push({ type: "text", text: trailing });
    }

    lastIndex = matchStart + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

/**
 * Parses an event description into safe lines of text and validated external links.
 * Decodes HTML entities before URL validation, strips all HTML tags/attributes, and keeps rejected URLs as plain text.
 */
export function tokenizeSafeDescription(rawDescription: string | null | undefined): DescriptionSegment[][] {
  if (!rawDescription) return [];

  const tokens: DescriptionSegment[] = [];
  let lastIndex = 0;

  ANCHOR_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANCHOR_TAG_RE.exec(rawDescription)) !== null) {
    const matchStart = match.index;
    if (matchStart > lastIndex) {
      const plainBefore = stripTagsAndDecode(rawDescription.slice(lastIndex, matchStart));
      tokens.push(...tokenizePlainTextWithUrls(plainBefore));
    }

    const attrs = match[1] ?? "";
    const innerLabel = stripTagsAndDecode(match[2] ?? "").trim();
    const hrefMatch = HREF_ATTR_RE.exec(attrs);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    const decodedHref = decodeHtmlEntities(rawHref);
    const safeHref = sanitizeExternalUrl(decodedHref);

    if (safeHref) {
      tokens.push({ type: "link", text: innerLabel || decodedHref, href: safeHref });
    } else {
      const fallbackText = innerLabel || decodedHref;
      if (fallbackText) {
        tokens.push({ type: "text", text: fallbackText });
      }
    }

    lastIndex = matchStart + match[0].length;
  }

  if (lastIndex < rawDescription.length) {
    const plainAfter = stripTagsAndDecode(rawDescription.slice(lastIndex));
    tokens.push(...tokenizePlainTextWithUrls(plainAfter));
  }

  // Split tokens cleanly across newline boundaries into renderable lines.
  const lines: DescriptionSegment[][] = [[]];
  for (const token of tokens) {
    const parts = token.text.split(/\r?\n/);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (i > 0) {
        lines.push([]);
      }
      if (!part) continue;
      if (token.type === "link") {
        lines[lines.length - 1].push({ type: "link", text: part, href: token.href });
      } else {
        lines[lines.length - 1].push({ type: "text", text: part });
      }
    }
  }

  // Trim leading/trailing completely empty lines while keeping intentional paragraph breaks inside.
  while (lines.length > 0 && lines[0].length === 0) {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1].length === 0) {
    lines.pop();
  }
  return lines;
}

/**
 * Normalizes a hex color string and converts it to an rgba() CSS string with fallback to the default palette color.
 */
export function normalizeHexColor(hex: string | null | undefined): string {
  if (hex && HEX_COLOR_RE.test(hex.trim())) {
    const clean = hex.trim();
    if (clean.length === 4) {
      return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`.toUpperCase();
    }
    return clean.toUpperCase();
  }
  return ACCOUNT_COLOR_PALETTE[0];
}

/**
 * Converts a #RGB or #RRGGBB hex color into rgba(r, g, b, alpha).
 */
export function hexToRgba(hex: string | null | undefined, alpha: number): string {
  const normalized = normalizeHexColor(hex);
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
}

/**
 * Formats a concise compact time label (e.g. "9a", "9:30a", "2:15p").
 */
export function formatCompactTime(isoOrMs: string | number, timeZone: string): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(ms));

  const hour = parts.find((p) => p.type === "hour")?.value ?? "";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  const period = (parts.find((p) => p.type === "dayPeriod")?.value ?? "").toLowerCase().startsWith("p")
    ? "p"
    : "a";
  return minute === "00" ? `${hour}${period}` : `${hour}:${minute}${period}`;
}

/**
 * Formats an event's full readable date and time range in `timeZone`.
 */
export function formatEventTimeRange(event: MergedCalendarEvent, timeZone: string): string {
  if (event.isAllDay) {
    const startKey = extractLeadingDateKey(event.startIso);
    const endKey = extractLeadingDateKey(event.endIso);
    if (startKey) {
      const startParts = parseDateKey(startKey);
      const startDateUtc = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day));
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        weekday: "short",
        month: "short",
        day: "numeric",
      });
      if (!endKey || endKey <= startKey) {
        return `${fmt.format(startDateUtc)} · All day`;
      }
      const endParts = parseDateKey(endKey);
      // Google all-day end date is exclusive; step back 1 day for inclusive display.
      const inclusiveEndUtc = new Date(Date.UTC(endParts.year, endParts.month - 1, endParts.day - 1));
      const inclusiveKey = inclusiveEndUtc.toISOString().slice(0, 10);
      if (inclusiveKey <= startKey) {
        return `${fmt.format(startDateUtc)} · All day`;
      }
      return `${fmt.format(startDateUtc)} – ${fmt.format(inclusiveEndUtc)} · All day`;
    }
  }

  const startMs = Date.parse(event.startIso);
  const endMs = Date.parse(event.endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return `${event.startIso} – ${event.endIso}`;
  }

  const dateFmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const tzFmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "short",
  });

  const startDateLabel = dateFmt.format(new Date(startMs));
  const endDateLabel = dateFmt.format(new Date(endMs));
  const startTzName =
    tzFmt.formatToParts(new Date(startMs)).find((p) => p.type === "timeZoneName")?.value ?? timeZone;
  const endTzName =
    tzFmt.formatToParts(new Date(endMs)).find((p) => p.type === "timeZoneName")?.value ?? timeZone;

  const startTimeLabel = timeFmt.format(new Date(startMs));
  const endTimeLabel = timeFmt.format(new Date(endMs));

  if (startDateLabel === endDateLabel) {
    if (startTzName !== endTzName) {
      return `${startDateLabel} · ${startTimeLabel} ${startTzName} – ${endTimeLabel} ${endTzName}`;
    }
    return `${startDateLabel} · ${startTimeLabel} – ${endTimeLabel} ${startTzName}`;
  }
  if (startTzName !== endTzName) {
    return `${startDateLabel}, ${startTimeLabel} ${startTzName} – ${endDateLabel}, ${endTimeLabel} ${endTzName}`;
  }
  return `${startDateLabel}, ${startTimeLabel} – ${endDateLabel}, ${endTimeLabel} ${startTzName}`;
}
