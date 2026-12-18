import type { AccountRecord, CalendarEventRecord } from "@/types/calendar";

export type AttendeeSuggestionInput =
  | string
  | {
      email: string;
      displayName?: string | null;
      frequency?: number;
      lastSeenIso?: string;
    };

export interface AttendeeSuggestion {
  email: string;
  displayName: string | null;
  frequency: number;
  lastSeenIso: string;
}

export function buildAttendeeSuggestions(
  events: CalendarEventRecord[],
  accounts: AccountRecord[] = [],
): AttendeeSuggestion[] {
  const selfEmails = new Set(accounts.map((a) => a.email.trim().toLowerCase()));
  const byEmail = new Map<string, AttendeeSuggestion>();

  for (const event of events) {
    if (event.deletedAt || event.status === "cancelled") {
      continue;
    }
    const eventTime = event.updatedAt || event.startIso;
    for (const attendee of event.attendees) {
      const email = attendee.email?.trim().toLowerCase();
      if (!email || attendee.self || selfEmails.has(email)) {
        continue;
      }
      const existing = byEmail.get(email);
      if (existing) {
        existing.frequency += 1;
        if (!existing.displayName && attendee.displayName) {
          existing.displayName = attendee.displayName.trim() || null;
        }
        if (eventTime > existing.lastSeenIso) {
          existing.lastSeenIso = eventTime;
        }
      } else {
        byEmail.set(email, {
          email,
          displayName: attendee.displayName?.trim() || null,
          frequency: 1,
          lastSeenIso: eventTime,
        });
      }
    }
  }

  return Array.from(byEmail.values()).sort(sortSuggestions);
}

export function normalizeAttendeeInputs(
  inputs: AttendeeSuggestionInput[],
): AttendeeSuggestion[] {
  const byEmail = new Map<string, AttendeeSuggestion>();
  for (const item of inputs) {
    const rawEmail = typeof item === "string" ? item : item.email;
    const email = rawEmail.trim().toLowerCase();
    if (!email || !email.includes("@")) {
      continue;
    }
    const displayName =
      typeof item === "string" ? null : item.displayName?.trim() || null;
    const frequency = typeof item === "string" ? 1 : (item.frequency ?? 1);
    const lastSeenIso = typeof item === "string" ? "" : (item.lastSeenIso ?? "");
    const existing = byEmail.get(email);
    if (existing) {
      existing.frequency = Math.max(existing.frequency, frequency);
      if (!existing.displayName && displayName) {
        existing.displayName = displayName;
      }
      if (lastSeenIso > existing.lastSeenIso) {
        existing.lastSeenIso = lastSeenIso;
      }
    } else {
      byEmail.set(email, { email, displayName, frequency, lastSeenIso });
    }
  }
  return Array.from(byEmail.values()).sort(sortSuggestions);
}

export function filterAttendeeSuggestions(
  suggestions: AttendeeSuggestion[],
  query: string,
  excludeEmails: string[] = [],
  limit = 6,
): AttendeeSuggestion[] {
  const excluded = new Set(excludeEmails.map((e) => e.trim().toLowerCase()));
  const q = query.trim().toLowerCase();
  if (!q) {
    return [];
  }

  const scored: Array<{ suggestion: AttendeeSuggestion; score: number }> = [];
  for (const suggestion of suggestions) {
    if (excluded.has(suggestion.email)) {
      continue;
    }
    const email = suggestion.email;
    const name = (suggestion.displayName ?? "").toLowerCase();
    const localPart = email.split("@")[0] ?? "";

    let matchScore = 0;
    if (email.startsWith(q)) {
      matchScore = 400;
    } else if (localPart.startsWith(q)) {
      matchScore = 350;
    } else if (name.startsWith(q)) {
      matchScore = 300;
    } else if (name.split(/\s+/).some((part) => part.startsWith(q))) {
      matchScore = 250;
    } else if (email.includes(q) || name.includes(q)) {
      matchScore = 100;
    }

    if (matchScore > 0) {
      scored.push({ suggestion, score: matchScore });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return sortSuggestions(a.suggestion, b.suggestion);
  });

  return scored.slice(0, limit).map((entry) => entry.suggestion);
}

function sortSuggestions(a: AttendeeSuggestion, b: AttendeeSuggestion): number {
  if (b.frequency !== a.frequency) {
    return b.frequency - a.frequency;
  }
  if (b.lastSeenIso !== a.lastSeenIso) {
    return b.lastSeenIso.localeCompare(a.lastSeenIso);
  }
  return a.email.localeCompare(b.email);
}
