import type {
  MergedAccountParticipation,
  MergedCalendarEvent,
} from "../../types/calendar";
import { resolveDisplayTimeZone, resolveEventDateKey } from "./dates";

export interface RsvpTarget {
  mergeKey: string;
  accountId: string;
  eventId: string;
  subCalendarId?: string;
}

export interface RsvpPreference {
  accountId?: string | null;
  eventId?: string | null;
  subCalendarId?: string | null;
}

export interface JoinableMeetingTarget {
  event: MergedCalendarEvent;
  url: string;
  source: "selected" | "active" | "upcoming";
}

const KNOWN_VIDEO_HOST_PATTERNS: readonly RegExp[] = [
  /(^|\.)meet\.google\.com$/i,
  /(^|\.)zoom\.us$/i,
  /(^|\.)zoom\.com$/i,
  /(^|\.)zoomgov\.com$/i,
  /(^|\.)teams\.microsoft\.com$/i,
  /(^|\.)teams\.live\.com$/i,
  /(^|\.)webex\.com$/i,
  /(^|\.)around\.co$/i,
  /(^|\.)whereby\.com$/i,
  /(^|\.)chime\.aws$/i,
  /(^|\.)meet\.jit\.si$/i,
  /(^|\.)bluejeans\.com$/i,
  /(^|\.)gotomeeting\.com$/i,
  /(^|\.)goto\.com$/i,
  /(^|\.)daily\.co$/i,
  /(^|\.)riverside\.fm$/i,
  /(^|\.)tuple\.app$/i,
];

const URL_IN_TEXT_REGEX = /https?:\/\/[^\s<>"')\]}]+/gi;

/**
 * Validate that a URL is an http/https link so javascript:/data:/file: links are never opened.
 */
export function sanitizeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim().replace(/[),.;>]+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isKnownMeetingUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (KNOWN_VIDEO_HOST_PATTERNS.some((pattern) => pattern.test(host))) {
      return true;
    }
    if (host === "cal.com" || host.endsWith(".cal.com")) {
      return parsed.pathname.toLowerCase().includes("/video");
    }
    if (host === "app.slack.com") {
      return parsed.pathname.toLowerCase().startsWith("/huddle/");
    }
    return false;
  } catch {
    return false;
  }
}

function findMeetingUrlInText(text: string | null | undefined): string | null {
  if (!text) return null;
  const matches = text.match(URL_IN_TEXT_REGEX);
  if (!matches) return null;
  for (const candidate of matches) {
    const safe = sanitizeHttpUrl(candidate);
    if (safe && isKnownMeetingUrl(safe)) {
      return safe;
    }
  }
  return null;
}

/**
 * Extract the meeting join URL from `conferenceUrl` or recognized conferencing hosts in
 * `location`/`description`, ignoring ordinary non-meeting agenda links.
 */
export function extractMeetingUrl(event: MergedCalendarEvent): string | null {
  const direct = sanitizeHttpUrl(event.conferenceUrl);
  if (direct) return direct;

  return findMeetingUrlInText(event.location) ?? findMeetingUrlInText(event.description);
}

function parseIsoMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

/**
 * Sort merged events deterministically in visual chronological order for `timeZone`,
 * ordering all-day events by their displayed calendar date before timed events on that day.
 */
export function sortEventsChronologically(
  events: readonly MergedCalendarEvent[],
  timeZone?: string
): MergedCalendarEvent[] {
  const tz = resolveDisplayTimeZone(timeZone);
  const decorated = events.map((event) => ({
    event,
    dateKey: resolveEventDateKey(event, tz),
    startMs: parseIsoMs(event.startIso),
    endMs: parseIsoMs(event.endIso),
  }));

  decorated.sort((a, b) => {
    const dayCmp = a.dateKey.localeCompare(b.dateKey);
    if (dayCmp !== 0) return dayCmp;

    if (a.event.isAllDay !== b.event.isAllDay) {
      return a.event.isAllDay ? -1 : 1;
    }

    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.endMs !== b.endMs) return a.endMs - b.endMs;

    const titleCmp = a.event.title.localeCompare(b.event.title);
    if (titleCmp !== 0) return titleCmp;

    return a.event.mergeKey.localeCompare(b.event.mergeKey);
  });

  return decorated.map((item) => item.event);
}

/**
 * Cycle focus forward (`1`) or backward (`-1`) through visible events in chronological order.
 */
export function stepFocusedEvent(
  visibleEvents: readonly MergedCalendarEvent[],
  currentMergeKey: string | null,
  direction: 1 | -1,
  timeZone?: string
): MergedCalendarEvent | null {
  const ordered = sortEventsChronologically(visibleEvents, timeZone);
  if (ordered.length === 0) return null;

  if (!currentMergeKey) {
    return direction === 1 ? ordered[0] : ordered[ordered.length - 1];
  }

  const currentIdx = ordered.findIndex((evt) => evt.mergeKey === currentMergeKey);
  if (currentIdx === -1) {
    return direction === 1 ? ordered[0] : ordered[ordered.length - 1];
  }

  const nextIdx = (currentIdx + direction + ordered.length) % ordered.length;
  return ordered[nextIdx];
}

/**
 * Find an event in a list by its `mergeKey`.
 */
export function findEventByMergeKey(
  events: readonly MergedCalendarEvent[],
  mergeKey: string | null | undefined
): MergedCalendarEvent | null {
  if (!mergeKey) return null;
  return events.find((evt) => evt.mergeKey === mergeKey) ?? null;
}

function isWritableRole(accessRole: string): boolean {
  return accessRole === "owner" || accessRole === "writer";
}

