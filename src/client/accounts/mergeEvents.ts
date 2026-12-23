import type {
  AccountRecord,
  AttendeeRecord,
  CalendarEventRecord,
  EventStatus,
  MergedAccountParticipation,
  MergedCalendarEvent,
  ResponseStatus,
  SubCalendarRecord,
} from "../../types/calendar";
import { compareChangeSeq } from "../cache/calendarStore";
import {
  getVisibleAccountIds,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "./visibility";

export interface MergeCrossAccountEventsInput {
  events: readonly CalendarEventRecord[];
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  soloAccountId?: string | null;
}

interface CandidateParticipation {
  event: CalendarEventRecord;
  account: AccountRecord;
  accountEmailLower: string;
  calendar: SubCalendarRecord;
  accountOrder: number;
  startSortMs: number;
}

const RESPONSE_RANK: Record<ResponseStatus, number> = {
  accepted: 0,
  tentative: 1,
  needsAction: 2,
  declined: 4,
};

const ACCESS_ROLE_RANK: Record<string, number> = {
  owner: 0,
  writer: 1,
  reader: 2,
  freeBusyReader: 3,
};

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isNewerEventCopy(
  candidate: CalendarEventRecord,
  current: CalendarEventRecord,
): boolean {
  const seqCmp = compareChangeSeq(candidate.changeSeq, current.changeSeq);
  if (seqCmp !== 0) {
    return seqCmp > 0;
  }

  const candUpdatedMs = parseTimestampMs(candidate.updatedAt);
  const currUpdatedMs = parseTimestampMs(current.updatedAt);
  if (candUpdatedMs !== null && currUpdatedMs !== null && candUpdatedMs !== currUpdatedMs) {
    return candUpdatedMs > currUpdatedMs;
  }
  const updatedCmp = compareCodeUnits(candidate.updatedAt, current.updatedAt);
  if (updatedCmp !== 0) {
    return updatedCmp > 0;
  }

  // Deterministic tie-breaker: prefer deleted/cancelled records if metadata matches exactly.
  const candTombstoned = candidate.deletedAt !== null || candidate.status === "cancelled";
  const currTombstoned = current.deletedAt !== null || current.status === "cancelled";
  if (candTombstoned !== currTombstoned) {
    return candTombstoned;
  }
  return false;
}

function normalizeICalUid(iCalUid: string | null): string | null {
  if (iCalUid === null) return null;
  const trimmed = iCalUid.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeCanonicalStartKeyAndSortMs(
  startIso: string,
  isAllDay: boolean,
): { startKey: string; sortMs: number } {
  const trimmed = startIso.trim();
  if (isAllDay) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (match) {
      return {
        startKey: `allday:${match[0]}`,
        sortMs: Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
      };
    }
    const ms = parseTimestampMs(trimmed);
    if (ms !== null) {
      return {
        startKey: `allday:${new Date(ms).toISOString().slice(0, 10)}`,
        sortMs: ms,
      };
    }
    return {
      startKey: `allday:${trimmed}`,
      sortMs: Number.MAX_SAFE_INTEGER,
    };
  }

  const ms = parseTimestampMs(trimmed);
  if (ms !== null) {
    return {
      startKey: `timed:${ms}`,
      sortMs: ms,
    };
  }
  return {
    startKey: `timed:${trimmed}`,
    sortMs: Number.MAX_SAFE_INTEGER,
  };
}

function getCanonicalSortTimeMs(iso: string, isAllDay: boolean): number {
  const trimmed = iso.trim();
  if (isAllDay) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (match) {
      return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    }
  }
  const ms = parseTimestampMs(trimmed);
  return ms ?? Number.MAX_SAFE_INTEGER;
}

