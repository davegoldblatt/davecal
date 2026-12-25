import type { MergedCalendarEvent } from "../../types/calendar";

export interface IndexedEventEntry {
  event: MergedCalendarEvent;
  titleLower: string;
  attendeesLower: string;
  shortLabelsLower: string[];
  accountsLower: string;
  locationLower: string;
  descriptionLower: string;
  combinedLower: string;
  startMs: number;
}

export interface EventSearchIndex {
  entries: IndexedEventEntry[];
}

export interface SearchEventHit {
  event: MergedCalendarEvent;
  score: number;
  matchedFields: Array<"title" | "attendees" | "account" | "location" | "description">;
}

export interface SearchEventsOptions {
  limit?: number;
  now?: Date;
  includeCancelled?: boolean;
  includeDeclined?: boolean;
}

export interface EventSearchResult {
  hits: SearchEventHit[];
  totalMatches: number;
  elapsedMs: number;
}

function nowTimingMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  if (perf && typeof perf.now === "function") {
    return perf.now();
  }
  return Date.now();
}

function isBoundaryMatch(haystack: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = haystack.charCodeAt(idx - 1);
  // Treat whitespace, punctuation, and separators as word boundaries.
  return !(
    (prev >= 48 && prev <= 57) || // 0-9
    (prev >= 65 && prev <= 90) || // A-Z
    (prev >= 97 && prev <= 122) // a-z
  );
}

function matchStrength(
  haystack: string,
  needle: string
): "none" | "whole" | "boundary" | "substring" {
  let idx = haystack.indexOf(needle);
  if (idx === -1) return "none";

  let best: "boundary" | "substring" = "substring";
  while (idx !== -1) {
    if (isBoundaryMatch(haystack, idx)) {
      const afterIdx = idx + needle.length;
      if (afterIdx >= haystack.length) return "whole";
      const next = haystack.charCodeAt(afterIdx);
      const nextIsAlnum =
        (next >= 48 && next <= 57) ||
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122);
      if (!nextIsAlnum) return "whole";
      best = "boundary";
    }
    idx = haystack.indexOf(needle, idx + 1);
  }
  return best;
}

/**
 * Pre-normalize merged event fields once so keystroke queries scan in <5ms.
 */
export function buildEventSearchIndex(
  events: readonly MergedCalendarEvent[]
): EventSearchIndex {
  const entries: IndexedEventEntry[] = new Array(events.length);

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const titleLower = event.title.toLowerCase();

    const attendeeParts: string[] = [];
    for (let j = 0; j < event.attendees.length; j++) {
      const att = event.attendees[j];
      if (att.displayName) attendeeParts.push(att.displayName);
      if (att.email) attendeeParts.push(att.email);
    }
    const attendeesLower = attendeeParts.join(" ").toLowerCase();

    const shortLabelSet = new Set<string>([event.primaryShortLabel.toLowerCase()]);
    const accountParts: string[] = [event.primaryShortLabel];
    for (let j = 0; j < event.participations.length; j++) {
      const p = event.participations[j];
      shortLabelSet.add(p.shortLabel.toLowerCase());
      accountParts.push(p.shortLabel);
      accountParts.push(p.email);
    }
    const shortLabelsLower = Array.from(shortLabelSet);
    const accountsLower = accountParts.join(" ").toLowerCase();

    const locationLower = (event.location ?? "").toLowerCase();
    const descriptionLower = (event.description ?? "").toLowerCase();
    const combinedLower = `${titleLower}\n${attendeesLower}\n${accountsLower}\n${locationLower}\n${descriptionLower}`;

    const parsedStart = Date.parse(event.startIso);
    entries[i] = {
      event,
      titleLower,
      attendeesLower,
      shortLabelsLower,
      accountsLower,
      locationLower,
      descriptionLower,
      combinedLower,
      startMs: Number.isFinite(parsedStart) ? parsedStart : 0,
    };
  }

  return { entries };
}

function isSearchIndex(
  source: EventSearchIndex | readonly MergedCalendarEvent[]
): source is EventSearchIndex {
  return !Array.isArray(source) && "entries" in source;
}

/**
 * Ranked client-side search across title, attendees, account `shortLabel`, location, and description.
 */