function rankParticipation(
  p: MergedAccountParticipation,
  primaryAccountId: string
): number {
  let score = 0;
  if (isWritableRole(p.accessRole)) score += 100;
  if (!p.isMutedCalendar) score += 20;
  if (p.accountId === primaryAccountId) score += 10;
  if (p.selfResponseStatus !== null) score += 5;
  return score;
}

function pickHighestRanked(
  candidates: readonly MergedAccountParticipation[],
  primaryAccountId: string
): MergedAccountParticipation | null {
  if (candidates.length === 0) return null;
  let best = candidates[0];
  let bestScore = rankParticipation(best, primaryAccountId);
  for (let i = 1; i < candidates.length; i++) {
    const score = rankParticipation(candidates[i], primaryAccountId);
    if (score > bestScore) {
      best = candidates[i];
      bestScore = score;
    }
  }
  return best;
}

/**
 * Resolve the exact `(accountId, eventId, subCalendarId)` copy that should receive an RSVP.
 * Supports multi-calendar copies within the same account by matching `eventId` /
 * `subCalendarId` first and preferring writable, non-muted calendars over read-only ones.
 */
export function resolveRsvpTarget(
  event: MergedCalendarEvent,
  preference?: RsvpPreference | string | null
): RsvpTarget {
  const pref: RsvpPreference =
    typeof preference === "string"
      ? { accountId: preference }
      : preference ?? {};
  const participations = event.participations;

  if (pref.eventId) {
    const exactEventMatch = participations.find(
      (p) =>
        p.eventId === pref.eventId &&
        (!pref.accountId || p.accountId === pref.accountId)
    );
    if (exactEventMatch) {
      return {
        mergeKey: event.mergeKey,
        accountId: exactEventMatch.accountId,
        eventId: exactEventMatch.eventId,
        subCalendarId: exactEventMatch.subCalendarId,
      };
    }
  }

  if (pref.subCalendarId) {
    const subMatches = participations.filter(
      (p) =>
        p.subCalendarId === pref.subCalendarId &&
        (!pref.accountId || p.accountId === pref.accountId)
    );
    const chosenSub = pickHighestRanked(subMatches, event.primaryAccountId);
    if (chosenSub) {
      return {
        mergeKey: event.mergeKey,
        accountId: chosenSub.accountId,
        eventId: chosenSub.eventId,
        subCalendarId: chosenSub.subCalendarId,
      };
    }
  }

  if (pref.accountId) {
    const accountMatches = participations.filter(
      (p) => p.accountId === pref.accountId
    );
    const chosenAcct = pickHighestRanked(accountMatches, event.primaryAccountId);
    if (chosenAcct) {
      return {
        mergeKey: event.mergeKey,
        accountId: chosenAcct.accountId,
        eventId: chosenAcct.eventId,
        subCalendarId: chosenAcct.subCalendarId,
      };
    }
  }

  const chosen = pickHighestRanked(participations, event.primaryAccountId);
  if (chosen) {
    return {
      mergeKey: event.mergeKey,
      accountId: chosen.accountId,
      eventId: chosen.eventId,
      subCalendarId: chosen.subCalendarId,
    };
  }

  return {
    mergeKey: event.mergeKey,
    accountId: event.primaryAccountId,
    eventId: event.primaryEventId,
  };
}

/**
 * Resolve which video meeting `v` should open:
 * 1) `targetEvent` (selected or focused) if it carries a valid meeting URL.
 * 2) Otherwise the currently active (`start <= now < end`) eligible meeting across cached events.
 * 3) Otherwise the next upcoming (`start > now`) eligible meeting across cached events.
 */
export function resolveJoinableMeeting(
  events: readonly MergedCalendarEvent[],
  targetEvent?: MergedCalendarEvent | null,
  now: Date = new Date()
): JoinableMeetingTarget | null {
  if (targetEvent) {
    const selectedUrl = extractMeetingUrl(targetEvent);
    if (selectedUrl) {
      return { event: targetEvent, url: selectedUrl, source: "selected" };
    }
  }

  const nowMs = now.getTime();
  const candidates: Array<{
    event: MergedCalendarEvent;
    url: string;
    startMs: number;
    endMs: number;
  }> = [];

  for (const event of events) {
    if (
      event.status === "cancelled" ||
      event.isDeclinedAll ||
      event.isMutedOnly ||
      event.isAllDay
    ) {
      continue;
    }
    const url = extractMeetingUrl(event);
    if (!url) continue;

    const startMs = Date.parse(event.startIso);
    const endMs = Date.parse(event.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

    candidates.push({ event, url, startMs, endMs });
  }

  const active = candidates
    .filter((c) => c.startMs <= nowMs && nowMs < c.endMs)
    .sort((a, b) => {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.event.isTentativeOnly !== b.event.isTentativeOnly) {
        return a.event.isTentativeOnly ? 1 : -1;
      }
      return a.event.mergeKey.localeCompare(b.event.mergeKey);
    });

  if (active.length > 0) {
    return { event: active[0].event, url: active[0].url, source: "active" };
  }

  const upcoming = candidates
    .filter((c) => c.startMs > nowMs)
    .sort((a, b) => {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.event.isTentativeOnly !== b.event.isTentativeOnly) {
        return a.event.isTentativeOnly ? 1 : -1;
      }
      return a.event.mergeKey.localeCompare(b.event.mergeKey);
    });

  if (upcoming.length > 0) {
    return { event: upcoming[0].event, url: upcoming[0].url, source: "upcoming" };
  }

  return null;
}