function compareCandidates(a: CandidateParticipation, b: CandidateParticipation): number {
  if (a.calendar.muted !== b.calendar.muted) {
    return a.calendar.muted ? 1 : -1;
  }

  const aRespRank =
    a.event.selfResponseStatus === null ? 3 : RESPONSE_RANK[a.event.selfResponseStatus];
  const bRespRank =
    b.event.selfResponseStatus === null ? 3 : RESPONSE_RANK[b.event.selfResponseStatus];
  if (aRespRank !== bRespRank) {
    return aRespRank - bRespRank;
  }

  const aOrganizer =
    a.event.organizerEmail !== null &&
    a.event.organizerEmail.toLowerCase() === a.accountEmailLower;
  const bOrganizer =
    b.event.organizerEmail !== null &&
    b.event.organizerEmail.toLowerCase() === b.accountEmailLower;
  if (aOrganizer !== bOrganizer) {
    return aOrganizer ? -1 : 1;
  }

  const aRoleRank = ACCESS_ROLE_RANK[a.calendar.accessRole] ?? 4;
  const bRoleRank = ACCESS_ROLE_RANK[b.calendar.accessRole] ?? 4;
  if (aRoleRank !== bRoleRank) {
    return aRoleRank - bRoleRank;
  }

  if (a.calendar.primary !== b.calendar.primary) {
    return a.calendar.primary ? -1 : 1;
  }

  if (a.accountOrder !== b.accountOrder) {
    return a.accountOrder - b.accountOrder;
  }

  const calCmp = compareCodeUnits(a.calendar.id, b.calendar.id);
  if (calCmp !== 0) {
    return calCmp;
  }

  return compareCodeUnits(a.event.id, b.event.id);
}

function pickFirstNonBlankField<
  K extends
    | "title"
    | "description"
    | "location"
    | "htmlLink"
    | "conferenceUrl"
    | "timeZone"
    | "organizerEmail"
    | "recurringEventId",
>(ranked: readonly CandidateParticipation[], key: K): CalendarEventRecord[K] | null {
  for (let i = 0; i < ranked.length; i += 1) {
    const val = ranked[i].event[key];
    if (val !== null && val.trim().length > 0) {
      return val;
    }
  }
  for (let i = 0; i < ranked.length; i += 1) {
    const val = ranked[i].event[key];
    if (val !== null) {
      return val;
    }
  }
  return null;
}

function mergeAttendees(ranked: readonly CandidateParticipation[]): AttendeeRecord[] {
  let totalCount = 0;
  for (let i = 0; i < ranked.length; i += 1) {
    totalCount += ranked[i].event.attendees.length;
  }
  if (totalCount === 0) {
    return [];
  }

  const byEmail = new Map<string, AttendeeRecord>();
  for (let i = 0; i < ranked.length; i += 1) {
    const attendees = ranked[i].event.attendees;
    for (let j = 0; j < attendees.length; j += 1) {
      const attendee = attendees[j];
      const key = attendee.email.trim().toLowerCase();
      if (!key) continue;
      const existing = byEmail.get(key);
      if (!existing) {
        byEmail.set(key, attendee);
      } else {
        const nextDisplayName = existing.displayName ?? attendee.displayName;
        const nextOrganizer = existing.organizer || attendee.organizer;
        const nextSelf = existing.self || attendee.self;
        if (
          nextDisplayName !== existing.displayName ||
          nextOrganizer !== existing.organizer ||
          nextSelf !== existing.self
        ) {
          byEmail.set(key, {
            ...existing,
            displayName: nextDisplayName,
            organizer: nextOrganizer,
            self: nextSelf,
          });
        }
      }
    }
  }
  return Array.from(byEmail.values());
}

function maxUpdatedAt(ranked: readonly CandidateParticipation[]): string {
  let best = ranked[0].event.updatedAt;
  let bestMs = parseTimestampMs(best);
  for (let i = 1; i < ranked.length; i += 1) {
    const next = ranked[i].event.updatedAt;
    const nextMs = parseTimestampMs(next);
    if (nextMs !== null && bestMs !== null) {
      if (nextMs > bestMs) {
        best = next;
        bestMs = nextMs;
      }
    } else if (compareCodeUnits(next, best) > 0) {
      best = next;
      bestMs = nextMs;
    }
  }
  return best;
}

export interface ComputeEventMergeKeyInput {
  iCalUid: string | null;
  eventId: string;
  startIso: string;
  isAllDay: boolean;
}

/**
 * Computes the canonical `MergedCalendarEvent.mergeKey` for an event copy.
 * Shared across `mergeCrossAccountEvents`, drag-and-drop optimistic selection tracking,
 * and recurring-series destination collision checks so keys never drift.
 */
export function computeEventMergeKey(input: ComputeEventMergeKeyInput): string {
  const normalizedUid = normalizeICalUid(input.iCalUid);
  if (normalizedUid !== null) {
    const startInfo = computeCanonicalStartKeyAndSortMs(input.startIso, input.isAllDay);
    return `uid:${normalizedUid}::${startInfo.startKey}`;
  }
  return `event:${input.eventId}`;
}