export function searchEvents(
  source: EventSearchIndex | readonly MergedCalendarEvent[],
  query: string,
  options?: SearchEventsOptions
): EventSearchResult {
  const startedAt = nowTimingMs();
  const index = isSearchIndex(source) ? source : buildEventSearchIndex(source);
  const limit = Math.max(1, options?.limit ?? 50);
  const nowMs = (options?.now ?? new Date()).getTime();
  const includeCancelled = options?.includeCancelled ?? false;
  const includeDeclined = options?.includeDeclined ?? true;

  const trimmed = query.trim().toLowerCase();
  const tokens = trimmed.length > 0 ? trimmed.split(/\s+/).filter(Boolean) : [];

  const matched: Array<{ hit: SearchEventHit; distanceMs: number; startMs: number }> = [];

  for (let i = 0; i < index.entries.length; i++) {
    const entry = index.entries[i];
    const event = entry.event;

    if (!includeCancelled && event.status === "cancelled") continue;
    if (!includeDeclined && event.isDeclinedAll) continue;

    if (tokens.length === 0) {
      const diff = entry.startMs - nowMs;
      // Prefer upcoming events first, then recent past events when query is empty.
      const proximityRank = diff >= -3_600_000 ? 100 - Math.min(80, Math.abs(diff) / 86_400_000) : 10 / (1 + Math.abs(diff) / 86_400_000);
      matched.push({
        hit: { event, score: proximityRank, matchedFields: [] },
        distanceMs: Math.abs(diff),
        startMs: entry.startMs,
      });
      continue;
    }

    let allTokensPresent = true;
    for (let t = 0; t < tokens.length; t++) {
      if (!entry.combinedLower.includes(tokens[t])) {
        allTokensPresent = false;
        break;
      }
    }
    if (!allTokensPresent) continue;

    let score = 0;
    const fieldSet = new Set<SearchEventHit["matchedFields"][number]>();

    if (entry.titleLower === trimmed) {
      score += 1200;
      fieldSet.add("title");
    } else if (entry.titleLower.startsWith(trimmed)) {
      score += 800;
      fieldSet.add("title");
    }

    for (let s = 0; s < entry.shortLabelsLower.length; s++) {
      const label = entry.shortLabelsLower[s];
      if (label === trimmed) {
        score += 180;
        fieldSet.add("account");
        break;
      }
      if (label.startsWith(trimmed)) {
        score += 90;
        fieldSet.add("account");
      }
    }

    if (tokens.length > 1) {
      if (entry.attendeesLower.includes(trimmed)) {
        score += 180;
        fieldSet.add("attendees");
      }
      if (entry.locationLower.includes(trimmed)) {
        score += 70;
        fieldSet.add("location");
      }
    }

    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];

      const titleMatch = matchStrength(entry.titleLower, tok);
      if (titleMatch !== "none") {
        fieldSet.add("title");
        score +=
          titleMatch === "whole"
            ? 600
            : titleMatch === "boundary"
            ? 520
            : 420;
      }

      const attMatch = matchStrength(entry.attendeesLower, tok);
      if (attMatch !== "none") {
        fieldSet.add("attendees");
        score +=
          attMatch === "whole"
            ? 270
            : attMatch === "boundary"
            ? 190
            : 110;
      }

      const acctMatch = matchStrength(entry.accountsLower, tok);
      if (acctMatch !== "none") {
        fieldSet.add("account");
        score +=
          acctMatch === "whole"
            ? 80
            : acctMatch === "boundary"
            ? 65
            : 50;
      }

      const locMatch = matchStrength(entry.locationLower, tok);
      if (locMatch !== "none") {
        fieldSet.add("location");
        score += locMatch === "substring" ? 35 : 55;
      }

      if (entry.descriptionLower.includes(tok)) {
        fieldSet.add("description");
        score += 20;
      }
    }

    const daysAway = Math.abs(entry.startMs - nowMs) / 86_400_000;
    // Small recency tie-breaker (0..25) keeps match-field hierarchy only dominant.
    score += 25 / (1 + daysAway / 14);
    if (event.isDeclinedAll) {
      score -= 15;
    }

    matched.push({
      hit: {
        event,
        score,
        matchedFields: Array.from(fieldSet),
      },
      distanceMs: Math.abs(entry.startMs - nowMs),
      startMs: entry.startMs,
    });
  }

  matched.sort((a, b) => {
    if (a.hit.score !== b.hit.score) return b.hit.score - a.hit.score;
    if (a.distanceMs !== b.distanceMs) return a.distanceMs - b.distanceMs;
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return a.hit.event.mergeKey.localeCompare(b.hit.event.mergeKey);
  });

  const hits = matched.slice(0, limit).map((item) => item.hit);
  const elapsedMs = nowTimingMs() - startedAt;

  return {
    hits,
    totalMatches: matched.length,
    elapsedMs,
  };
}