export function mergeCrossAccountEvents(
  input: MergeCrossAccountEventsInput,
): MergedCalendarEvent[] {
  const orderedAccounts = sortAccountsDeterministically(input.accounts);
  const accountById = new Map<string, AccountRecord>();
  const accountEmailLowerById = new Map<string, string>();
  const accountOrderMap = new Map<string, number>();
  orderedAccounts.forEach((account, index) => {
    accountById.set(account.id, account);
    accountEmailLowerById.set(account.id, account.email.toLowerCase());
    accountOrderMap.set(account.id, index);
  });

  const effectiveSolo = resolveSoloAccountId(
    orderedAccounts,
    input.soloAccountId ?? null,
  );
  const visibleAccountIds = getVisibleAccountIds(orderedAccounts, effectiveSolo);

  const visibleCalendarById = new Map<string, SubCalendarRecord>();
  for (const cal of input.calendars) {
    if (cal.visible && visibleAccountIds.has(cal.accountId)) {
      visibleCalendarById.set(cal.id, cal);
    }
  }

  // Deduplicate conflicting copies by event.id before filtering cancelled/deleted records
  // so a stale active copy can never slip past a newer cancellation/tombstone.
  const latestByEventId = new Map<string, CalendarEventRecord>();
  for (const event of input.events) {
    const existing = latestByEventId.get(event.id);
    if (!existing || isNewerEventCopy(event, existing)) {
      latestByEventId.set(event.id, event);
    }
  }

  const groups = new Map<
    string,
    { normalizedUid: string | null; items: CandidateParticipation[] }
  >();

  for (const event of latestByEventId.values()) {
    if (event.deletedAt !== null || event.status === "cancelled") {
      continue;
    }
    const account = accountById.get(event.accountId);
    if (!account || !visibleAccountIds.has(account.id)) {
      continue;
    }
    const calendar = visibleCalendarById.get(event.subCalendarId);
    if (!calendar || calendar.accountId !== account.id) {
      continue;
    }

    const normalizedUid = normalizeICalUid(event.iCalUid);
    const mergeKey = computeEventMergeKey({
      iCalUid: event.iCalUid,
      eventId: event.id,
      startIso: event.startIso,
      isAllDay: event.isAllDay,
    });
    const startSortMs =
      normalizedUid !== null
        ? computeCanonicalStartKeyAndSortMs(event.startIso, event.isAllDay).sortMs
        : getCanonicalSortTimeMs(event.startIso, event.isAllDay);

    let group = groups.get(mergeKey);
    if (!group) {
      group = { normalizedUid, items: [] };
      groups.set(mergeKey, group);
    }
    group.items.push({
      event,
      account,
      accountEmailLower: accountEmailLowerById.get(account.id) ?? account.email.toLowerCase(),
      calendar,
      accountOrder: accountOrderMap.get(account.id) ?? Number.MAX_SAFE_INTEGER,
      startSortMs,
    });
  }

  const sortable: Array<{
    event: MergedCalendarEvent;
    startMs: number;
    endMs: number;
  }> = [];

  for (const [mergeKey, group] of groups.entries()) {
    if (group.items.length === 1) {
      const primary = group.items[0];
      const ev = primary.event;
      const acct = primary.account;
      const cal = primary.calendar;
      const mergedStatus: EventStatus =
        ev.status === "confirmed" ? "confirmed" : "tentative";
      const resp = ev.selfResponseStatus;
      const isDeclinedAll = resp === "declined";
      const isMutedOnly = cal.muted;
      const isTentativeOnly =
        !isDeclinedAll &&
        (resp === "tentative" || (resp === null && mergedStatus === "tentative"));

      const participations: MergedAccountParticipation[] = [
        {
          accountId: acct.id,
          subCalendarId: cal.id,
          eventId: ev.id,
          googleEventId: ev.googleEventId,
          email: acct.email,
          shortLabel: acct.shortLabel,
          colorHex: acct.colorHex,
          selfResponseStatus: resp,
          isMutedCalendar: cal.muted,
          accessRole: cal.accessRole,
        },
      ];

      const attendees =
        ev.attendees.length === 0
          ? []
          : ev.attendees.length === 1
            ? ev.attendees[0].email.trim().length > 0
              ? [ev.attendees[0]]
              : []
            : mergeAttendees(group.items);

      const mergedEvent: MergedCalendarEvent = {
        mergeKey,
        iCalUid: group.normalizedUid,
        primaryEventId: ev.id,
        primaryAccountId: acct.id,
        primaryColorHex: acct.colorHex,
        primaryShortLabel: acct.shortLabel,
        title: ev.title,
        description: ev.description,
        location: ev.location,
        htmlLink: ev.htmlLink,
        conferenceUrl: ev.conferenceUrl,
        startIso: ev.startIso,
        endIso: ev.endIso,
        isAllDay: ev.isAllDay,
        timeZone: ev.timeZone,
        status: mergedStatus,
        organizerEmail: ev.organizerEmail,
        attendees,
        recurringEventId: ev.recurringEventId,
        isDeclinedAll,
        isTentativeOnly,
        isMutedOnly,
        participations,
        updatedAt: ev.updatedAt,
      };

      sortable.push({
        event: mergedEvent,
        startMs: primary.startSortMs,
        endMs: getCanonicalSortTimeMs(mergedEvent.endIso, mergedEvent.isAllDay),
      });
      continue;
    }

    const ranked = group.items;
    ranked.sort(compareCandidates);
    const primary = ranked[0];

    const participations = new Array<MergedAccountParticipation>(ranked.length);
    let hasConfirmed = false;
    let isDeclinedAll = true;
    let isMutedOnly = true;
    let nonDeclinedCount = 0;
    let allNonDeclinedTentative = true;

    for (let i = 0; i < ranked.length; i += 1) {
      const item = ranked[i];
      const resp = item.event.selfResponseStatus;
      if (item.event.status === "confirmed") {
        hasConfirmed = true;
      }
      if (!item.calendar.muted) {
        isMutedOnly = false;
      }
      if (resp !== "declined") {
        isDeclinedAll = false;
        nonDeclinedCount += 1;
      }
      participations[i] = {
        accountId: item.account.id,
        subCalendarId: item.calendar.id,
        eventId: item.event.id,
        googleEventId: item.event.googleEventId,
        email: item.account.email,
        shortLabel: item.account.shortLabel,
        colorHex: item.account.colorHex,
        selfResponseStatus: resp,
        isMutedCalendar: item.calendar.muted,
        accessRole: item.calendar.accessRole,
      };
    }

    const mergedStatus: EventStatus = hasConfirmed ? "confirmed" : "tentative";
    if (!isDeclinedAll && nonDeclinedCount > 0) {
      for (let i = 0; i < participations.length; i += 1) {
        const resp = participations[i].selfResponseStatus;
        if (resp === "declined") continue;
        if (!(resp === "tentative" || (resp === null && mergedStatus === "tentative"))) {
          allNonDeclinedTentative = false;
          break;
        }
      }
    }
    const isTentativeOnly =
      !isDeclinedAll && nonDeclinedCount > 0 && allNonDeclinedTentative;

    const title = pickFirstNonBlankField(ranked, "title") ?? primary.event.title;

    const mergedEvent: MergedCalendarEvent = {
      mergeKey,
      iCalUid: group.normalizedUid,
      primaryEventId: primary.event.id,
      primaryAccountId: primary.account.id,
      primaryColorHex: primary.account.colorHex,
      primaryShortLabel: primary.account.shortLabel,
      title,
      description: pickFirstNonBlankField(ranked, "description"),
      location: pickFirstNonBlankField(ranked, "location"),
      htmlLink: pickFirstNonBlankField(ranked, "htmlLink"),
      conferenceUrl: pickFirstNonBlankField(ranked, "conferenceUrl"),
      startIso: primary.event.startIso,
      endIso: primary.event.endIso,
      isAllDay: primary.event.isAllDay,
      timeZone: pickFirstNonBlankField(ranked, "timeZone"),
      status: mergedStatus,
      organizerEmail: pickFirstNonBlankField(ranked, "organizerEmail"),
      attendees: mergeAttendees(ranked),
      recurringEventId: pickFirstNonBlankField(ranked, "recurringEventId"),
      isDeclinedAll,
      isTentativeOnly,
      isMutedOnly,
      participations,
      updatedAt: maxUpdatedAt(ranked),
    };

    sortable.push({
      event: mergedEvent,
      startMs: primary.startSortMs,
      endMs: getCanonicalSortTimeMs(mergedEvent.endIso, mergedEvent.isAllDay),
    });
  }

  sortable.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.endMs !== b.endMs) return a.endMs - b.endMs;
    if (a.event.isAllDay !== b.event.isAllDay) return a.event.isAllDay ? -1 : 1;

    const titleCmp = compareCodeUnits(a.event.title, b.event.title);
    if (titleCmp !== 0) return titleCmp;

    return compareCodeUnits(a.event.mergeKey, b.event.mergeKey);
  });

  const merged = new Array<MergedCalendarEvent>(sortable.length);
  for (let i = 0; i < sortable.length; i += 1) {
    merged[i] = sortable[i].event;
  }
  return merged;
}
